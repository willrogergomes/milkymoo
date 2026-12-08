// Contagens de estoque enviadas pelas lojas (e conferência pelo painel).
import { exigirSessao, registrarLog } from "./sessao.js";
import { txt, falha } from "./util.js";
import { hojeTexto, itensDe } from "./tempo.js";
import { chaveCurta } from "./seguranca.js";
import { contarLimite, somarLimite } from "./limites.js";
import { expandirPedidos, chaveComprasValida, RESPOSTA_LINK_INVALIDO } from "./leitura.js";

const MAX_ITENS_PEDIDO = 200;
const MAX_ENVIOS_PEDIDO = 200;      // por 10 minutos, somando todas as lojas
const MAX_ENVIOS_PEDIDO_LOJA = 20;  // por 10 minutos, por loja
const MAX_PEDIDOS_RECENTES = 100;
const maisRecentesPrimeiro = (a, b) => (a.dataHora < b.dataHora ? 1 : -1);

// Quais pedidos ficam em "recentes": o último de cada loja mais os mais novos até o limite
export function dividirPedidos(itens) {
  const ordenados = [...itens].sort(maisRecentesPrimeiro);
  const vistos = new Set(), manter = new Set();
  ordenados.forEach((p) => { if (!vistos.has(p.loja)) { vistos.add(p.loja); manter.add(p.id); } });
  ordenados.forEach((p) => { if (manter.size < MAX_PEDIDOS_RECENTES) manter.add(p.id); });
  return { ficam: ordenados.filter((p) => manter.has(p.id)), saem: ordenados.filter((p) => !manter.has(p.id)) };
}

// Passa o excesso para o histórico mensal (primeiro grava no histórico, no mesmo passo remove dos recentes)
export async function arquivarExcessoPedidos(ctx) {
  try {
    const rec = await ctx.banco.ler("pedidos/recentes");
    const { saem } = dividirPedidos(itensDe(rec));
    if (!saem.length) return;
    const meses = [...new Set(saem.map((p) => (p.dataHora || "sem-data").slice(0, 7)))];
    const caminhos = ["pedidos/recentes", ...meses.map((m) => "pedidos_historico/" + m)];
    await ctx.banco.atualizarVarios(caminhos, (d) => {
      const { ficam, saem: fora } = dividirPedidos(itensDe({ dados: d["pedidos/recentes"] }));
      const saida = { "pedidos/recentes": { itens: ficam } };
      meses.forEach((m) => {
        const doMes = fora.filter((p) => (p.dataHora || "sem-data").slice(0, 7) === m);
        const atuais = itensDe({ dados: d["pedidos_historico/" + m] });
        const novos = doMes.filter((p) => !atuais.some((x) => x.id === p.id));
        if (novos.length) saida["pedidos_historico/" + m] = { itens: [...atuais, ...novos].sort(maisRecentesPrimeiro) };
      });
      return fora.every((p) => meses.includes((p.dataHora || "sem-data").slice(0, 7))) ? saida : {};
    }, { contador: "meta/versao" });
  } catch (e) { console.warn("Arquivamento de pedidos falhou: " + e.message); }
}

const dataHoraAgora = (env) => new Intl.DateTimeFormat("sv-SE", { timeZone: env.FUSO || "America/Sao_Paulo", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false }).format(new Date());

