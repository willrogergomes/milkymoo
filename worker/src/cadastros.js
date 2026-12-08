// Cadastros: funcionários, lojas, admins, ajustes do painel, campanhas e produtos.
import { txt, sucesso, falha, trocar } from "./util.js";
import { hashCpf, normalizarCpf, ePinHash, criarHashPin } from "./seguranca.js";
import { exigirSessao, registrarLog, esquecerAutenticacao, gerentesAtivos, NIVEL_GERAL, NIVEL_ADMIN } from "./sessao.js";
import { itensDe } from "./tempo.js";
import { formatarFuncionarios, ordenarPorNome, ordenarCampanhas, listaGerentes, janelaEscala } from "./leitura.js";


// ---------- funcionários ----------
export async function salvarFuncionarioDrive(ctx, token, data) {
  const sessao = await exigirSessao(ctx, token);
  data = data || {};
  const digitos = normalizarCpf(data.cpf);
  const cpfNovo = digitos.length === 11 ? await hashCpf(ctx.env, digitos) : "";
  const status = txt(data.status) === "Inativo" ? "Inativo" : "Ativo";
  const vinculo = txt(data.vinculo) === "Fixo" ? "Fixo" : "Taxa";
  let existia = false, lista = [];
  const r = await ctx.banco.atualizarVarios(["funcionarios/todos"], (d) => {
    const itens = itensDe({ dados: d["funcionarios/todos"] });
    const atual = itens.find((f) => f.id === txt(data.id));
    existia = !!atual;
    const cpfHash = cpfNovo || (atual ? atual.cpfHash : "");
    if (!cpfHash) throw falha("Digite os 11 números do CPF: é com ele que o colaborador entra para bater ponto.");
    lista = trocar(itens, { id: txt(data.id), nome: txt(data.nome), cpfHash, telefone: txt(data.telefone), loja: txt(data.loja), diaria: parseFloat(data.diaria) || 0, pix: txt(data.pix), status, vinculo });
    return { "funcionarios/todos": { itens: lista } };
  });
  await registrarLog(ctx, sessao.nome, existia ? "Editou o cadastro do colaborador" : "Cadastrou o colaborador", txt(data.nome) + " | Status: " + status + " | Vínculo: " + vinculo);
  return sucesso(r.versao, { funcionarios: formatarFuncionarios(lista) });
}

export async function excluirFuncionarioDrive(ctx, token, id) {
  const sessao = await exigirSessao(ctx, token);
  id = txt(id);
  const mesesEscala = await ctx.banco.listar("escala");
  const caminhos = ["funcionarios/todos", ...mesesEscala];
  let nome = "", lista = [];
  const r = await ctx.banco.atualizarVarios(caminhos, (d) => {
    const itens = itensDe({ dados: d["funcionarios/todos"] });
    const alvo = itens.find((f) => f.id === id);
    nome = alvo ? alvo.nome : "";
    lista = itens.filter((f) => f.id !== id);
    const saida = {};
    if (alvo) saida["funcionarios/todos"] = { itens: lista };
    for (const c of mesesEscala) {
      const e = itensDe({ dados: d[c] });
      if (e.some((x) => x.empId === id)) saida[c] = { itens: e.filter((x) => x.empId !== id) };
    }
    return saida;
  });
  if (nome) await registrarLog(ctx, sessao.nome, "Excluiu o colaborador", nome + " (o histórico de pontos ficou no ponto)");
  return sucesso(r.versao, { funcionarios: formatarFuncionarios(lista), escala: await janelaEscala(ctx) });
}

// ---------- lojas ----------
// CNPJ: 14 números com os dois dígitos verificadores certos (vazio é aceito)
function cnpjValido(d) {
  if (!/^\d{14}$/.test(d) || /^(\d)\1{13}$/.test(d)) return false;
  const dv = (n) => {
    let soma = 0, peso = n - 7;
    for (let i = 0; i < n; i++) { soma += Number(d[i]) * peso--; if (peso < 2) peso = 9; }
    const r = soma % 11;
    return r < 2 ? 0 : 11 - r;
  };
  return dv(12) === Number(d[12]) && dv(13) === Number(d[13]);
}

