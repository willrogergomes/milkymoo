import assert from "node:assert/strict";
import { criarAmbiente } from "./simulador.mjs";
import worker from "../src/index.js";

const amb = criarAmbiente();
const env = { FIREBASE_CONTA: JSON.stringify(amb.conta), fetch: amb.fetch, IMPORT_TOKEN: "segredo-importar" };
const chamar = async (caminho, corpo, cab = {}, metodo = "POST") => {
  const resp = await worker.fetch(new Request("https://w.dev" + caminho, { method: metodo, headers: cab, body: metodo === "POST" ? JSON.stringify(corpo) : undefined }), env);
  return { status: resp.status, cors: resp.headers.get("Access-Control-Allow-Origin"), json: resp.status === 204 ? null : await resp.json() };
};

// CORS e métodos
const op = await chamar("/", null, {}, "OPTIONS"); assert.equal(op.status, 204); assert.equal(op.cors, "*");
assert.equal((await chamar("/", null, {}, "GET")).status, 405);

// função não permitida / permitida
assert.equal((await chamar("/", { fn: "constructor" })).json.__erro, "Função não permitida.");
assert.deepEqual((await chamar("/", { fn: "ping", args: [] })).json.r, { ok: true, versao: 0, importado: false });

// importação protegida
assert.equal((await chamar("/importar", { acao: "verificar" })).json.__erro, "Token de importação inválido.");
assert.equal((await chamar("/importar", { acao: "verificar" }, { "X-Import-Token": "errado" })).json.__erro, "Token de importação inválido.");
const T = { "X-Import-Token": "segredo-importar" };
assert.equal((await chamar("/importar", { acao: "verificar" }, T)).json.r.jaImportado, false);
assert.equal((await chamar("/importar", { acao: "iniciar" }, T)).json.r.ok, true);
assert.equal((await chamar("/importar", { acao: "lote", docs: { "lojas/todas": { itens: [{ id: "L1" }] }, "meta/versao": { n: 1 } } }, T)).json.r.gravados, 2);
assert.match((await chamar("/importar", { acao: "lote", docs: { "../x/y": {} } }, T)).json.__erro, /não permitido/);
assert.match((await chamar("/importar", { acao: "lote", docs: { "meta/importacao": {} } }, T)).json.__erro, /não permitido/);
assert.equal((await chamar("/importar", { acao: "concluir", documentos: 2, todosConferem: true }, T)).json.r.ok, true);

// depois de importado: recusa repetir sem forçar
assert.match((await chamar("/importar", { acao: "iniciar" }, T)).json.__erro, /já recebeu/);
assert.equal((await chamar("/importar", { acao: "iniciar", forcar: true }, T)).json.r.ok, true);
assert.equal((await chamar("/", { fn: "ping" })).json.r.importado, true);
console.log("worker.test.mjs: tudo certo");
