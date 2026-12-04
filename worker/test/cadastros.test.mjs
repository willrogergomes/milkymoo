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
const exp = { formato: 1, abas: {
  Funcionarios: { linhas: [["E1", "Bia", await sha256Hex("seg-hash|cpf|12345678901"), "", "Colombo", 120, "", "Ativo", "Fixo"]] },
  Lojas: { linhas: [["L1", "Colombo", "", ""]] },
  Gerentes: { linhas: [["G1", "Willian", "will", await criarHashPin(env, "654321"), "Ativo", "Geral"], ["G2", "Zeca", "zeca", await criarHashPin(env, "111111"), "Ativo", "Admin"]] },
  Produtos: { linhas: [["P1", "Leite", "Laticínios", "Litros", "Sazonal", "C1,C2", 4, "{}", ""]] },
  Campanhas: { linhas: [["C1", "Páscoa", "2027-03-01", "2027-04-05"], ["C2", "Natal", "2026-12-01", "2026-12-25"]] },
  Escala: { linhas: [["2026-11-13", "E1", "Colombo", "Taxa"], ["2026-12-02", "E1", "Colombo", "Taxa"]] }
} };
const { docs } = await converterExportacao(exp, { chaveCompras: "a".repeat(32) });
await banco.gravar(Object.keys(docs).map((c) => ({ caminho: c, dados: docs[c] })));

const chamar = async (fn, ...args) => {
  const resp = await worker.fetch(new Request("https://w.dev/", { method: "POST", body: JSON.stringify({ fn, args }) }), env);
  const j = await resp.json(); if (j.__erro) throw new Error(j.__erro); return j.r;
};
const will = (await chamar("loginGerente", "will", "654321", "aparelho-0001")).token;
const zeca = (await chamar("loginGerente", "zeca", "111111", "aparelho-0002")).token;
const versaoAtual = async () => String((await banco.ler("meta/versao")).dados.n);

// sessão obrigatória
assert.equal((await chamar("salvarLojaDrive", "lixo", { id: "L9", nome: "X" })).sessaoExpirada, true);

// ---- funcionários ----
const v0 = await versaoAtual();
let r = await chamar("salvarFuncionarioDrive", will, { id: "E2", nome: "Ana", cpf: "987.654.321-00", telefone: "41", loja: "Colombo", diaria: "100", pix: "p", status: "Ativo", vinculo: "Taxa" });
assert.equal(r.success, true); assert.deepEqual(r.funcionarios.map((f) => f.nome), ["Ana", "Bia"]); assert.equal(r.funcionarios[0].cpfTem, true);
assert.equal(r.versao, String(Number(v0) + 1)); assert.equal(await versaoAtual(), r.versao);
assert.equal((await banco.ler("funcionarios/todos")).dados.itens.find((f) => f.id === "E2").cpfHash, await sha256Hex("seg-hash|cpf|98765432100"));
// editar sem CPF mantém o hash; novo sem CPF recusa
r = await chamar("salvarFuncionarioDrive", will, { id: "E2", nome: "Ana Paula", cpf: "", loja: "Colombo", diaria: 110, status: "Inativo", vinculo: "Fixo" });
assert.equal(r.funcionarios.find((f) => f.id === "E2").cpfHash, await sha256Hex("seg-hash|cpf|98765432100")); assert.equal(r.funcionarios.find((f) => f.id === "E2").fixo, true);
assert.match((await chamar("salvarFuncionarioDrive", will, { id: "E3", nome: "Novo", cpf: "" })).error, /11 números/);
// excluir tira da escala em todos os meses
r = await chamar("excluirFuncionarioDrive", will, "E1");
assert.deepEqual(r.funcionarios.map((f) => f.id), ["E2"]); assert.equal(r.escala.length, 0);
assert.equal((await banco.ler("escala/2026-12")).dados.itens.length, 0);

// ---- lojas ----
r = await chamar("salvarLojaDrive", will, { id: "L2", nome: "Araucaria", telefone: "1", endereco: "R" });
assert.deepEqual(r.lojas.map((l) => l.nome), ["Araucaria", "Colombo"]);
assert.match((await chamar("salvarLojaDrive", will, { id: "L2", nome: "Araucaria", cnpj: "11.222.333/0001-80" })).error, /CNPJ inválido/);
assert.match((await chamar("salvarLojaDrive", will, { id: "L2", nome: "Araucaria", cnpj: "11111111111111" })).error, /CNPJ inválido/);
r = await chamar("salvarLojaDrive", will, { id: "L2", nome: "Araucaria", cnpj: "11.222.333/0001-81", telefone: "1", endereco: "R" });
assert.equal(r.lojas.find((l) => l.id === "L2").cnpj, "11222333000181");
r = await chamar("excluirLojaDrive", will, "L1"); assert.deepEqual(r.lojas.map((l) => l.id), ["L2"]);

