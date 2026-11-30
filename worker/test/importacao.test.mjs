import assert from "node:assert/strict";
import { converterExportacao, dataIso, dataHoraIso, horaTexto, normalizarCpf, sha256Hex } from "../src/importacao.js";

assert.equal(dataIso("2026-11-13"), "2026-11-13");
assert.equal(dataIso("13/11/2026"), "2026-11-13");
assert.equal(dataIso("lixo"), "");
assert.equal(dataHoraIso("2026-11-13 08:30:15"), "2026-11-13 08:30");
assert.equal(horaTexto("8:05"), "08:05");
assert.equal(normalizarCpf(1234567890), "01234567890");

const SEG = "segredo-teste";
const cpfHash = await sha256Hex(SEG + "|cpf|" + "12345678901");
const exp = {
  formato: 1,
  abas: {
    Funcionarios: { linhas: [
      ["EMP1", "Bia", "123.456.789-01", "4199999", "Colombo", 120, "pix1", "Ativo", "Fixo"],
      ["EMP2", "Ana", cpfHash, 41988, "Araucaria", "100", "", "", ""],
      ["", "vazio", "", "", "", "", "", "", ""]
    ] },
    Lojas: { linhas: [["L2", "Colombo", "", ""], ["L1", "Araucaria", "41", "Rua A"]] },
    Gerentes: { linhas: [["G1", "Willian", "will", "v2:" + "a".repeat(32) + ":" + "b".repeat(64), "Ativo", ""], ["G2", "Zeca", "zeca", "1234", "Ativo", "Admin"]] },
    Produtos: { linhas: [["P1", "Leite", "Laticínios", "Litros", "", "", 4, '{"L1":6,"L2":"x"}', "Atacadão"], ["P2", "Cobertura", "", "", "Sazonal", "C1,C2", "", "", ""]] },
    Campanhas: { linhas: [["C1", "Páscoa", "2027-03-01", "2027-04-05"], ["C0", "Natal", "2026-12-01", "2026-12-25"]] },
    Escala: { linhas: [["2026-11-13", "EMP1", "Colombo", "Taxa"], ["2026-11-13", "EMP1", "Colombo", "Taxa"], ["2026-12-02", "EMP2", "Araucaria", ""], ["lixo", "EMP2", "x", ""]] },
    Ponto: { linhas: [["PT1", "EMP1", "Bia", "Colombo", "2026-11-13", "08:00", "16:00", "Concluído", "Taxa"], ["PT2", "EMP2", "Ana", "Araucaria", "2026-11-14", "09:00", "", "Trabalhando", ""]] },
    "Ponto Historico": { linhas: [["PT0", "EMP1", "Bia", "Colombo", "2026-07-02", "08:00", "12:00", "Concluído", "Fixa"], ["PT1", "EMP1", "Bia", "Colombo", "2026-11-13", "08:00", "16:00", "Concluído", "Taxa"]] },
    Contas: { linhas: [["C1", "Luz", "Colombo", "Contas", 250.5, "2026-11-20", "Aberta", "", "Sim", ""], ["C2", "Água", "", "", "", "", "Paga", "", "", ""]] },
    Pedidos: { linhas: [["PD2", "2026-11-14 10:00:00", "Colombo", '[{"i":"P1","q":3,"c":""}]', "Novo", ""], ["PD1", "2026-11-07 10:00:00", "Colombo", "[]", "Comprado", "2026-11-08"]] },
    "Pedidos Historico": { linhas: [["PD0", "2026-09-07 10:00", "Araucaria", "isso nao é json", "Novo", ""]] },
    Config: { linhas: [["https://x", "https://logo.png", ""]] },
    Auditoria: { linhas: [["2026-11-14 10:00:01", "Will", "Entrou", ""], ["2026-11-14 11:00:00", "Will", "Saiu", "x"]] }
  }
};
const { docs, relatorio } = await converterExportacao(exp, { segredoHash: SEG, chaveCompras: "K" });

// funcionários: hash do CPF em texto puro, telefone como texto, vínculo
const f = docs["funcionarios/todos"].itens;
assert.deepEqual(f.map((x) => x.nome), ["Ana", "Bia"]);
assert.equal(f[1].cpfHash, cpfHash); assert.equal(f[0].cpfHash, cpfHash);
assert.equal(f[1].vinculo, "Fixo"); assert.equal(f[0].vinculo, "Taxa"); assert.equal(f[0].telefone, "41988"); assert.equal(f[0].diaria, 100);
assert.equal(f[0].status, "Ativo");
// lojas ordenadas
assert.deepEqual(docs["lojas/todas"].itens.map((x) => x.nome), ["Araucaria", "Colombo"]);
// gerentes: Willian vira Geral
assert.equal(docs["gerentes/todos"].itens.find((g) => g.nome === "Willian").nivel, "Geral");
// produtos
const p = docs["produtos/todos"].itens;
assert.deepEqual(p.find((x) => x.id === "P1").minimosLoja, { L1: 6 });
assert.equal(p.find((x) => x.id === "P1").minimo, 4);
assert.deepEqual(p.find((x) => x.id === "P2").campanhas, ["C1", "C2"]);
assert.equal(p.find((x) => x.id === "P2").tipo, "Sazonal");
// campanhas ordenadas por início
assert.deepEqual(docs["campanhas/todas"].itens.map((x) => x.id), ["C0", "C1"]);
// escala: duplicata e data ruim ignoradas
assert.equal(docs["escala/2026-11"].itens.length, 1); assert.equal(docs["escala/2026-12"].itens.length, 1);
// ponto: junta histórico sem duplicar PT1
assert.equal(docs["ponto/2026-11"].itens.length, 2); assert.equal(docs["ponto/2026-07"].itens[0].tipo, "Fixa");
assert.equal(docs["ponto/2026-11"].itens.find((x) => x.id === "PT2").tipo, "Taxa");
// contas
assert.equal(docs["contas/2026"].itens.length, 1); assert.equal(docs["contas/sem-data"].itens.length, 1);
assert.equal(docs["contas/2026"].itens[0].recorrente, true);
// pedidos: recentes (até 100) + nenhum no histórico neste exemplo pequeno
assert.equal(docs["pedidos/recentes"].itens.length, 3);
assert.equal(docs["pedidos/recentes"].itens[0].id, "PD2"); assert.equal(docs["pedidos/recentes"].itens[0].dataHora, "2026-11-14 10:00");
// config
assert.deepEqual(docs["config/painel"], { webUrl: "https://x", logoUrl: "https://logo.png", fundoUrl: "", chaveCompras: "K" });
// auditoria por dia
assert.equal(docs["auditoria/2026-11-14"].itens.length, 2);
assert.equal(docs["meta/versao"].n, 1);
// conferência: tudo bate exceto o que foi ignorado de propósito
const dif = relatorio.conferencia.filter((c) => !c.confere).map((c) => c.grupo).sort();
assert.deepEqual(dif, ["Escala", "Ponto"]);   // 2 ignoradas na escala (duplicada+data ruim) e 1 ponto repetido
assert.ok(relatorio.avisos.some((a) => a.includes("Escala duplicada")));
assert.ok(relatorio.avisos.some((a) => a.includes("Ponto repetido")));
console.log("importacao.test.mjs: tudo certo");