export async function enviarPedidoCompras(ctx, pedido) {
  pedido = pedido || {};
  const d = await ctx.banco.lerVarios(["config/painel", "lojas/todas", "produtos/todos", "campanhas/todas"]);
  const cfg = (d["config/painel"] && d["config/painel"].dados) || {};
  if (!chaveComprasValida(ctx, cfg, pedido.chave)) return RESPOSTA_LINK_INVALIDO;
  if ((await contarLimite(ctx.banco, "envios_pedido")) >= MAX_ENVIOS_PEDIDO) return { success: false, error: "Muitas contagens em pouco tempo. Aguarde alguns minutos." };
  const id = txt(pedido.id);
  if (!/^PED[\w-]{1,60}$/.test(id)) return { success: false, error: "Contagem inválida. Atualize a página." };
  const loja = txt(pedido.loja);
  if (!itensDe(d["lojas/todas"]).some((l) => txt(l.nome) === loja)) return { success: false, error: "Selecione a loja." };
  const chaveLoja = "envios_loja_" + (await chaveCurta(loja));
  if ((await contarLimite(ctx.banco, chaveLoja)) >= MAX_ENVIOS_PEDIDO_LOJA) return { success: false, error: "Muitas contagens desta loja em pouco tempo. Aguarde alguns minutos." };

  const produtos = itensDe(d["produtos/todos"]), campanhas = itensDe(d["campanhas/todas"]), hoje = hojeTexto(ctx.env);
  const itens = [];
  (Array.isArray(pedido.itens) ? pedido.itens : []).slice(0, MAX_ITENS_PEDIDO).forEach((item) => {
    const produto = produtos.find((p) => p.id === String(item.id));
    const qtd = Number(item.qtd);
    if (produto && qtd === Math.floor(qtd) && qtd >= 0 && qtd <= 999) {
      let nomeCampanha = "";
      if (produto.tipo === "Sazonal") {
        const ativa = campanhas.find((c) => (produto.campanhas || []).includes(c.id) && c.inicio <= hoje && hoje <= c.fim);
        if (ativa) nomeCampanha = ativa.nome;
      }
      const guardado = { i: produto.id, q: qtd };
      if (nomeCampanha) guardado.c = nomeCampanha;
      itens.push(guardado);
    }
  });
  const comEstoque = itens.filter((i) => i.q >= 1).length;
  if (comEstoque === 0) return { success: false, error: "Informe a quantidade de pelo menos um produto." };

  let gravou = false, total = 0;
  await ctx.banco.atualizarVarios(["pedidos/recentes"], (dd) => {
    const atuais = itensDe({ dados: dd["pedidos/recentes"] });
    gravou = false; total = atuais.length;
    // Reenvio do mesmo pedido (dois toques, internet ruim) não cria outro
    if (atuais.some((p) => p.id === id)) return {};
    gravou = true; total = atuais.length + 1;
    return { "pedidos/recentes": { itens: [{ id, dataHora: dataHoraAgora(ctx.env), loja, itens, status: "Novo", dataCompra: "" }, ...atuais].sort(maisRecentesPrimeiro) } };
  });
  if (gravou) {
    await somarLimite(ctx.banco, "envios_pedido", 600);
    await somarLimite(ctx.banco, chaveLoja, 600);
    await registrarLog(ctx, loja, "Enviou contagem de estoque", comEstoque + " item(ns) com estoque, " + itens.length + " contado(s)");
    if (total > MAX_PEDIDOS_RECENTES) await arquivarExcessoPedidos(ctx);
  }
  return { success: true };
}

async function mudarPedido(ctx, id, alterar) {
  let lojaPedido = "", achou = false, produtos = [], lista = [];
  const r = await ctx.banco.atualizarVarios(["pedidos/recentes", "produtos/todos"], (d) => {
    const itens = itensDe({ dados: d["pedidos/recentes"] });
    produtos = itensDe({ dados: d["produtos/todos"] });
    const alvo = itens.find((p) => p.id === id);
    achou = !!alvo; lojaPedido = alvo ? alvo.loja : "";
    lista = alterar(itens, alvo);
    return alvo ? { "pedidos/recentes": { itens: lista } } : {};
  });
  return { r, lojaPedido, achou, pedidos: expandirPedidos(lista.length || achou ? lista : [], produtos) };
}

export async function marcarPedidoDrive(ctx, token, id, comprado) {
  const sessao = await exigirSessao(ctx, token);
  id = txt(id);
  const m = await mudarPedido(ctx, id, (itens, alvo) => itens.map((p) => (p === alvo ? { ...p, status: comprado ? "Comprado" : "Novo", dataCompra: comprado ? hojeTexto(ctx.env) : "" } : p)));
  if (m.achou) await registrarLog(ctx, sessao.nome, comprado ? "Marcou a contagem como conferida" : "Reabriu a contagem", m.lojaPedido);
  return { success: true, versao: m.r.versao || "", pedidos: m.pedidos };
}

