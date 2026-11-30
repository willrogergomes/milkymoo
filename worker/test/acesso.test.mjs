import assert from "node:assert/strict";
import { criarAmbiente } from "./simulador.mjs";
import { Banco } from "../src/firestore.js";
import { converterExportacao } from "../src/importacao.js";
import { criarHashPin, sha256Hex } from "../src/seguranca.js";
import { hojeTexto } from "../src/tempo.js";
import { esquecerAutenticacao } from "../src/sessao.js";
import worker from "../src/index.js";

const amb = criarAmbiente();
const env = { FIREBASE_CONTA: JSON.stringify(amb.conta), fetch: amb.fetch, SEGREDO_HASH: "seg-hash", SEGREDO_SESSAO: "seg-sessao", IMPORT_TOKEN: "t" };
const banco = new Banco(env);
const hoje = hojeTexto(env);
const mes = hoje.slice(0, 7);
const cpfBia = await sha256Hex("seg-hash|cpf|12345678901");
const cpfAna = await sha256Hex("seg-hash|cpf|98765432100");
const cpfIna = await sha256Hex("seg-hash|cpf|11122233344");
const pinWill = await criarHashPin(env, "654321");
const chave = "a".repeat(32);

const exp = { formato: 1, abas: {
  Funcionarios: { linhas: [
    ["E1", "Bia", cpfBia, "", "Colombo", 120, "", "Ativo", "Fixo"],
    ["E2", "Ana", cpfAna, "", "Araucaria", 100, "", "Ativo", ""],
    ["E3", "Ina", cpfIna, "", "Colombo", 90, "", "Inativo", ""],
    ["E4", "Cris", await sha256Hex("seg-hash|cpf|55566677788"), "", "Colombo", 90, "", "Ativo", ""]] },
  Lojas: { linhas: [["L1", "Colombo", "", ""], ["L2", "Araucaria", "", ""]] },
  Gerentes: { linhas: [["G1", "Willian", "will", pinWill, "Ativo", "Geral"], ["G2", "Zeca", "zeca", "1234", "Ativo", "Admin"]] },
  Produtos: { linhas: [["P1", "Leite", "Laticínios", "Litros", "", "", 4, '{"L1":6}', "Atacadão"]] },
  Escala: { linhas: [[hoje, "E1", "Colombo", ""], [hoje, "E3", "Colombo", "Taxa"], [hoje, "E4", "Colombo", "Taxa"]] },
  Ponto: { linhas: [["PT1", "E4", "Cris", "Colombo", hoje, "08:00", "", "Trabalhando", "Taxa"]] },
  Pedidos: { linhas: [["PD1", hoje + " 10:00:00", "Colombo", '[{"i":"P1","q":3,"c":""}]', "Novo", ""]] },
  Contas: { linhas: [["C1", "Luz", "Colombo", "", 100, hoje, "Aberta", "", "Não", ""]] }
} };
const { docs } = await converterExportacao(exp, { chaveCompras: chave });
await banco.gravar(Object.keys(docs).map((c) => ({ caminho: c, dados: docs[c] })));

const chamar = async (fn, ...args) => {
  const resp = await worker.fetch(new Request("https://w.dev/", { method: "POST", body: JSON.stringify({ fn, args }) }), env);
  const j = await resp.json();
  if (j.__erro) throw new Error(j.__erro);
  return j.r;
};

// ---- login do gerente ----
for (let i = 0; i < 5; i++) assert.equal((await chamar("loginGerente", "will", "errado", "aparelho-1234"))?.error, "Usuário ou PIN Incorretos!");
assert.match((await chamar("loginGerente", "will", "654321", "aparelho-1234")).error, /Muitas tentativas neste aparelho/);
// outro aparelho entra
const l1 = await chamar("loginGerente", "will", "654321", "aparelho-9999");
assert.equal(l1.success, true); assert.equal(l1.nome, "Willian");

