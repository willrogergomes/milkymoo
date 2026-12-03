// Contas a pagar. Cada ano de vencimento é um documento (contas/AAAA); sem vencimento fica em contas/sem-data.
import { exigirSessao, registrarLog } from "./sessao.js";
import { txt, sucesso, falha } from "./util.js";
import { hojeTexto, itensDe } from "./tempo.js";

const reais = (n) => "R$ " + (Number(n) || 0).toFixed(2).replace(".", ",");
const anoDe = (venc) => (venc ? venc.slice(0, 4) : "sem-data");

// Mesmo dia no mês seguinte (31 vira o último dia do mês, como antes)
export function proximoMes(texto) {
  const [a, m, d] = texto.split("-").map(Number);
  const ultimo = new Date(Date.UTC(a, m + 1, 0)).getUTCDate();
  return new Date(Date.UTC(a, m, Math.min(d, ultimo))).toISOString().slice(0, 10);
}

function caminhosContas(env, extra = []) {
  const ano = Number(hojeTexto(env).slice(0, 4));
  const anos = new Set([ano - 1, ano, ano + 1, ano + 2].map(String));
  extra.forEach((a) => anos.add(a));
  return [...anos, "sem-data"].map((a) => "contas/" + a);
}
const todasAsContas = (d, caminhos) => caminhos.flatMap((c) => itensDe({ dados: d[c] }));
const janelaLeitura = (ctx) => caminhosContas(ctx.env).filter((c) => c !== "contas/" + (Number(hojeTexto(ctx.env).slice(0, 4)) + 2));
async function lerContas(ctx) {
  const caminhos = janelaLeitura(ctx);
  const d = await ctx.banco.lerVarios(caminhos);
  return caminhos.flatMap((c) => itensDe(d[c]));
}

// Aplica uma alteração nas contas: acha a conta pelo id em qualquer ano, deixa a função decidir e regrava só o que mudou
async function mudarContas(ctx, extras, alterar) {
  const caminhos = caminhosContas(ctx.env, extras);
  return ctx.banco.atualizarVarios(caminhos, (d) => {
    const mapa = {};
    caminhos.forEach((c) => { mapa[c] = [...itensDe({ dados: d[c] })]; });
    const mudados = new Set();
    const api = {
      achar: (id) => { for (const c of caminhos) { const x = mapa[c].find((k) => k.id === id); if (x) return { caminho: c, conta: x }; } return null; },
      remover: (id) => { for (const c of caminhos) { const i = mapa[c].findIndex((k) => k.id === id); if (i > -1) { mapa[c].splice(i, 1); mudados.add(c); } } },
      colocar: (conta) => { const c = "contas/" + anoDe(conta.vencimento); mapa[c].push(conta); mudados.add(c); }
    };
    alterar(api);
    const saida = {};
    mudados.forEach((c) => { saida[c] = { itens: mapa[c] }; });
    return saida;
  });
}

export async function salvarContaDrive(ctx, token, data) {
  const sessao = await exigirSessao(ctx, token);
  data = data || {};
  const valor = Number(data.valor);
  if (!txt(data.descricao)) throw falha("Preencha a descrição.");
  if (!(valor > 0)) throw falha("Informe um valor maior que zero.");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(txt(data.vencimento))) throw falha("Informe o vencimento.");
  const id = txt(data.id);
  if (!id) throw falha("Conta inválida. Atualize a página.");
  let existia = false;
  const r = await mudarContas(ctx, [anoDe(data.vencimento)], (api) => {
    const achada = api.achar(id);
    existia = !!achada;
    api.remover(id);
    api.colocar({
      id, descricao: txt(data.descricao), loja: txt(data.loja), categoria: txt(data.categoria), valor, vencimento: data.vencimento,
      status: achada ? achada.conta.status : "Aberta", dataPagamento: achada ? achada.conta.dataPagamento : "",
      recorrente: !!data.recorrente, linhaPagamento: txt(data.linhaPagamento),
      ...(achada && achada.conta.comprovante ? { comprovante: achada.conta.comprovante } : {})
    });
  });
  await registrarLog(ctx, sessao.nome, existia ? "Editou a conta" : "Criou a conta", '"' + txt(data.descricao) + '" | ' + reais(valor));
  return sucesso(r.versao, { contas: await lerContas(ctx) });
}

export async function pagarContaDrive(ctx, token, id, imagem) {
  const sessao = await exigirSessao(ctx, token);
  id = txt(id);
  // O comprovante é conferido antes de pagar, para não pagar e depois recusar a foto
  if (imagem) conferirComprovante(id, imagem);
  let paga = null;
  const r = await mudarContas(ctx, [], (api) => {
    const achada = api.achar(id);
    paga = null;
    // Dois toques seguidos não pagam nem geram a próxima duas vezes
    if (!achada || achada.conta.status === "Paga") return;
    const c = achada.conta;
    paga = c;
    api.remover(id);
    api.colocar({ ...c, status: "Paga", dataPagamento: hojeTexto(ctx.env) });
    if (c.recorrente && c.vencimento) {
      api.colocar({ id: "CONTA" + Date.now(), descricao: c.descricao, loja: c.loja, categoria: c.categoria, valor: c.valor, vencimento: proximoMes(c.vencimento), status: "Aberta", dataPagamento: "", recorrente: true, linhaPagamento: "" });
    }
  });
  if (paga) await registrarLog(ctx, sessao.nome, "Marcou a conta como paga", '"' + paga.descricao + '" | ' + reais(paga.valor));
  if (imagem) {
    // Dois toques seguidos: a conta já estava paga, mas o comprovante enviado ainda vale
    const v = await guardarComprovante(ctx, sessao, id, imagem);
    if (v.erro) throw falha(v.erro);
    return sucesso(v.versao || r.versao, { contas: await lerContas(ctx) });
  }
  return sucesso(r.versao, { contas: await lerContas(ctx) });
}

