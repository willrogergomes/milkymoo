import assert from "node:assert/strict";
import { criarAmbiente } from "./simulador.mjs";
import { Banco } from "../src/firestore.js";
import { converterExportacao } from "../src/importacao.js";
import { criarHashPin, sha256Hex } from "../src/seguranca.js";
import { hojeTexto } from "../src/tempo.js";
import { deslocarData } from "../src/escalaPonto.js";
import worker from "../src/index.js";

const amb = criarAmbiente();
const env = { FIREBASE_CONTA: JSON.stringify(amb.conta), fetch: amb.fetch, SEGREDO_HASH: "seg-hash", SEGREDO_SESSAO: "seg-sessao", IMPORT_TOKEN: "t" };
const banco = new Banco(env);
const hoje = hojeTexto(env), ontem = deslocarData(hoje, -1), anteontem = deslocarData(hoje, -2);
const cpf = async (n) => sha256Hex("seg-hash|cpf|" + n);
const exp = { formato: 1, abas: {
  Funcionarios: { linhas: [
    ["E1", "Bia", await cpf("11111111111"), "", "Colombo", 120, "", "Ativo", "Fixo"],
    ["E2", "Ana", await cpf("22222222222"), "", "Colombo", 100, "", "Ativo", ""],
    ["E3", "Ina", await cpf("33333333333"), "", "Colombo", 90, "", "Inativo", ""]] },
  Lojas: { linhas: [["L1", "Colombo", "", ""]] },
  Gerentes: { linhas: [["G1", "Willian", "will", await criarHashPin(env, "654321"), "Ativo", "Geral"]] },
  Ponto: { linhas: [
    ["PT0", "E2", "Ana", "Colombo", anteontem, "08:00", "", "Trabalhando", "Taxa"],          // esquecido aberto
    ["PT1", "E1", "Bia", "Colombo", ontem, "08:00", "16:00", "Concluído", "Taxa"]] },       // encerrado
  Escala: { linhas: [[hoje, "E2", "Colombo", "Taxa"], [ontem, "E1", "Colombo", "Taxa"], [deslocarData(hoje, -7), "E2", "Colombo", "Taxa"], [deslocarData(hoje, -7), "E3", "Colombo", "Taxa"]] }
} };
const { docs } = await converterExportacao(exp, { chaveCompras: "a".repeat(32) });
await banco.gravar(Object.keys(docs).map((c) => ({ caminho: c, dados: docs[c] })));
const chamar = async (fn, ...args) => {
  const resp = await worker.fetch(new Request("https://w.dev/", { method: "POST", body: JSON.stringify({ fn, args }) }), env);
  const j = await resp.json(); if (j.__erro) throw new Error(j.__erro); return j.r;
};
const will = (await chamar("loginGerente", "will", "654321", "aparelho-0001")).token;

// ---- fechamento automático dos pontos esquecidos (1x por dia) ----
const painel = await chamar("getDadosCompletos", will, "");
const pt0 = painel.pontos.find((p) => p.id === "PT0");
assert.equal(pt0.saida, "23:59"); assert.equal(pt0.status, "Fechado automático");
const v = painel.versao;
assert.equal((await chamar("getDadosCompletos", will, v)).semMudanca, true);   // não fecha de novo nem muda a versão

// ---- escala ----
const amanha = deslocarData(hoje, 1);
let r = await chamar("definirEscalaDrive", will, amanha, "E2", "Colombo", "");
assert.equal(r.success, true);
let e = (await banco.ler("escala/" + amanha.slice(0, 7))).dados.itens.find((x) => x.data === amanha);
assert.deepEqual(e, { data: amanha, empId: "E2", loja: "Colombo", tipo: "Taxa" });
r = await chamar("definirEscalaDrive", will, amanha, "E1", "Colombo", "");   // fixo => Fixa
assert.equal((await banco.ler("escala/" + amanha.slice(0, 7))).dados.itens.find((x) => x.empId === "E1" && x.data === amanha).tipo, "Fixa");
await chamar("definirEscalaDrive", will, amanha, "E2", "Colombo", "Fixa");     // altera
assert.equal((await banco.ler("escala/" + amanha.slice(0, 7))).dados.itens.find((x) => x.empId === "E2" && x.data === amanha).tipo, "Fixa");
await chamar("definirEscalaDrive", will, amanha, "E2", "", "");                // tira
assert.ok(!(await banco.ler("escala/" + amanha.slice(0, 7))).dados.itens.some((x) => x.empId === "E2" && x.data === amanha));
assert.match((await chamar("definirEscalaDrive", will, amanha, "E3", "Colombo", "")).error, /inativo/);
const enc = await chamar("definirEscalaDrive", will, ontem, "E1", "", "");     // diária encerrada
assert.equal(enc.encerrada, true); assert.match(enc.error, /encerrada/);
assert.match((await chamar("definirEscalaDrive", will, "13/11/2026", "E1", "Colombo", "")).error, /Data inválida/);

