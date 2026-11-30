import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";

export function criarAmbiente() {
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const pem = privateKey.export({ type: "pkcs8", format: "pem" });
  const conta = { client_email: "x@y.iam.gserviceaccount.com", private_key: pem, project_id: "teste" };
  const docs = new Map(); let relogioDoc = 1; const estado = { chamadasToken: 0, injetarConflito: 0 };
  const tempo = () => new Date(2026, 0, 1, 0, 0, relogioDoc++).toISOString();
  const simulador = () => async (url, op = {}) => {
    const json = (o, status = 200) => ({ ok: status < 300, status, json: async () => o, text: async () => JSON.stringify(o) });
    if (url.startsWith("https://oauth2.googleapis.com/token")) {
      estado.chamadasToken++;
      const jwt = op.body.split("assertion=")[1];
      assert.equal(jwt.split(".").length, 3);
      return json({ access_token: "tok" + estado.chamadasToken, expires_in: 3600 });
    }
    assert.ok((op.headers.Authorization || "").startsWith("Bearer tok"));
    const raiz = "https://firestore.googleapis.com/v1/";
    const rel = url.slice(raiz.length);
    const prefixo = "projects/teste/databases/(default)/documents";
    if (rel === prefixo + ":batchGet") {
      const pedidos = JSON.parse(op.body).documents;
      return json(pedidos.map((n) => docs.has(n) ? { found: { name: n, fields: docs.get(n).fields, updateTime: docs.get(n).updateTime } } : { missing: n }));
    }
    if (rel === prefixo + ":commit") {
      const { writes } = JSON.parse(op.body);
      if (estado.injetarConflito > 0) { estado.injetarConflito--; return json({ error: { status: "ABORTED" } }, 409); }
      for (const w of writes) {
        const nome = w.update ? w.update.name : w.delete;
        if (!nome) continue;
        const ex = docs.get(nome);
        if (w.currentDocument?.exists === false && ex) return json({ error: { status: "FAILED_PRECONDITION" } }, 400);
        if (w.currentDocument?.updateTime && (!ex || ex.updateTime !== w.currentDocument.updateTime)) return json({ error: { status: "FAILED_PRECONDITION" } }, 400);
      }
      const resultados = [];
      for (const w of writes) {
        if (w.update) { docs.set(w.update.name, { fields: w.update.fields, updateTime: tempo() }); resultados.push({}); }
        else if (w.delete) { docs.delete(w.delete); resultados.push({}); }
        else if (w.transform) {
          const n = w.transform.document; const ex = docs.get(n) || { fields: {} };
          const novo = Number(ex.fields.n?.integerValue || 0) + 1;
          docs.set(n, { fields: { ...ex.fields, n: { integerValue: String(novo) } }, updateTime: tempo() });
          resultados.push({ transformResults: [{ integerValue: String(novo) }] });
        }
      }
      return json({ writeResults: resultados });
    }
    const mLista = /^projects\/teste\/databases\/\(default\)\/documents\/([a-z_]+)\?/.exec(rel);
    if (mLista) {
      const col = prefixo + "/" + mLista[1] + "/";
      const nomes = [...docs.keys()].filter((k) => k.startsWith(col));
      return json({ documents: nomes.map((name) => ({ name })) });
    }
    if (rel.startsWith(prefixo + "/")) {
      if (!docs.has(rel)) return json({ error: { status: "NOT_FOUND" } }, 404);
      return json({ name: rel, fields: docs.get(rel).fields, updateTime: docs.get(rel).updateTime });
    }
    throw new Error("URL inesperada " + url);
  };
  return { conta, docs, estado, fetch: simulador() };
}