export async function reabrirContaDrive(ctx, token, id) {
  const sessao = await exigirSessao(ctx, token);
  id = txt(id);
  let alvo = null;
  const r = await mudarContas(ctx, [], (api) => {
    const achada = api.achar(id);
    alvo = achada ? achada.conta : null;
    if (!achada) return;
    api.remover(id);
    api.colocar({ ...achada.conta, status: "Aberta", dataPagamento: "" });
  });
  if (alvo) await registrarLog(ctx, sessao.nome, "Reabriu a conta", '"' + alvo.descricao + '"');
  return sucesso(r.versao, { contas: await lerContas(ctx) });
}

export async function excluirContaDrive(ctx, token, id) {
  const sessao = await exigirSessao(ctx, token);
  id = txt(id);
  let alvo = null;
  const r = await mudarContas(ctx, [], (api) => {
    const achada = api.achar(id);
    alvo = achada ? achada.conta : null;
    if (achada) api.remover(id);
  });
  if (alvo && alvo.comprovante) await ctx.banco.gravar([{ caminho: caminhoComprovante(id), apagar: true }]);
  if (alvo) await registrarLog(ctx, sessao.nome, "Excluiu a conta", '"' + alvo.descricao + '"');
  return sucesso(r.versao, { contas: await lerContas(ctx) });
}

// ---------- Comprovantes de pagamento ----------
// Cada comprovante é um documento próprio (comprovantes/<id da conta>), com a foto já reduzida pelo celular.
// Fica fora de contas/AAAA para o painel não baixar as fotos toda vez; só lê quando alguém abre o comprovante.
// A conta guarda só a marca "comprovante" (data do envio), para a lista mostrar o ícone.
export const LIMITE_COMPROVANTE = 700000; // caracteres da imagem em base64 (cerca de 500 KB)
const caminhoComprovante = (id) => "comprovantes/" + id;

function conferirComprovante(id, imagem) {
  if (!/^[A-Za-z0-9_-]{1,100}$/.test(id)) throw falha("Conta inválida. Atualize a página.");
  if (typeof imagem !== "string" || !/^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(imagem)) throw falha("Comprovante inválido. Escolha uma foto.");
  if (imagem.length > LIMITE_COMPROVANTE) throw falha("A foto do comprovante ficou grande demais. Tente outra foto.");
}

// Grava a foto e marca a conta. Devolve { versao } ou { erro }.
async function guardarComprovante(ctx, sessao, id, imagem) {
  const hoje = hojeTexto(ctx.env);
  let conta = null;
  const r = await mudarContas(ctx, [], (api) => {
    const achada = api.achar(id);
    conta = achada ? achada.conta : null;
    if (!achada || achada.conta.status !== "Paga") return;
    api.remover(id);
    api.colocar({ ...achada.conta, comprovante: hoje });
  });
  if (!conta) return { erro: "Conta não encontrada. Atualize a página." };
  if (conta.status !== "Paga") return { erro: "Marque a conta como paga antes de anexar o comprovante." };
  await ctx.banco.gravar([{ caminho: caminhoComprovante(id), dados: {
    contaId: id, descricao: conta.descricao, valor: conta.valor, dataPagamento: conta.dataPagamento,
    imagem, enviadoPor: sessao.nome, enviadoEm: hoje
  } }]);
  await registrarLog(ctx, sessao.nome, conta.comprovante ? "Trocou o comprovante" : "Anexou comprovante", '"' + conta.descricao + '" | ' + reais(conta.valor));
  return { versao: r.versao };
}

// Anexa (ou troca) o comprovante de uma conta que já está paga
export async function anexarComprovanteDrive(ctx, token, id, imagem) {
  const sessao = await exigirSessao(ctx, token);
  id = txt(id);
  conferirComprovante(id, imagem);
  const v = await guardarComprovante(ctx, sessao, id, imagem);
  if (v.erro) throw falha(v.erro);
  return sucesso(v.versao, { contas: await lerContas(ctx) });
}

export async function verComprovanteDrive(ctx, token, id) {
  await exigirSessao(ctx, token);
  id = txt(id);
  if (!/^[A-Za-z0-9_-]{1,100}$/.test(id)) throw falha("Conta inválida. Atualize a página.");
  const doc = await ctx.banco.ler(caminhoComprovante(id));
  if (!doc || !doc.dados.imagem) throw falha("Esta conta ainda não tem comprovante.");
  const d = doc.dados;
  return { success: true, imagem: d.imagem, enviadoPor: d.enviadoPor || "", enviadoEm: d.enviadoEm || "" };
}
