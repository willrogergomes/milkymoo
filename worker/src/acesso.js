// Login do gerente, login do taxeiro e situação do ponto.
import { aparelhoValido, chaveCurta, conferirPin, criarHashPin, ePinHashV2, hashCpf, assinar, compararSeguro, normalizarCpf } from "./seguranca.js";
import { contarLimite, somarLimite, zerarLimite } from "./limites.js";
import { gerentesAtivos, criarToken, lerAutenticacao, esquecerAutenticacao, registrarLog, ID_MASTER } from "./sessao.js";
import { hojeTexto, listaMeses, itensDe } from "./tempo.js";
import { fecharPontosVencidos } from "./manutencao.js";

const MAX_TENTATIVAS_LOGIN = 5;
const MAX_TENTATIVAS_LOGIN_USUARIO = 25;
const MAX_FALHAS_LOGIN_TAXEIRO = 150;
const MAX_FALHAS_TAXEIRO_APARELHO = 8;

export async function loginGerente(ctx, usuario, pin, aparelho) {
  usuario = String(usuario || "").trim().toLowerCase();
  pin = String(pin || "").trim();
  const chaveAparelho = "tent_" + (await chaveCurta(usuario + "|" + aparelhoValido(aparelho)));
  const chaveUsuario = "tent_usu_" + (await chaveCurta(usuario));
  if ((await contarLimite(ctx.banco, chaveAparelho)) >= MAX_TENTATIVAS_LOGIN) return { success: false, error: "Muitas tentativas neste aparelho. Aguarde 10 minutos." };
  if ((await contarLimite(ctx.banco, chaveUsuario)) >= MAX_TENTATIVAS_LOGIN_USUARIO) return { success: false, error: "Muitas tentativas para este usuário. Aguarde 10 minutos." };

  esquecerAutenticacao();
  const auth = await lerAutenticacao(ctx.banco);
  const ativos = gerentesAtivos(auth.gerentes);
  let gerente = null;
  for (const g of ativos) if (g.usuario === usuario && (await conferirPin(ctx.env, g.pin, pin))) { gerente = g; break; }
  // admin/1234 só vale enquanto não existir nenhum gerente ativo (primeiro acesso)
  if (!gerente && ativos.length === 0 && usuario === "admin" && pin === "1234") gerente = { id: ID_MASTER, nome: "Master" };

  if (!gerente) {
    await somarLimite(ctx.banco, chaveAparelho, 600);
    await somarLimite(ctx.banco, chaveUsuario, 600);
    await registrarLog(ctx, "Desconhecido", "Tentativa de login com PIN errado", "usuário: " + usuario);
    return { success: false, error: "Usuário ou PIN Incorretos!" };
  }
  await zerarLimite(ctx.banco, chaveAparelho);
  await zerarLimite(ctx.banco, chaveUsuario);
  // PIN em texto puro ou no formato antigo vira hash reforçado na primeira entrada
  if (gerente.id !== ID_MASTER && gerente.pin && !ePinHashV2(gerente.pin)) {
    try {
      const novoPin = await criarHashPin(ctx.env, pin);
      await ctx.banco.atualizar("gerentes/todos", (d) => ({ itens: d.itens.map((g) => (g.id === gerente.id ? { ...g, pin: novoPin } : g)) }), { contador: null });
      esquecerAutenticacao();
      await registrarLog(ctx, "Sistema", "PIN convertido para hash reforçado no login", gerente.nome);
    } catch (e) { console.warn("PIN não convertido: " + e.message); }
  }
  await registrarLog(ctx, gerente.nome || "Master", "Entrou no painel", "");
  return { success: true, token: await criarToken(ctx.env, await lerAutenticacao(ctx.banco), gerente.id), nome: gerente.nome };
}

// --- taxeiro ---
const assinaturaTaxeiro = async (env, empId, dia) => (await assinar(env, "taxeiro:" + empId + ":" + dia)).slice(0, 22);
export async function criarTokenTaxeiro(env, empId) {
  const dia = hojeTexto(env);
  return empId + "." + dia + "." + (await assinaturaTaxeiro(env, empId, dia));
}
export async function empIdDoToken(env, token) {
  const p = String(token || "").split(".");
  if (p.length !== 3) return "";
  if (!compararSeguro(await assinaturaTaxeiro(env, p[0], p[1]), p[2])) return "";
  return p[1] === hojeTexto(env) ? p[0] : "";
}