// ---- admins ----
assert.equal((await chamar("salvarGerenteDrive", zeca, { id: "G3", nome: "N", usuario: "n", pin: "123456", status: "Ativo" })).error, "Só o admin geral pode alterar admins.");
assert.equal((await chamar("excluirGerenteDrive", zeca, "G2")).error, "Só o admin geral pode alterar admins.");
assert.match((await chamar("salvarGerenteDrive", will, { id: "G3", nome: "Nina", usuario: "nina", pin: "123", status: "Ativo", nivel: "Admin" })).error, /6 caracteres/);
assert.match((await chamar("salvarGerenteDrive", will, { id: "G3", nome: "Nina", usuario: "nina", pin: "", status: "Ativo", nivel: "Admin" })).error, /Defina um PIN/);
r = await chamar("salvarGerenteDrive", will, { id: "G3", nome: "Nina", usuario: "nina", pin: "abcdef", status: "Ativo", nivel: "Admin" });
assert.equal(r.success, true); assert.equal(r.gerentes.length, 3); assert.ok(r.gerentes.every((g) => !("pin" in g)));
assert.equal((await chamar("loginGerente", "nina", "abcdef", "aparelho-0003")).success, true);
// editar mantendo o PIN (mascarado) e último geral protegido
r = await chamar("salvarGerenteDrive", will, { id: "G3", nome: "Nina S", usuario: "nina", pin: "****", status: "Ativo", nivel: "Admin" });
assert.equal((await chamar("loginGerente", "nina", "abcdef", "aparelho-0004")).success, true);
assert.match((await chamar("salvarGerenteDrive", will, { id: "G1", nome: "Willian", usuario: "will", pin: "****", status: "Inativo", nivel: "Geral" })).error, /pelo menos um admin geral/);
assert.match((await chamar("salvarGerenteDrive", will, { id: "G1", nome: "Willian", usuario: "will", pin: "****", status: "Ativo", nivel: "Admin" })).error, /pelo menos um admin geral/);
assert.match((await chamar("excluirGerenteDrive", will, "G1")).error, /pelo menos um admin geral/);
r = await chamar("excluirGerenteDrive", will, "G3"); assert.equal(r.gerentes.length, 2);
esquecerAutenticacao();
assert.equal((await chamar("loginGerente", "nina", "abcdef", "aparelho-0005")).success, false);

// ---- ajustes, sessões, chave ----
r = await chamar("salvarConfiguracoesDrive", will, { webUrl: "w", logoUrl: "l", fundoUrl: "f" });
assert.deepEqual({ w: r.webUrl, l: r.logoUrl, f: r.fundoUrl }, { w: "w", l: "l", f: "f" });
assert.equal((await banco.ler("config/painel")).dados.chaveCompras, "a".repeat(32));   // não apaga a chave
assert.equal((await chamar("trocarChaveComprasDrive", zeca)).error, "Só o admin geral pode alterar admins.");
r = await chamar("trocarChaveComprasDrive", will); assert.match(r.chaveCompras, /^[0-9a-f]{32}$/);
assert.equal((await chamar("getDadosPublicosCompras", "a".repeat(32), "")).success, false);
assert.equal((await chamar("getDadosPublicosCompras", r.chaveCompras, "")).success, true);
assert.equal((await chamar("encerrarSessoesDrive", zeca)).success, true); esquecerAutenticacao();
assert.equal((await chamar("getDadosCompletos", zeca, "")).sessaoExpirada, true);
assert.equal((await chamar("getDadosCompletos", will, "")).success, true);   // a sessão do outro admin segue valendo

// ---- campanhas e produtos ----
assert.match((await chamar("salvarCampanhaDrive", will, { id: "C3", nome: "", inicio: "2027-01-01", fim: "2027-01-02" })).error, /nome/);
assert.match((await chamar("salvarCampanhaDrive", will, { id: "C3", nome: "A", inicio: "2027-01-05", fim: "2027-01-02" })).error, /fim/);
r = await chamar("salvarCampanhaDrive", will, { id: "C3", nome: "Dia das Mães", inicio: "2027-05-01", fim: "2027-05-10" });
assert.deepEqual(r.campanhas.map((c) => c.id), ["C2", "C1", "C3"]);
r = await chamar("excluirCampanhaDrive", will, "C1");
assert.deepEqual(r.campanhas.map((c) => c.id), ["C2", "C3"]); assert.deepEqual(r.produtos[0].campanhas, ["C2"]);
r = await chamar("salvarProdutoDrive", will, { id: "P2", nome: "Calda", categoria: "", unidade: "", tipo: "Continuo", campanhas: ["C2"], minimo: "5", minimosLoja: { L2: 8, "x y": 3, L3: "abc" }, local: "  Atacadão   Sul " });
const p2 = r.produtos.find((p) => p.id === "P2");
assert.deepEqual({ cat: p2.categoria, un: p2.unidade, camp: p2.campanhas, min: p2.minimo, ml: p2.minimosLoja, loc: p2.local }, { cat: "Geral", un: "Unidades", camp: [], min: 5, ml: { L2: 8 }, loc: "Atacadão Sul" });
r = await chamar("excluirProdutoDrive", will, "P2"); assert.deepEqual(r.produtos.map((p) => p.id), ["P1"]);

// ---- auditoria registrou ----
const aud = (await banco.ler("auditoria/" + hoje)).dados.itens.map((x) => x.acao);
for (const a of ["Cadastrou o colaborador", "Excluiu o colaborador", "Criou o admin", "Alterou as configurações do painel", "Encerrou as sessões em todos os aparelhos", "Excluiu a campanha", "Cadastrou o produto"]) assert.ok(aud.includes(a), a);
assert.ok(!JSON.stringify(aud).includes("abcdef"));
console.log("cadastros.test.mjs: tudo certo");
