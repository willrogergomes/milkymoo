import assert from "node:assert/strict";
import { criarAmbiente } from "./simulador.mjs";
import { Banco } from "../src/firestore.js";
import { converterExportacao } from "../src/importacao.js";
import { criarHashPin } from "../src/seguranca.js";
import { hojeTexto } from "../src/tempo.js";
import { deslocarData } from "../src/escalaPonto.js";
import { proximoMes } from "../src/contas.js";
import { dividirPedidos } from "../src/pedidos.js";
import worker from "../src/index.js";

const amb = criarAmbiente();
const env = { FIREBASE_CONTA: JSON.stringify(amb.conta), fetch: amb.fetch, SEGREDO_HASH: "seg-hash", SEGREDO_SESSAO: "seg-sessao", IMPORT_TOKEN: "t" };
const banco = new Banco(env);
const hoje = hojeTexto(env), ano = Number(hoje.slice(0, 4));
const CHAVE = "a".repeat(32);
const exp = { formato: 1, abas: {
  Lojas: { linhas: [["L1", "Colombo", "", ""], ["L2", "Centro", "", ""]] },
  Gerentes: { linhas: [["G1", "Willian", "will", await criarHashPin(env, "654321"), "Ativo", "Geral"]] },
  Produtos: { linhas: [["P1", "Leite", "Laticínios", "Litros", "Continuo", "", 4, "{}", ""], ["P2", "Ovo Páscoa", "Sazonal", "Un", "Sazonal", "C1", 2, "{}", ""]] },
  Campanhas: { linhas: [["C1", "Campanha X", deslocarData(hoje, -3), deslocarData(hoje, 3)]] },
  Contas: { linhas: [["C0", "Aluguel", "Colombo", "Fixa", 1000, deslocarData(hoje, 5), "Aberta", "", "Sim", ""]] }
} };
const { docs } = await converterExportacao(exp, { chaveCompras: CHAVE });
await banco.gravar(Object.keys(docs).map((c) => ({ caminho: c, dados: docs[c] })));
const chamar = async (fn, ...args) => {
  const resp = await worker.fetch(new Request("https://w.dev/", { method: "POST", body: JSON.stringify({ fn, args }) }), env);
  const j = await resp.json(); if (j.__erro) throw new Error(j.__erro); return j.r;
};
const will = (await chamar("loginGerente", "will", "654321", "aparelho-0001")).token;

// ---- proximoMes ----
assert.equal(proximoMes("2026-01-31"), "2026-02-28");
assert.equal(proximoMes("2026-12-15"), "2027-01-15");
assert.equal(proximoMes("2028-01-31"), "2028-02-29");

// ---- contas: validação ----
const base = { id: "CONTA1", descricao: "Luz", loja: "Colombo", categoria: "Fixa", valor: 250.5, vencimento: deslocarData(hoje, 2), recorrente: false };
assert.match((await chamar("salvarContaDrive", will, { ...base, descricao: "" })).error, /descrição/);
assert.match((await chamar("salvarContaDrive", will, { ...base, valor: 0 })).error, /valor/);
assert.match((await chamar("salvarContaDrive", will, { ...base, vencimento: "01/01/2026" })).error, /vencimento/);
assert.match((await chamar("salvarContaDrive", will, { ...base, id: "" })).error, /inválida/);
assert.equal((await chamar("salvarContaDrive", "token-ruim", base)).success, false);

// ---- criar / editar / mover de ano ----
let r = await chamar("salvarContaDrive", will, base);
assert.equal(r.success, true);
assert.ok(r.contas.some((c) => c.id === "CONTA1" && c.status === "Aberta"));
r = await chamar("salvarContaDrive", will, { ...base, valor: 300 });
assert.equal(r.contas.filter((c) => c.id === "CONTA1").length, 1);
assert.equal(r.contas.find((c) => c.id === "CONTA1").valor, 300);
const venc2 = `${ano + 1}-03-10`;
r = await chamar("salvarContaDrive", will, { ...base, vencimento: venc2 });
assert.equal(r.contas.filter((c) => c.id === "CONTA1").length, 1);
const docAno1 = (await banco.ler("contas/" + (ano + 1))).dados.itens;
assert.ok(docAno1.some((c) => c.id === "CONTA1"));
const docAno0 = (await banco.ler("contas/" + ano)).dados.itens;
assert.ok(!docAno0.some((c) => c.id === "CONTA1"));

// ---- pagar (duplo toque) e reabrir ----
r = await chamar("pagarContaDrive", will, "CONTA1");
let c1 = r.contas.find((c) => c.id === "CONTA1");
assert.equal(c1.status, "Paga"); assert.equal(c1.dataPagamento, hoje);
const antes = (await chamar("pagarContaDrive", will, "CONTA1")).contas.length;
assert.equal(antes, r.contas.length);
r = await chamar("reabrirContaDrive", will, "CONTA1");
c1 = r.contas.find((c) => c.id === "CONTA1");
assert.equal(c1.status, "Aberta"); assert.equal(c1.dataPagamento, "");