export async function situacaoDoFuncionario(ctx, func) {
  const hoje = hojeTexto(ctx.env);
  const base = { nome: func.nome, hoje, diaria: func.diaria, empId: func.id, registro: null };
  const meses = listaMeses(hoje, 0, 2);
  const d = await ctx.banco.lerVarios(["ponto/" + hoje.slice(0, 7), ...meses.map((m) => "escala/" + m)]);
  const deHoje = itensDe(d["ponto/" + hoje.slice(0, 7)]).filter((p) => p.empId === func.id && p.data === hoje).pop();
  if (deHoje && !deHoje.saida) return { ...base, estado: "trabalhando", loja: deHoje.loja, entrada: deHoje.entrada, registro: deHoje.id };
  if (deHoje) return { ...base, estado: "concluido", entrada: deHoje.entrada, saida: deHoje.saida };
  const escala = meses.flatMap((m) => itensDe(d["escala/" + m])).filter((x) => x.empId === func.id && x.data >= hoje).sort((a, b) => (a.data < b.data ? -1 : 1));
  if (escala.length > 0 && escala[0].data === hoje) {
    return { ...base, estado: "escalado", loja: escala[0].loja, tipo: escala[0].tipo || (func.vinculo === "Fixo" ? "Fixa" : "Taxa") };
  }
  return { ...base, estado: "nao_escalado", proximo: escala.length > 0 ? { data: escala[0].data, loja: escala[0].loja } : null };
}

// Não devolve ID interno ao navegador
export const respostaPonto = (s) => { const { registro, empId, ...resto } = s; return resto; };

export async function loginTaxeiro(ctx, cpf, aparelho) {
  await fecharPontosVencidos(ctx);
  const chaveAparelho = "falhas_tx_" + (await chaveCurta(aparelhoValido(aparelho)));
  const chaveGeral = "falhas_taxeiro";
  if ((await contarLimite(ctx.banco, chaveAparelho)) >= MAX_FALHAS_TAXEIRO_APARELHO) return { error: "Muitas tentativas neste aparelho. Aguarde alguns minutos." };
  if ((await contarLimite(ctx.banco, chaveGeral)) >= MAX_FALHAS_LOGIN_TAXEIRO) return { error: "Muitas tentativas. Aguarde alguns minutos." };

  const digitos = normalizarCpf(cpf);
  const hashDigitado = digitos.length === 11 ? await hashCpf(ctx.env, digitos) : "";
  const doc = await ctx.banco.ler("funcionarios/todos");
  const func = hashDigitado ? itensDe(doc).find((f) => f.cpfHash && compararSeguro(f.cpfHash, hashDigitado)) : null;
  if (!func) {
    await somarLimite(ctx.banco, chaveAparelho, 600);
    await somarLimite(ctx.banco, chaveGeral, 600);
    // O CPF digitado não vai para o log (LGPD)
    await registrarLog(ctx, "Desconhecido", "Tentou bater ponto com CPF não encontrado", "");
    return { error: "CPF não encontrado. Fale com o gerente." };
  }
  if (String(func.status || "Ativo").trim() === "Inativo") {
    await registrarLog(ctx, func.nome, "Tentou bater ponto com cadastro inativo", "");
    return { error: "Cadastro inativo. Fale com o gerente." };
  }
  await zerarLimite(ctx.banco, chaveAparelho);
  await registrarLog(ctx, func.nome, "Entrou para bater ponto", "");
  const situacao = await situacaoDoFuncionario(ctx, func);
  // Fora da escala não ganha login: só vê o aviso
  if (situacao.estado !== "nao_escalado") situacao.token = await criarTokenTaxeiro(ctx.env, func.id);
  return respostaPonto(situacao);
}

export async function getSituacaoPonto(ctx, token) {
  await fecharPontosVencidos(ctx);
  const empId = await empIdDoToken(ctx.env, token);
  const doc = empId ? await ctx.banco.ler("funcionarios/todos") : null;
  const func = doc ? itensDe(doc).find((f) => f.id === empId) : null;
  return respostaPonto(func ? await situacaoDoFuncionario(ctx, func) : { estado: "invalido" });
}

export async function situacaoPorToken(ctx, token) {
  const empId = await empIdDoToken(ctx.env, token);
  const doc = empId ? await ctx.banco.ler("funcionarios/todos") : null;
  const func = doc ? itensDe(doc).find((f) => f.id === empId) : null;
  return func ? await situacaoDoFuncionario(ctx, func) : { estado: "invalido" };
}