export async function salvarLojaDrive(ctx, token, data) {
  const sessao = await exigirSessao(ctx, token);
  data = data || {};
  const cnpj = txt(data.cnpj).replace(/\D/g, "");
  if (cnpj && !cnpjValido(cnpj)) throw falha("CNPJ inválido. Confira os 14 números.");
  let existia = false, lista = [];
  const r = await ctx.banco.atualizarVarios(["lojas/todas"], (d) => {
    const itens = itensDe({ dados: d["lojas/todas"] });
    existia = itens.some((l) => l.id === txt(data.id));
    lista = trocar(itens, { id: txt(data.id), nome: txt(data.nome), cnpj, telefone: txt(data.telefone), endereco: txt(data.endereco) });
    return { "lojas/todas": { itens: lista } };
  });
  await registrarLog(ctx, sessao.nome, existia ? "Editou a loja" : "Cadastrou a loja", txt(data.nome));
  return sucesso(r.versao, { lojas: ordenarPorNome(lista) });
}

export async function excluirLojaDrive(ctx, token, id) {
  const sessao = await exigirSessao(ctx, token);
  let nome = "", lista = [];
  const r = await ctx.banco.atualizarVarios(["lojas/todas"], (d) => {
    const itens = itensDe({ dados: d["lojas/todas"] });
    const alvo = itens.find((l) => l.id === txt(id));
    nome = alvo ? alvo.nome : "";
    lista = itens.filter((l) => l.id !== txt(id));
    return alvo ? { "lojas/todas": { itens: lista } } : {};
  });
  if (nome) await registrarLog(ctx, sessao.nome, "Excluiu a loja", nome);
  return sucesso(r.versao, { lojas: ordenarPorNome(lista) });
}

// ---------- admins (só o geral) ----------
const ultimoGeral = (itens, id) => {
  const gerais = gerentesAtivos(itens).filter((g) => g.nivel === NIVEL_GERAL);
  return gerais.length === 1 && gerais[0].id === txt(id);
};
const respostaGerentes = (sessao, itens, versao) => ({ success: true, gerentes: listaGerentes(itens), nivel: sessao.nivel, versao: versao || "" });

export async function salvarGerenteDrive(ctx, token, data) {
  const sessao = await exigirSessao(ctx, token, { geral: true });
  data = data || {};
  const nivel = data.nivel === NIVEL_GERAL ? NIVEL_GERAL : NIVEL_ADMIN;
  const pinDigitado = txt(data.pin) === "****" ? "" : txt(data.pin);
  const pinRedefinido = !!pinDigitado;
  // PIN novo precisa ter pelo menos 6 caracteres (os antigos continuam valendo até serem trocados)
  if (pinRedefinido && !ePinHash(pinDigitado) && pinDigitado.length < 6) throw falha("O PIN precisa ter pelo menos 6 caracteres.");
  const pinHashNovo = pinRedefinido && !ePinHash(pinDigitado) ? await criarHashPin(ctx.env, pinDigitado) : pinDigitado;
  let existia = false, lista = [];
  const r = await ctx.banco.atualizarVarios(["gerentes/todos"], async (d) => {
    const itens = itensDe({ dados: d["gerentes/todos"] });
    if (ultimoGeral(itens, data.id) && (nivel !== NIVEL_GERAL || data.status !== "Ativo")) throw falha("É preciso ter pelo menos um admin geral ativo.");
    // Grava como Geral quem hoje é geral só pela regra automática: marcar outro geral não tira o atual
    const gerais = gerentesAtivos(itens).filter((g) => g.nivel === NIVEL_GERAL).map((g) => g.id);
    let base = itens.map((g) => (gerais.includes(g.id) ? { ...g, nivel: NIVEL_GERAL } : g));
    const atual = base.find((g) => g.id === txt(data.id));
    existia = !!atual;
    let pin = pinHashNovo || (atual ? atual.pin : "");
    if (pin && !ePinHash(pin)) pin = await criarHashPin(ctx.env, pin);   // PIN antigo em texto puro também é convertido
    if (!pin) throw falha("Defina um PIN para o novo admin.");
    lista = trocar(base, { id: txt(data.id), nome: txt(data.nome), usuario: txt(data.usuario), pin, status: txt(data.status) || "Ativo", nivel });
    return { "gerentes/todos": { itens: lista } };
  });
  esquecerAutenticacao();
  // O valor do PIN nunca vai para o log: só o fato de ter sido redefinido
  await registrarLog(ctx, sessao.nome, existia ? "Editou o admin" : "Criou o admin", txt(data.nome) + (pinRedefinido ? " | PIN redefinido" : "") + " | " + nivel + ", " + txt(data.status));
  return respostaGerentes(sessao, lista, r.versao);
}

