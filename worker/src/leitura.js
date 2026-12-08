// Leitura dos dados do painel a partir dos documentos agrupados do Firestore.
import { hojeTexto, listaMeses, deslocarMes, itensDe } from "./tempo.js";
import { validarSessao, criarToken, RESPOSTA_SESSAO_EXPIRADA, NIVEL_GERAL, RENOVAR_SESSAO_MS, lerAutenticacao } from "./sessao.js";
import { compararSeguro } from "./seguranca.js";
import { fecharPontosVencidos } from "./manutencao.js";

export const RESPOSTA_LINK_INVALIDO = { success: false, error: "Link desatualizado. Peça o link novo ao gerente." };

// Pedidos guardados de forma compacta ({i,q,c}) viram a lista completa com nome e unidade do produto
export function expandirPedidos(pedidos, produtos) {
  const porId = {};
  produtos.forEach((p) => { porId[p.id] = p; });
  return pedidos.map((p) => {
    let completo = false;
    const itens = [];
    (p.itens || []).forEach((i) => {
      if (i && i.q !== undefined) {
        completo = true;
        const prod = porId[String(i.i)];
        if (prod) itens.push({ id: prod.id, nome: prod.nome, unidade: prod.unidade, qtd: Number(i.q) || 0, tipo: prod.tipo, campanha: String(i.c || "") });
      } else if (i) itens.push(i);
    });
    return { id: p.id, dataHora: p.dataHora, loja: p.loja, itens, status: p.status || "Novo", completo };
  }).sort((a, b) => (a.dataHora < b.dataHora ? 1 : -1));
}

const porNome = (a, b) => String(a.nome).localeCompare(String(b.nome), "pt-BR");
export const formatarFuncionarios = (itens) => itens.map((f) => ({ ...f, cpfTem: !!f.cpfHash, fixo: f.vinculo === "Fixo" })).sort(porNome);
export const ordenarPorNome = (itens) => [...itens].sort(porNome);
export const ordenarCampanhas = (itens) => [...itens].sort((a, b) => (a.inicio < b.inicio ? -1 : a.inicio > b.inicio ? 1 : 0));

export const chaveComprasAtual = (ctx, config) => String((config && config.chaveCompras) || ctx.env.CHAVE_COMPRAS || "");
export function chaveComprasValida(ctx, config, chave) {
  chave = String(chave || "");
  const certa = chaveComprasAtual(ctx, config);
  return /^[0-9a-f]{32}$/.test(chave) && !!certa && compararSeguro(chave, certa);
}

export async function lerDadosPainel(ctx) {
  const hoje = hojeTexto(ctx.env);
  const anoAtual = Number(hoje.slice(0, 4));
  const caminhos = [
    "funcionarios/todos", "lojas/todas", "produtos/todos", "campanhas/todas", "config/painel", "pedidos/recentes", "sugestoes/abertas", "meta/versao",
    ...listaMeses(hoje, -3, 3).map((m) => "escala/" + m),
    ...listaMeses(hoje, -3, 0).map((m) => "ponto/" + m),
    ...[anoAtual - 1, anoAtual, anoAtual + 1].map((a) => "contas/" + a), "contas/sem-data"
  ];
  const d = await ctx.banco.lerVarios(caminhos);
  const prefixo = (p) => caminhos.filter((c) => c.startsWith(p + "/")).flatMap((c) => itensDe(d[c]));
  const produtos = itensDe(d["produtos/todos"]);
  const cfg = (d["config/painel"] && d["config/painel"].dados) || {};
  return {
    success: true,
    funcionarios: formatarFuncionarios(itensDe(d["funcionarios/todos"])),
    lojas: ordenarPorNome(itensDe(d["lojas/todas"])),
    pontos: prefixo("ponto"),
    produtos: ordenarPorNome(produtos),
    campanhas: ordenarCampanhas(itensDe(d["campanhas/todas"])),
    contas: prefixo("contas"),
    escala: prefixo("escala"),
    pedidos: expandirPedidos(itensDe(d["pedidos/recentes"]), produtos),
    // Itens que as lojas avisaram que faltam no cadastro (mais novos primeiro)
    sugestoes: [...itensDe(d["sugestoes/abertas"])].sort((a, b) => (a.dataHora < b.dataHora ? 1 : -1)),
    webUrl: cfg.webUrl || "", logoUrl: cfg.logoUrl || "", fundoUrl: cfg.fundoUrl || "",
    chaveCompras: chaveComprasAtual(ctx, cfg),
    versao: d["meta/versao"] ? String(d["meta/versao"].dados.n) : "0"
  };
}