// ---- copiar semana ----
const seg = deslocarData(hoje, 0);          // usa a semana que começa hoje como destino
r = await chamar("copiarSemanaEscalaDrive", will, seg);
assert.equal(r.success, true);
const copiadas = r.escala.filter((x) => x.data >= seg && x.data <= deslocarData(seg, 6));
// origem = 7 dias antes: E2 (ativa) copia; E3 (inativa) não
assert.ok(copiadas.some((x) => x.data === hoje && x.empId === "E2")); assert.ok(!copiadas.some((x) => x.empId === "E3"));
// a escala de ontem (encerrada) foi preservada
assert.ok(r.escala.some((x) => x.data === ontem && x.empId === "E1"));

// ---- lançar e desfazer diária ----
assert.match((await chamar("lancarDiariaDrive", will, { data: amanha, empId: "E1", loja: "Colombo", entrada: "08:00", saida: "12:00" })).error, /hoje ou dias que já passaram/);
assert.match((await chamar("lancarDiariaDrive", will, { data: ontem, empId: "E1", loja: "", entrada: "08:00", saida: "12:00" })).error, /Selecione a loja/);
assert.match((await chamar("lancarDiariaDrive", will, { data: ontem, empId: "E1", loja: "Colombo", entrada: "12:00", saida: "08:00" })).error, /depois da entrada/);
assert.match((await chamar("lancarDiariaDrive", will, { data: ontem, empId: "E1", loja: "Colombo", entrada: "08:00", saida: "12:00" })).error, /já tem ponto/);
assert.match((await chamar("lancarDiariaDrive", will, { data: ontem, empId: "XX", loja: "Colombo", entrada: "08:00", saida: "12:00" })).error, /não encontrado/);
r = await chamar("lancarDiariaDrive", will, { data: deslocarData(hoje, -3), empId: "E1", loja: "Colombo", entrada: "09:00", saida: "13:00" });
const lanc = r.pontos.find((p) => p.empId === "E1" && p.data === deslocarData(hoje, -3));
assert.equal(lanc.status, "Lançado por Willian"); assert.equal(lanc.tipo, "Fixa");
assert.match((await chamar("desfazerLancamentoDrive", will, "E1", ontem)).error, /manuais/);
r = await chamar("desfazerLancamentoDrive", will, "E1", deslocarData(hoje, -3));
assert.ok(!r.pontos.some((p) => p.empId === "E1" && p.data === deslocarData(hoje, -3)));

// ---- ponto do taxeiro: entrada, clique duplo, saída ----
await chamar("definirEscalaDrive", will, hoje, "E2", "Colombo", "Taxa");
const login = await chamar("loginTaxeiro", "222.222.222-22", "aparelho-7777");
assert.equal(login.estado, "escalado");
let s = await chamar("iniciarExpediente", login.token);
assert.equal(s.estado, "trabalhando"); assert.match(s.entrada, /^\d{2}:\d{2}$/); assert.equal(s.empId, undefined);
await chamar("iniciarExpediente", login.token);   // clique duplo
const pontosHoje = (await banco.ler("ponto/" + hoje.slice(0, 7))).dados.itens.filter((p) => p.empId === "E2" && p.data === hoje);
assert.equal(pontosHoje.length, 1);
s = await chamar("encerrarExpediente", login.token);
assert.equal(s.estado, "concluido"); assert.match(s.saida, /^\d{2}:\d{2}$/);
await chamar("encerrarExpediente", login.token);  // duplo também não quebra
const final = (await banco.ler("ponto/" + hoje.slice(0, 7))).dados.itens.find((p) => p.empId === "E2" && p.data === hoje);
assert.equal(final.status, "Concluído");
// token inválido e dia encerrado não escala mais
assert.equal((await chamar("iniciarExpediente", login.token + "x")).estado, "invalido");
assert.equal((await chamar("definirEscalaDrive", will, hoje, "E2", "", "")).encerrada, true);
const aud = (await banco.ler("auditoria/" + hoje)).dados.itens.map((x) => x.acao);
for (const a of ["Escalou", "Tirou da escala", "Copiou a escala da semana anterior", "Lançou a diária à mão", "Desfez o lançamento da diária", "Bateu a entrada", "Bateu a saída"]) assert.ok(aud.includes(a), a);
assert.equal(aud.filter((a) => a === "Bateu a entrada").length, 1);
console.log("escalaPonto.test.mjs: tudo certo");