export async function excluirGerenteDrive(ctx, token, id) {
  const sessao = await exigirSessao(ctx, token, { geral: true });
  let nome = "", lista = [];
  const r = await ctx.banco.atualizarVarios(["gerentes/todos"], (d) => {
    const itens = itensDe({ dados: d["gerentes/todos"] });
    if (ultimoGeral(itens, id)) throw falha("É preciso ter pelo menos um admin geral ativo.");
    const alvo = itens.find((g) => g.id === txt(id));
    nome = alvo ? alvo.nome : "";
    lista = itens.filter((g) => g.id !== txt(id));
    return alvo ? { "gerentes/todos": { itens: lista } } : {};
  });
  esquecerAutenticacao();
  if (nome) await registrarLog(ctx, sessao.nome, "Excluiu o admin", nome);
  return respostaGerentes(sessao, lista, r.versao);
}

// ---------- ajustes, sessões e chave das lojas ----------
export async function salvarConfiguracoesDrive(ctx, token, data) {
  const sessao = await exigirSessao(ctx, token);
  data = data || {};
  const cfg = { webUrl: txt(data.webUrl), logoUrl: txt(data.logoUrl), fundoUrl: txt(data.fundoUrl) };
  const r = await ctx.banco.atualizarVarios(["config/painel"], (d) => ({ "config/painel": { ...(d["config/painel"] || {}), ...cfg } }));
  await registrarLog(ctx, sessao.nome, "Alterou as configurações do painel", "");
  return sucesso(r.versao, cfg);
}

export async function encerrarSessoesDrive(ctx, token) {
  const sessao = await exigirSessao(ctx, token);
  await ctx.banco.atualizarVarios(["sessoes/versoes"], (d) => {
    const v = { ...(d["sessoes/versoes"] || {}) };
    v[sessao.id] = Number(v[sessao.id] || 0) + 1;
    return { "sessoes/versoes": v };
  }, { contador: null });
  esquecerAutenticacao();
  await registrarLog(ctx, sessao.nome, "Encerrou as sessões em todos os aparelhos", "");
  return { success: true };
}

export async function trocarChaveComprasDrive(ctx, token) {
  const sessao = await exigirSessao(ctx, token, { geral: true });
  const chave = crypto.randomUUID().replace(/-/g, "");
  await ctx.banco.atualizarVarios(["config/painel"], (d) => ({ "config/painel": { ...(d["config/painel"] || {}), chaveCompras: chave } }));
  await registrarLog(ctx, sessao.nome, "Trocou a chave do link das lojas", "o link antigo deixou de funcionar");
  return { success: true, chaveCompras: chave };
}

// ---------- campanhas ----------
export async function salvarCampanhaDrive(ctx, token, data) {
  const sessao = await exigirSessao(ctx, token);
  data = data || {};
  const nome = txt(data.nome), datas = /^\d{4}-\d{2}-\d{2}$/;
  if (!nome) throw falha("Preencha o nome da campanha.");
  if (!datas.test(txt(data.inicio)) || !datas.test(txt(data.fim))) throw falha("Informe o início e o fim da campanha.");
  if (data.fim < data.inicio) throw falha("O fim precisa ser depois do início.");
  if (!/^[\w-]+$/.test(txt(data.id))) throw falha("Campanha inválida. Atualize a página.");
  let existia = false, lista = [];
  const r = await ctx.banco.atualizarVarios(["campanhas/todas"], (d) => {
    const itens = itensDe({ dados: d["campanhas/todas"] });
    existia = itens.some((c) => c.id === data.id);
    lista = trocar(itens, { id: data.id, nome, inicio: data.inicio, fim: data.fim });
    return { "campanhas/todas": { itens: lista } };
  });
  await registrarLog(ctx, sessao.nome, existia ? "Editou a campanha" : "Criou a campanha", nome + " | " + data.inicio + " a " + data.fim);
  return sucesso(r.versao, { campanhas: ordenarCampanhas(lista) });
}

