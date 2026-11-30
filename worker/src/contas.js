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
      recorrente: !!data.recorrente, linhaPagamento: txt(data.linhaPagamento)
    });
  });
  await registrarLog(ctx, sessao.nome, existia ? "Editou a conta" : "Criou a conta", '"' + txt(data.descricao) + '" | ' + reais(valor));
  return sucesso(r.versao, { contas: await lerContas(ctx) });
}

export async function pagarContaDrive(ctx, token, id) {
  const sessao = await exigirSessao(ctx, token);
  id = txt(id);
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
  if (alvo) await registrarLog(ctx, sessao.nome, "Excluiu a conta", '"' + alvo.descricao + '"');
  return sucesso(r.versao, { contas: await lerContas(ctx) });
}