// ---- recorrente gera o próximo mês ao pagar, uma vez só ----
const nContas = (await chamar("getDadosCompletos", will, "")).contas.length;
r = await chamar("pagarContaDrive", will, "C0");
assert.equal(r.contas.length, nContas + 1);
const prox = r.contas.find((c) => c.descricao === "Aluguel" && c.status === "Aberta");
assert.equal(prox.vencimento, proximoMes(deslocarData(hoje, 5))); assert.equal(prox.recorrente, true);
r = await chamar("pagarContaDrive", will, "C0");
assert.equal(r.contas.length, nContas + 1);

// ---- comprovante de pagamento ----
const FOTO = "data:image/jpeg;base64," + "A".repeat(2000);
// conta aberta não aceita anexo avulso; pagar com foto paga e anexa de uma vez
assert.match((await chamar("anexarComprovanteDrive", will, "CONTA1", FOTO)).error, /paga antes/);
assert.match((await chamar("pagarContaDrive", will, "CONTA1", "nao-e-imagem")).error, /inválido/);
assert.equal((await chamar("getDadosCompletos", will, "")).contas.find((c) => c.id === "CONTA1").status, "Aberta"); // foto ruim não paga
assert.match((await chamar("pagarContaDrive", will, "CONTA1", "data:image/jpeg;base64," + "A".repeat(800000))).error, /grande/);
r = await chamar("pagarContaDrive", will, "CONTA1", FOTO);
c1 = r.contas.find((c) => c.id === "CONTA1");
assert.equal(c1.status, "Paga"); assert.equal(c1.comprovante, hoje);
assert.equal(c1.imagem, undefined); // a foto não vai na lista de contas
let comp = await chamar("verComprovanteDrive", will, "CONTA1");
assert.equal(comp.imagem, FOTO); assert.equal(comp.enviadoPor, "Willian"); assert.equal(comp.enviadoEm, hoje);
// trocar o comprovante de uma conta já paga
const FOTO2 = "data:image/jpeg;base64," + "B".repeat(1000);
r = await chamar("anexarComprovanteDrive", will, "CONTA1", FOTO2);
assert.equal(r.success, true);
assert.equal((await chamar("verComprovanteDrive", will, "CONTA1")).imagem, FOTO2);
// editar a conta mantém a marca; reabrir também (o histórico fica)
r = await chamar("salvarContaDrive", will, { ...base, valor: 320 });
assert.equal(r.contas.find((c) => c.id === "CONTA1").comprovante, hoje);
r = await chamar("reabrirContaDrive", will, "CONTA1");
assert.equal(r.contas.find((c) => c.id === "CONTA1").comprovante, hoje);
assert.match((await chamar("verComprovanteDrive", will, "C0")).error, /ainda não tem/);
assert.match((await chamar("verComprovanteDrive", will, "../meta/versao")).error, /inválida/);
assert.equal((await chamar("verComprovanteDrive", "token-ruim", "CONTA1")).sessaoExpirada, true);
assert.ok(await banco.ler("comprovantes/CONTA1"));

// ---- excluir / inexistente ----
r = await chamar("excluirContaDrive", will, "CONTA1");
assert.ok(!r.contas.some((c) => c.id === "CONTA1"));
assert.equal(await banco.ler("comprovantes/CONTA1"), null); // o comprovante sai junto
r = await chamar("excluirContaDrive", will, "NAO-EXISTE");
assert.equal(r.success, true);

// ---- pedidos ----
const ped = (id, loja, itens, chave = CHAVE) => chamar("enviarPedidoCompras", { id, loja, itens, chave });
assert.equal((await ped("PED1", "Colombo", [{ id: "P1", qtd: 3 }], "b".repeat(32))).success, false);
assert.match((await ped("xx", "Colombo", [{ id: "P1", qtd: 3 }])).error, /inválida/);
assert.match((await ped("PED1", "Outra", [{ id: "P1", qtd: 3 }])).error, /loja/);
assert.match((await ped("PED1", "Colombo", [{ id: "P1", qtd: 0 }, { id: "PX", qtd: 5 }, { id: "P1", qtd: -1 }])).error, /quantidade/);
assert.equal((await ped("PED1", "Colombo", [{ id: "P1", qtd: 3 }, { id: "P2", qtd: 1 }, { id: "P1", qtd: 1.5 }])).success, true);
const rec = (await banco.ler("pedidos/recentes")).dados.itens;
assert.equal(rec.length, 1);
assert.equal(rec[0].status, "Novo");
assert.deepEqual(rec[0].itens, [{ i: "P1", q: 3 }, { i: "P2", q: 1, c: "Campanha X" }]);
assert.equal((await ped("PED1", "Colombo", [{ id: "P1", qtd: 9 }])).success, true);   // reenvio não duplica
assert.equal((await banco.ler("pedidos/recentes")).dados.itens.length, 1);
assert.equal((await banco.ler("pedidos/recentes")).dados.itens[0].itens[0].q, 3);

// contagem da loja depois do envio
const cont = await chamar("getContagemLoja", "Colombo", CHAVE);
assert.equal(cont.success, true, JSON.stringify(cont));