// ---- painel ----
const dados = await chamar("getDadosCompletos", l1.token, "");
assert.equal(dados.success, true); assert.equal(dados.nivel, "Geral");
assert.equal(dados.funcionarios.length, 4); assert.equal(dados.funcionarios[0].nome, "Ana");
assert.equal(dados.funcionarios.find((f) => f.id === "E1").fixo, true); assert.equal(dados.funcionarios.find((f) => f.id === "E1").cpfTem, true);
assert.equal(dados.escala.length, 3); assert.equal(dados.pontos.length, 1); assert.equal(dados.contas.length, 1);
assert.equal(dados.pedidos[0].itens[0].nome, "Leite"); assert.equal(dados.pedidos[0].itens[0].qtd, 3); assert.equal(dados.pedidos[0].completo, true);
assert.equal(dados.chaveCompras, chave);
assert.ok(dados.gerentes.every((g) => !("pin" in g)) && dados.gerentes.length === 2);
assert.equal(dados.versao, "1");
// nada mudou
const leve = await chamar("getDadosCompletos", l1.token, dados.versao);
assert.deepEqual(leve, { success: true, semMudanca: true, versao: "1" });
// versão nova depois de uma gravação
await banco.atualizar("lojas/todas", (d) => ({ itens: [...d.itens, { id: "L3", nome: "Fazenda" }] })); esquecerAutenticacao();
assert.equal((await chamar("getDadosCompletos", l1.token, "1")).lojas.length, 3);

// token adulterado, sem token, versão de sessão
assert.equal((await chamar("getDadosCompletos", l1.token + "x", "")).sessaoExpirada, true);
assert.equal((await chamar("getDadosCompletos", "", "")).sessaoExpirada, true);
await banco.gravar([{ caminho: "sessoes/versoes", dados: { G1: 1 } }]); esquecerAutenticacao();
assert.equal((await chamar("getDadosCompletos", l1.token, "")).sessaoExpirada, true);

// ---- PIN em texto puro vira hash e continua valendo ----
const z = await chamar("loginGerente", "zeca", "1234", "aparelho-5555");
assert.equal(z.success, true);
const pinGuardado = (await banco.ler("gerentes/todos")).dados.itens.find((g) => g.id === "G2").pin;
assert.match(pinGuardado, /^v2:[0-9a-f]{32}:[0-9a-f]{64}$/);
assert.equal((await chamar("loginGerente", "zeca", "1234", "aparelho-5555")).success, true);
assert.equal((await chamar("getDadosCompletos", z.token, "")).gerentes, undefined); // admin comum não vê a lista

// ---- taxeiro ----
assert.match((await chamar("loginTaxeiro", "000.000.000-00", "aparelho-7777")).error, /CPF não encontrado/);
const bia = await chamar("loginTaxeiro", "123.456.789-01", "aparelho-7777");
assert.equal(bia.estado, "escalado"); assert.equal(bia.loja, "Colombo"); assert.equal(bia.tipo, "Fixa"); assert.ok(bia.token); assert.equal(bia.empId, undefined);
const sit = await chamar("getSituacaoPonto", bia.token); assert.equal(sit.estado, "escalado");
assert.equal((await chamar("getSituacaoPonto", bia.token + "x")).estado, "invalido");
const ana = await chamar("loginTaxeiro", "987.654.321-00", "aparelho-7777");
assert.equal(ana.estado, "nao_escalado"); assert.equal(ana.token, undefined);
assert.match((await chamar("loginTaxeiro", "111.222.333-44", "aparelho-7777")).error, /inativo/);
const cris = await chamar("loginTaxeiro", "555.666.777-88", "aparelho-7777");
assert.equal(cris.estado, "trabalhando"); assert.equal(cris.entrada, "08:00");
// bloqueio por aparelho depois de 8 falhas
for (let i = 0; i < 8; i++) await chamar("loginTaxeiro", "000.000.000-00", "aparelho-8888");
assert.match((await chamar("loginTaxeiro", "123.456.789-01", "aparelho-8888")).error, /Muitas tentativas neste aparelho/);

// ---- compras públicas ----
const pub = await chamar("getDadosPublicosCompras", chave, "");
assert.equal(pub.success, true); assert.equal(pub.lojas.length, 3); assert.equal(pub.produtos[0].minimo, undefined); assert.equal(pub.produtos[0].local, undefined);
assert.equal((await chamar("getDadosPublicosCompras", chave, pub.versao)).semMudanca, true);
assert.match((await chamar("getDadosPublicosCompras", "b".repeat(32), "")).error, /Link desatualizado/);
assert.match((await chamar("getDadosPublicosCompras", "", "")).error, /Link desatualizado/);
const cont = await chamar("getContagemLoja", "Colombo", chave);
assert.deepEqual(cont.itens, { P1: 3 });
assert.match((await chamar("getContagemLoja", "Colombo", "c".repeat(32))).error, /Link desatualizado/);
console.log("acesso.test.mjs: tudo certo");
