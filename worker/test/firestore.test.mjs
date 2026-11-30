import assert from "node:assert/strict";
import { criarAmbiente } from "./simulador.mjs";
import { Banco, paraFirestore, doFirestore, obterToken, esquecerToken } from "../src/firestore.js";

// ---- valores ----
const amostra = { a: 1, b: 1.5, c: "x", d: true, e: null, f: [1, { g: "h" }], i: { j: [] } };
assert.deepEqual(doFirestore(paraFirestore(amostra)), amostra);

const amb = criarAmbiente();
const docs = amb.docs;
const estadoSim = amb.estado;
const env = { FIREBASE_CONTA: JSON.stringify(amb.conta), fetch: amb.fetch };
const banco = new Banco(env);

// token é reaproveitado
await obterToken(env); await obterToken(env);
assert.equal(estadoSim.chamadasToken, 1);

// ler inexistente
assert.equal(await banco.ler("lojas/todas"), null);

// criar via atualizar (nao-existe) e contador
let r = await banco.atualizar("lojas/todas", (d) => ({ itens: [...(d?.itens || []), { id: "L1", nome: "Colombo" }] }));
assert.deepEqual(r.itens, [{ id: "L1", nome: "Colombo" }]);
assert.equal((await banco.ler("meta/versao")).dados.n, 1);

// segunda gravação acumula
await banco.atualizar("lojas/todas", (d) => ({ itens: [...d.itens, { id: "L2", nome: "Araucaria" }] }));
assert.equal((await banco.ler("lojas/todas")).dados.itens.length, 2);
assert.equal((await banco.ler("meta/versao")).dados.n, 2);

// conflito injetado: repete e consegue
estadoSim.injetarConflito = 2;
await banco.atualizar("lojas/todas", (d) => ({ itens: [...d.itens, { id: "L3", nome: "Fazenda" }] }));
assert.equal((await banco.ler("lojas/todas")).dados.itens.length, 3);

// duas atualizações concorrentes: nenhuma se perde
await Promise.all([
  banco.atualizar("lojas/todas", (d) => ({ itens: [...d.itens, { id: "A" }] })),
  banco.atualizar("lojas/todas", (d) => ({ itens: [...d.itens, { id: "B" }] }))
]);
const ids = (await banco.ler("lojas/todas")).dados.itens.map((x) => x.id).sort();
assert.deepEqual(ids, ["A", "B", "L1", "L2", "L3"]);

// não gravar quando a função devolve undefined
const antes = (await banco.ler("meta/versao")).dados.n;
await banco.atualizar("lojas/todas", () => undefined);
assert.equal((await banco.ler("meta/versao")).dados.n, antes);

// lerVarios
const v = await banco.lerVarios(["lojas/todas", "funcionarios/todos"]);
assert.ok(v["lojas/todas"]); assert.equal(v["funcionarios/todos"], null);

// gravar vários atômico: pré-condição falsa não aplica nada
const lojas = await banco.ler("lojas/todas");
const falha = await banco.gravar([
  { caminho: "x/um", dados: { a: 1 }, versaoEsperada: "nao-existe" },
  { caminho: "lojas/todas", dados: { itens: [] }, versaoEsperada: "2000-01-01T00:00:00Z" }
], "meta/versao");
assert.equal(falha.conflito, true);
assert.equal(await banco.ler("x/um"), null);
assert.equal((await banco.ler("lojas/todas")).versao, lojas.versao);

// apagar
await banco.gravar([{ caminho: "x/um", dados: { a: 1 } }]);
assert.ok(await banco.ler("x/um"));
await banco.gravar([{ caminho: "x/um", apagar: true }]);
assert.equal(await banco.ler("x/um"), null);

console.log("firestore.test.mjs: tudo certo");