export async function getDadosCompletos(ctx, token, versaoCliente) {
  // Antes de ler a versão: o fechamento diário pode mudar os dados
  if (token) await fecharPontosVencidos(ctx);
  const sessao = await validarSessao(ctx.env, ctx.banco, token);
  if (!sessao) return RESPOSTA_SESSAO_EXPIRADA;
  const renovar = sessao.expira - Date.now() < RENOVAR_SESSAO_MS;
  // Nada mudou desde a última carga deste aparelho: resposta mínima
  if (versaoCliente && String(versaoCliente) === sessao.auth.versaoDados) {
    const leve = { success: true, semMudanca: true, versao: String(versaoCliente) };
    if (renovar) leve.novoToken = await criarToken(ctx.env, sessao.auth, sessao.id);
    return leve;
  }
  const dados = await lerDadosPainel(ctx);
  dados.nivel = sessao.nivel;
  if (sessao.nivel === NIVEL_GERAL) dados.gerentes = listaGerentes(sessao.auth.gerentes);
  if (renovar) dados.novoToken = await criarToken(ctx.env, sessao.auth, sessao.id);
  return dados;
}

// Lista de admins para a tela de ajustes (nunca leva o PIN)
export function listaGerentes(itens) {
  return [...itens].map((g) => ({ id: g.id, nome: g.nome, usuario: g.usuario || g.nome, status: g.status || "Ativo", nivel: g.nivel === NIVEL_GERAL ? NIVEL_GERAL : "Admin" }))
    .sort((a, b) => String(a.nome).localeCompare(String(b.nome), "pt-BR"));
}

export async function getDadosPublicosCompras(ctx, chave, versaoCliente) {
  const d = await ctx.banco.lerVarios(["config/painel", "meta/versao", "lojas/todas", "produtos/todos", "campanhas/todas"]);
  const cfg = (d["config/painel"] && d["config/painel"].dados) || {};
  if (!chaveComprasValida(ctx, cfg, chave)) return RESPOSTA_LINK_INVALIDO;
  const versao = d["meta/versao"] ? String(d["meta/versao"].dados.n) : "0";
  if (versaoCliente && String(versaoCliente) === versao) return { success: true, semMudanca: true, versao };
  return {
    success: true, versao,
    lojas: itensDe(d["lojas/todas"]).map((l) => ({ id: l.id, nome: l.nome })),
    // A loja não precisa ver mínimo nem onde se compra
    produtos: itensDe(d["produtos/todos"]).map((p) => ({ id: p.id, nome: p.nome, categoria: p.categoria, unidade: p.unidade, tipo: p.tipo, campanhas: p.campanhas })),
    campanhas: itensDe(d["campanhas/todas"]),
    logoUrl: cfg.logoUrl || "", fundoUrl: cfg.fundoUrl || ""
  };
}

export async function getContagemLoja(ctx, loja, chave) {
  const d = await ctx.banco.lerVarios(["config/painel", "pedidos/recentes", "produtos/todos"]);
  const cfg = (d["config/painel"] && d["config/painel"].dados) || {};
  if (!chaveComprasValida(ctx, cfg, chave)) return RESPOSTA_LINK_INVALIDO;
  loja = String(loja || "").trim();
  if (!loja) return { success: false, error: "Selecione a loja." };
  const produtos = itensDe(d["produtos/todos"]);
  const ultimo = expandirPedidos(itensDe(d["pedidos/recentes"]), produtos).find((p) => p.loja === loja);
  const itens = {};
  if (ultimo) {
    ultimo.itens.forEach((i) => {
      let id = i.id;
      if (!id) {
        const nome = String(i.nome || "").trim().toLowerCase();
        const achado = produtos.find((p) => String(p.nome).trim().toLowerCase() === nome);
        id = achado ? achado.id : "";
      }
      if (id && Number(i.qtd) >= 1) itens[id] = Number(i.qtd);
    });
  }
  return { success: true, loja, dataHora: ultimo ? ultimo.dataHora : "", itens };
}

// Janelas usadas pelas gravações que devolvem a lista inteira ao site
export async function janelaEscala(ctx) {
  const hoje = hojeTexto(ctx.env);
  const caminhos = listaMeses(hoje, -3, 3).map((m) => "escala/" + m);
  const d = await ctx.banco.lerVarios(caminhos);
  return caminhos.flatMap((c) => itensDe(d[c]));
}
export async function janelaPontos(ctx) {
  const hoje = hojeTexto(ctx.env);
  const caminhos = listaMeses(hoje, -3, 0).map((m) => "ponto/" + m);
  const d = await ctx.banco.lerVarios(caminhos);
  return caminhos.flatMap((c) => itensDe(d[c]));
}