export async function excluirCampanhaDrive(ctx, token, id) {
  const sessao = await exigirSessao(ctx, token);
  id = txt(id);
  let nome = "", campanhas = [], produtos = [];
  const r = await ctx.banco.atualizarVarios(["campanhas/todas", "produtos/todos"], (d) => {
    const itens = itensDe({ dados: d["campanhas/todas"] });
    const alvo = itens.find((c) => c.id === id);
    nome = alvo ? alvo.nome : "";
    campanhas = itens.filter((c) => c.id !== id);
    produtos = itensDe({ dados: d["produtos/todos"] }).map((p) => ((p.campanhas || []).includes(id) ? { ...p, campanhas: p.campanhas.filter((x) => x !== id) } : p));
    return { "campanhas/todas": { itens: campanhas }, "produtos/todos": { itens: produtos } };
  });
  if (nome) await registrarLog(ctx, sessao.nome, "Excluiu a campanha", nome);
  return sucesso(r.versao, { campanhas: ordenarCampanhas(campanhas), produtos: ordenarPorNome(produtos) });
}

// ---------- produtos ----------
const numeroMinimo = (v) => {
  if (v === "" || v === null || v === undefined) return null;
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 && n <= 9999 && n === Math.floor(n) ? n : null;
};

export async function salvarProdutoDrive(ctx, token, data) {
  const sessao = await exigirSessao(ctx, token);
  data = data || {};
  const minimo = numeroMinimo(data.minimo);
  const minimosLoja = {};
  if (data.minimosLoja && typeof data.minimosLoja === "object") {
    Object.keys(data.minimosLoja).forEach((id) => { const n = numeroMinimo(data.minimosLoja[id]); if (n !== null && /^[\w-]+$/.test(id)) minimosLoja[id] = n; });
  }
  const local = String(data.local || "").replace(/\s+/g, " ").trim().slice(0, 60);
  const tipo = txt(data.tipo) === "Sazonal" ? "Sazonal" : "Continuo";
  // Só produto sazonal tem campanhas
  const campanhas = tipo === "Sazonal" && Array.isArray(data.campanhas) ? data.campanhas.map(txt).filter((x) => /^[\w-]+$/.test(x)) : [];
  // Cadastro feito a partir do aviso de uma loja: o aviso sai da lista no mesmo passo
  const sugestaoId = txt(data.sugestaoId);
  const caminhos = sugestaoId ? ["produtos/todos", "sugestoes/abertas"] : ["produtos/todos"];
  let existia = false, lista = [], sugestoes = null;
  const r = await ctx.banco.atualizarVarios(caminhos, (d) => {
    const itens = itensDe({ dados: d["produtos/todos"] });
    existia = itens.some((p) => p.id === txt(data.id));
    lista = trocar(itens, { id: txt(data.id), nome: txt(data.nome), categoria: txt(data.categoria) || "Geral", unidade: txt(data.unidade) || "Unidades", tipo, campanhas, minimo, minimosLoja, local });
    const saida = { "produtos/todos": { itens: lista } };
    if (sugestaoId) {
      const avisos = itensDe({ dados: d["sugestoes/abertas"] });
      sugestoes = avisos.filter((x) => x.id !== sugestaoId);
      if (sugestoes.length !== avisos.length) saida["sugestoes/abertas"] = { itens: sugestoes };
    }
    return saida;
  });
  await registrarLog(ctx, sessao.nome, existia ? "Editou o produto" : "Cadastrou o produto", txt(data.nome) + " | " + tipo + (campanhas.length ? " | campanhas: " + campanhas.join(",") : "") + (minimo !== null ? " | mínimo: " + minimo : "") + (local ? " | local: " + local : ""));
  const resposta = { success: true, produtos: ordenarPorNome(lista), versao: r.versao || "" };
  if (sugestoes) resposta.sugestoes = [...sugestoes].sort((a, b) => (a.dataHora < b.dataHora ? 1 : -1));
  return resposta;
}

export async function excluirProdutoDrive(ctx, token, id) {
  const sessao = await exigirSessao(ctx, token);
  let nome = "", lista = [];
  const r = await ctx.banco.atualizarVarios(["produtos/todos"], (d) => {
    const itens = itensDe({ dados: d["produtos/todos"] });
    const alvo = itens.find((p) => p.id === txt(id));
    nome = alvo ? alvo.nome : "";
    lista = itens.filter((p) => p.id !== txt(id));
    return alvo ? { "produtos/todos": { itens: lista } } : {};
  });
  if (nome) await registrarLog(ctx, sessao.nome, "Excluiu o produto", nome);
  return { success: true, produtos: ordenarPorNome(lista), versao: r.versao || "" };
}