export async function excluirPedidoDrive(ctx, token, id) {
  const sessao = await exigirSessao(ctx, token);
  id = txt(id);
  const m = await mudarPedido(ctx, id, (itens, alvo) => itens.filter((p) => p !== alvo));
  if (m.achou) await registrarLog(ctx, sessao.nome, "Excluiu a contagem de estoque", m.lojaPedido);
  return { success: true, versao: m.r.versao || "", pedidos: m.pedidos };
}

// ---- Itens que a loja usa e ainda não estão no cadastro ----
// A loja avisa pelo link de contagem; o gerente vê no painel e cadastra (decidindo se é uso contínuo ou sazonal) ou dispensa.
const MAX_SUGESTOES = 100;          // aguardando o gerente ao mesmo tempo
const MAX_ENVIOS_SUGESTAO = 30;     // por 10 minutos, somando todas as lojas
const limparTexto = (v, max) => txt(v).replace(/\s+/g, " ").slice(0, max);
export const ordenarSugestoes = (itens) => [...itens].sort(maisRecentesPrimeiro);

export async function sugerirProdutoCompras(ctx, s) {
  s = s || {};
  const d = await ctx.banco.lerVarios(["config/painel", "lojas/todas"]);
  const cfg = (d["config/painel"] && d["config/painel"].dados) || {};
  if (!chaveComprasValida(ctx, cfg, s.chave)) return RESPOSTA_LINK_INVALIDO;
  if ((await contarLimite(ctx.banco, "envios_sugestao")) >= MAX_ENVIOS_SUGESTAO) return { success: false, error: "Muitos avisos em pouco tempo. Aguarde alguns minutos." };
  const id = txt(s.id);
  if (!/^SUG[\w-]{1,60}$/.test(id)) return { success: false, error: "Aviso inválido. Atualize a página." };
  const loja = txt(s.loja);
  if (!itensDe(d["lojas/todas"]).some((l) => txt(l.nome) === loja)) return { success: false, error: "Selecione a loja." };
  const nome = limparTexto(s.nome, 80);
  if (nome.length < 2) return { success: false, error: "Escreva o nome do item." };
  const obs = limparTexto(s.obs, 200);

  let gravou = false;
  await ctx.banco.atualizarVarios(["sugestoes/abertas"], (dd) => {
    const atuais = itensDe({ dados: dd["sugestoes/abertas"] });
    gravou = false;
    if (atuais.some((x) => x.id === id)) return {}; // dois toques não duplicam
    if (atuais.length >= MAX_SUGESTOES) throw falha("Há muitos itens aguardando o gerente. Avise-o direto, por favor.");
    gravou = true;
    return { "sugestoes/abertas": { itens: ordenarSugestoes([{ id, dataHora: dataHoraAgora(ctx.env), loja, nome, obs }, ...atuais]) } };
  });
  if (gravou) {
    await somarLimite(ctx.banco, "envios_sugestao", 600);
    await registrarLog(ctx, loja, "Avisou item fora do cadastro", nome + (obs ? " | " + obs : ""));
  }
  return { success: true };
}

export async function dispensarSugestaoDrive(ctx, token, id) {
  const sessao = await exigirSessao(ctx, token);
  id = txt(id);
  let alvo = null, lista = [];
  const r = await ctx.banco.atualizarVarios(["sugestoes/abertas"], (d) => {
    const itens = itensDe({ dados: d["sugestoes/abertas"] });
    alvo = itens.find((x) => x.id === id) || null;
    lista = itens.filter((x) => x.id !== id);
    return alvo ? { "sugestoes/abertas": { itens: lista } } : {};
  });
  if (alvo) await registrarLog(ctx, sessao.nome, "Dispensou o aviso de item", alvo.nome + " | " + alvo.loja);
  return { success: true, versao: r.versao || "", sugestoes: ordenarSugestoes(lista) };
}