// painel enxerga e marca / reabre / exclui
let pn = (await chamar("getDadosCompletos", will, "")).pedidos;
assert.equal(pn.length, 1);
r = await chamar("marcarPedidoDrive", will, "PED1", true);
assert.equal(r.pedidos[0].status, "Comprado");
r = await chamar("marcarPedidoDrive", will, "PED1", false);
assert.equal(r.pedidos[0].status, "Novo");
assert.equal((await chamar("marcarPedidoDrive", will, "NADA", true)).success, true);
r = await chamar("excluirPedidoDrive", will, "PED1");
assert.equal(r.pedidos.length, 0);

// ---- itens fora do cadastro (aviso da loja) ----
const sug = (id, loja, nome, obs = "", chave = CHAVE) => chamar("sugerirProdutoCompras", { id, loja, nome, obs, chave });
assert.match((await sug("SUG1", "Colombo", "Canudo", "", "b".repeat(32))).error, /Link desatualizado/);
assert.match((await sug("xx", "Colombo", "Canudo")).error, /inválido/);
assert.match((await sug("SUG1", "Outra", "Canudo")).error, /loja/);
assert.match((await sug("SUG1", "Colombo", " ")).error, /nome/);
assert.equal((await sug("SUG1", "Colombo", "  Canudo   colorido ", "acabou rápido")).success, true);
assert.equal((await sug("SUG1", "Colombo", "Canudo")).success, true); // dois toques não duplicam
assert.equal((await sug("SUG2", "Centro", "Copo 500ml")).success, true);
let sg = (await chamar("getDadosCompletos", will, "")).sugestoes;
assert.equal(sg.length, 2);
assert.deepEqual(sg.find((x) => x.id === "SUG1") && [sg.find((x) => x.id === "SUG1").nome, sg.find((x) => x.id === "SUG1").obs, sg.find((x) => x.id === "SUG1").loja], ["Canudo colorido", "acabou rápido", "Colombo"]);
// a loja não enxerga os avisos nos dados públicos
assert.equal((await chamar("getDadosPublicosCompras", CHAVE, "")).sugestoes, undefined);
assert.equal((await chamar("dispensarSugestaoDrive", "token-ruim", "SUG2")).success, false);
r = await chamar("dispensarSugestaoDrive", will, "SUG2");
assert.deepEqual(r.sugestoes.map((x) => x.id), ["SUG1"]);
// cadastrar o produto a partir do aviso tira o aviso da lista no mesmo passo
r = await chamar("salvarProdutoDrive", will, { id: "P9", nome: "Canudo colorido", categoria: "Descartáveis", unidade: "Pacotes", tipo: "Sazonal", campanhas: ["C1"], sugestaoId: "SUG1" });
assert.equal(r.success, true);
assert.deepEqual(r.sugestoes, []);
assert.ok(r.produtos.some((p) => p.id === "P9" && p.tipo === "Sazonal"));
assert.equal((await banco.ler("sugestoes/abertas")).dados.itens.length, 0);
// produto salvo sem aviso não devolve a lista
assert.equal((await chamar("salvarProdutoDrive", will, { id: "P9", nome: "Canudo colorido", categoria: "Descartáveis" })).sugestoes, undefined);

// ---- limite por loja: 20 envios, o 21º recusa; outra loja segue livre ----
for (let i = 0; i < 20; i++) assert.equal((await ped("PEDL" + i, "Centro", [{ id: "P1", qtd: 1 }])).success, true, "envio " + i);
assert.match((await ped("PEDL99", "Centro", [{ id: "P1", qtd: 1 }])).error, /desta loja/);
assert.equal((await ped("PEDC1", "Colombo", [{ id: "P1", qtd: 1 }])).success, true);

// ---- dividirPedidos / arquivamento do excesso ----
const mk = (n, loja, dh) => ({ id: "PEDZ" + n, loja, dataHora: dh, itens: [], status: "Novo", dataCompra: "" });
const lote = [];
for (let i = 0; i < 130; i++) lote.push(mk(i, i % 2 ? "Centro" : "Colombo", `2026-0${1 + (i % 9)}-15 10:${String(i % 60).padStart(2, "0")}`));
const dv = dividirPedidos(lote);
assert.equal(dv.ficam.length, 100); assert.equal(dv.saem.length, 30);
assert.ok(["Centro", "Colombo"].every((l) => dv.ficam.some((p) => p.loja === l)));

const { arquivarExcessoPedidos } = await import("../src/pedidos.js");
await banco.gravar([{ caminho: "pedidos/recentes", dados: { itens: lote } }]);
await arquivarExcessoPedidos({ banco, env });
const depois = (await banco.ler("pedidos/recentes")).dados.itens;
assert.equal(depois.length, 100);
let hist = 0;
for (let m = 1; m <= 9; m++) { const h = await banco.ler("pedidos_historico/2026-0" + m); hist += h && h.dados ? h.dados.itens.length : 0; }
assert.equal(hist, 30);
assert.equal(new Set([...depois.map((p) => p.id)]).size, 100);

console.log("contas-pedidos ok");
