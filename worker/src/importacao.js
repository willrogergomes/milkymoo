// Converte o JSON gerado por exportarDadosMigracao (Apps Script) nos documentos do Firestore.
// converterExportacao() é pura (sem rede) e devolve também um relatório para conferir com a planilha.

const NIVEL_GERAL = "Geral";
const NIVEL_ADMIN = "Admin";
const MAX_PEDIDOS_RECENTES = 100;
const LIMITE_DOC_BYTES = 900 * 1024;

const txt = (v) => (v === null || v === undefined ? "" : String(v).trim());

export async function sha256Hex(texto) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(texto));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export function normalizarCpf(v) {
  let d = txt(v).replace(/\D/g, "");
  if (!d) return "";
  while (d.length < 11) d = "0" + d;
  return d;
}
const eHashCpf = (v) => /^[0-9a-f]{64}$/i.test(txt(v));

// "2026-11-13", "2026-11-13T..", "13/11/2026" -> "2026-11-13"; senão ""
export function dataIso(v) {
  const t = txt(v);
  let m = /^(\d{4})-(\d{2})-(\d{2})/.exec(t);
  if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})/.exec(t);
  if (m) return `${m[3]}-${m[2].padStart(2, "0")}-${m[1].padStart(2, "0")}`;
  return "";
}
// "2026-11-13 08:30:15" / "2026-11-13T08:30" -> "2026-11-13 08:30"
export function dataHoraIso(v) {
  const t = txt(v);
  const m = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}):(\d{2})/.exec(t);
  if (m) return `${m[1]} ${m[2]}:${m[3]}`;
  return dataIso(t) ? dataIso(t) + " 00:00" : t;
}
export function horaTexto(v) {
  const t = txt(v);
  const m = /^(\d{1,2}):(\d{2})/.exec(t);
  return m ? m[1].padStart(2, "0") + ":" + m[2] : t;
}
const numeroMinimo = (v) => {
  if (v === "" || v === null || v === undefined) return null;
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 && n <= 9999 && n === Math.floor(n) ? n : null;
};
function minimosLoja(texto) {
  const saida = {};
  try {
    const o = JSON.parse(txt(texto) || "{}");
    for (const id of Object.keys(o)) { const n = numeroMinimo(o[id]); if (n !== null) saida[id] = n; }
  } catch (e) { /* ignora */ }
  return saida;
}
const porNome = (a, b) => String(a.nome).localeCompare(String(b.nome), "pt-BR");

export async function converterExportacao(exp, { segredoHash = "", chaveCompras = "" } = {}) {
  if (!exp || exp.formato !== 1 || !exp.abas) throw new Error("Arquivo de exportação inválido.");
  const A = (nome) => (exp.abas[nome] && exp.abas[nome].linhas) || [];
  const docs = {};
  const avisos = [];
  const contagem = { entrada: {}, saida: {} };
  const entrada = (nome) => { contagem.entrada[nome] = A(nome).length; };
  ["Funcionarios", "Lojas", "Escala", "Ponto", "Ponto Historico", "Contas", "Pedidos", "Pedidos Historico", "Produtos", "Campanhas", "Gerentes", "Config", "Auditoria"].forEach(entrada);

  // --- funcionários ---
  const funcionarios = [];
  let cpfsSemHash = 0;
  for (const l of A("Funcionarios")) {
    if (!txt(l[0])) continue;
    const bruto = txt(l[2]);
    let cpfHash = "";
    if (eHashCpf(bruto)) cpfHash = bruto;
    else if (normalizarCpf(bruto).length === 11) {
      if (!segredoHash) { cpfsSemHash++; }
      else cpfHash = await sha256Hex(segredoHash + "|cpf|" + normalizarCpf(bruto));
    }
    funcionarios.push({
      id: txt(l[0]), nome: txt(l[1]), cpfHash, telefone: txt(l[3]), loja: txt(l[4]),
      diaria: parseFloat(l[5]) || 0, pix: txt(l[6]), status: txt(l[7]) || "Ativo",
      vinculo: txt(l[8]) === "Fixo" ? "Fixo" : "Taxa"
    });
  }
  if (cpfsSemHash) avisos.push(`${cpfsSemHash} CPF(s) estavam em texto puro e ficaram sem hash porque SEGREDO_HASH não foi informado.`);
  funcionarios.sort(porNome);
  docs["funcionarios/todos"] = { itens: funcionarios };

  // --- lojas ---
  docs["lojas/todas"] = { itens: A("Lojas").filter((l) => txt(l[0])).map((l) => ({ id: txt(l[0]), nome: txt(l[1]), telefone: txt(l[2]), endereco: txt(l[3]) })).sort(porNome) };

  // --- gerentes ---
  const gerentes = A("Gerentes").filter((l) => txt(l[0])).map((l) => ({
    id: txt(l[0]), nome: txt(l[1]), usuario: txt(l[2]) || txt(l[1]), pin: txt(l[3]),
    status: txt(l[4]) || "Ativo", nivel: txt(l[5]) === NIVEL_GERAL ? NIVEL_GERAL : NIVEL_ADMIN
  }));
  const ativos = gerentes.filter((g) => g.pin && g.status === "Ativo");
  if (ativos.length && !ativos.some((g) => g.nivel === NIVEL_GERAL)) {
    const willian = ativos.find((g) => /^willia[nm]$/i.test(g.nome.split(/\s+/)[0]) || /^willia[nm]/i.test(g.usuario));
    (willian || ativos[0]).nivel = NIVEL_GERAL;
    avisos.push("Nenhum gerente tinha nível Geral; foi marcado como Geral: " + (willian || ativos[0]).nome);
  }
  if (gerentes.some((g) => !g.pin)) avisos.push("Há gerente(s) sem PIN (ficam sem acesso até definir um PIN).");
  gerentes.sort(porNome);
  docs["gerentes/todos"] = { itens: gerentes };

  // --- produtos e campanhas ---
  docs["produtos/todos"] = {
    itens: A("Produtos").filter((l) => txt(l[0])).map((l) => ({
      id: txt(l[0]), nome: txt(l[1]), categoria: txt(l[2]) || "Geral", unidade: txt(l[3]) || "Unidades",
      tipo: txt(l[4]) === "Sazonal" ? "Sazonal" : "Continuo",
      campanhas: txt(l[5]).split(",").map((x) => x.trim()).filter(Boolean),
      minimo: numeroMinimo(l[6]), minimosLoja: minimosLoja(l[7]), local: txt(l[8])
    })).sort(porNome)
  };
  docs["campanhas/todas"] = {
    itens: A("Campanhas").filter((l) => txt(l[0])).map((l) => ({ id: txt(l[0]), nome: txt(l[1]), inicio: dataIso(l[2]), fim: dataIso(l[3]) }))
      .sort((a, b) => (a.inicio < b.inicio ? -1 : a.inicio > b.inicio ? 1 : 0))
  };

  // --- escala, por mês ---
  const escalaMeses = {};
  let escalaSemData = 0;
  const vistosEscala = new Set();
  for (const l of A("Escala")) {
    if (!txt(l[0]) || !txt(l[1])) continue;
    const data = dataIso(l[0]);
    if (!data) { escalaSemData++; continue; }
    const chave = data + "|" + txt(l[1]);
    if (vistosEscala.has(chave)) { avisos.push(`Escala duplicada ignorada: ${data} / ${txt(l[1])}`); continue; }
    vistosEscala.add(chave);
    (escalaMeses[data.slice(0, 7)] ||= []).push({ data, empId: txt(l[1]), loja: txt(l[2]), tipo: txt(l[3]) });
  }
  if (escalaSemData) avisos.push(`${escalaSemData} linha(s) da Escala sem data legível foram ignoradas.`);
  for (const mes of Object.keys(escalaMeses)) docs[`escala/${mes}`] = { itens: escalaMeses[mes].sort((a, b) => (a.data + a.empId < b.data + b.empId ? -1 : 1)) };

  // --- ponto (atual + histórico), por mês ---
  const pontoMeses = {};
  const idsPonto = new Set();
  let pontoSemData = 0, pontoSemId = 0;
  for (const aba of ["Ponto", "Ponto Historico"]) {
    for (const l of A(aba)) {
      if (!txt(l[1])) continue;
      const data = dataIso(l[4]);
      if (!data) { pontoSemData++; continue; }
      const id = txt(l[0]);
      if (!id) { pontoSemId++; continue; }
      if (idsPonto.has(id)) { avisos.push(`Ponto repetido ignorado: ${id}`); continue; }
      idsPonto.add(id);
      (pontoMeses[data.slice(0, 7)] ||= []).push({
        id, empId: txt(l[1]), nome: txt(l[2]), loja: txt(l[3]), data, entrada: horaTexto(l[5]), saida: horaTexto(l[6]),
        status: txt(l[7]) || "Trabalhando", tipo: txt(l[8]) === "Fixa" ? "Fixa" : "Taxa"
      });
    }
  }
  if (pontoSemData) avisos.push(`${pontoSemData} ponto(s) sem data legível foram ignorados.`);
  if (pontoSemId) avisos.push(`${pontoSemId} ponto(s) sem ID foram ignorados.`);
  for (const mes of Object.keys(pontoMeses)) docs[`ponto/${mes}`] = { itens: pontoMeses[mes].sort((a, b) => (a.data + a.entrada < b.data + b.entrada ? -1 : 1)) };

  // --- contas, por ano de vencimento ---
  const contasAno = {};
  let contasSemData = 0;
  for (const l of A("Contas")) {
    if (!txt(l[0])) continue;
    const venc = dataIso(l[5]);
    if (!venc) contasSemData++;
    (contasAno[venc ? venc.slice(0, 4) : "sem-data"] ||= []).push({
      id: txt(l[0]), descricao: txt(l[1]), loja: txt(l[2]), categoria: txt(l[3]), valor: Number(l[4]) || 0,
      vencimento: venc, status: txt(l[6]) || "Aberta", dataPagamento: dataIso(l[7]), recorrente: txt(l[8]) === "Sim", linhaPagamento: txt(l[9])
    });
  }
  if (contasSemData) avisos.push(`${contasSemData} conta(s) sem vencimento legível ficaram em contas/sem-data.`);
  for (const ano of Object.keys(contasAno)) docs[`contas/${ano}`] = { itens: contasAno[ano] };

  // --- pedidos: os 100 mais recentes (incluindo o último de cada loja) ficam juntos; o resto vai por mês ---
  const pedidos = [];
  const idsPedido = new Set();
  for (const aba of ["Pedidos", "Pedidos Historico"]) {
    for (const l of A(aba)) {
      if (!txt(l[0]) || idsPedido.has(txt(l[0]))) continue;
      idsPedido.add(txt(l[0]));
      let itens = [];
      try { const j = JSON.parse(l[3]); if (Array.isArray(j)) itens = j; } catch (e) { /* mantém vazio */ }
      pedidos.push({ id: txt(l[0]), dataHora: dataHoraIso(l[1]), loja: txt(l[2]), itens, status: txt(l[4]) || "Novo", dataCompra: dataIso(l[5]) });
    }
  }
  pedidos.sort((a, b) => (a.dataHora < b.dataHora ? 1 : -1));
  const vistos = new Set(), recentes = [], usados = new Set();
  for (const p of pedidos) if (!vistos.has(p.loja)) { vistos.add(p.loja); usados.add(p.id); recentes.push(p); }
  for (const p of pedidos) if (recentes.length < MAX_PEDIDOS_RECENTES && !usados.has(p.id)) { usados.add(p.id); recentes.push(p); }
  recentes.sort((a, b) => (a.dataHora < b.dataHora ? 1 : -1));
  docs["pedidos/recentes"] = { itens: recentes };
  const historico = {};
  for (const p of pedidos) if (!usados.has(p.id)) (historico[(p.dataHora || "sem-data").slice(0, 7)] ||= []).push(p);
  for (const mes of Object.keys(historico)) docs[`pedidos_historico/${mes}`] = { itens: historico[mes] };

  // --- configuração do painel ---
  const cfg = (exp.abas["Config"] && exp.abas["Config"].linhas[0]) || [];
  docs["config/painel"] = { webUrl: txt(cfg[0]), logoUrl: txt(cfg[1]), fundoUrl: txt(cfg[2]), chaveCompras: txt(chaveCompras) };
  if (!chaveCompras) avisos.push("CHAVE_COMPRAS não foi informada: o link de contagem das lojas vai pedir uma chave nova.");

  // --- auditoria, por dia ---
  const auditoriaDia = {};
  for (const l of A("Auditoria")) {
    const quando = dataHoraIso(l[0]);
    const dia = dataIso(quando) || "sem-data";
    (auditoriaDia[dia] ||= []).push({ quando, quem: txt(l[1]), acao: txt(l[2]), detalhe: txt(l[3]) });
  }
  for (const dia of Object.keys(auditoriaDia)) docs[`auditoria/${dia}`] = { itens: auditoriaDia[dia] };

  docs["meta/versao"] = { n: 1 };

  // --- conferência ---
  const contar = (prefixo) => Object.keys(docs).filter((k) => k.startsWith(prefixo + "/")).reduce((t, k) => t + (docs[k].itens ? docs[k].itens.length : 0), 0);
  contagem.saida = {
    Funcionarios: funcionarios.length,
    Lojas: docs["lojas/todas"].itens.length,
    Gerentes: gerentes.length,
    Produtos: docs["produtos/todos"].itens.length,
    Campanhas: docs["campanhas/todas"].itens.length,
    Escala: contar("escala"),
    Ponto: contar("ponto"),
    Contas: contar("contas"),
    Pedidos: contar("pedidos") + contar("pedidos_historico"),
    Auditoria: contar("auditoria")
  };
  const validas = (nome, ok) => A(nome).filter(ok).length;
  const comId = (l) => !!txt(l[0]);
  const esperado = {
    Funcionarios: validas("Funcionarios", comId), Lojas: validas("Lojas", comId), Gerentes: validas("Gerentes", comId),
    Produtos: validas("Produtos", comId), Campanhas: validas("Campanhas", comId),
    Escala: validas("Escala", (l) => txt(l[0]) && txt(l[1])),
    Ponto: validas("Ponto", (l) => txt(l[1])) + validas("Ponto Historico", (l) => txt(l[1])),
    Contas: validas("Contas", comId),
    Pedidos: validas("Pedidos", comId) + validas("Pedidos Historico", comId),
    Auditoria: A("Auditoria").length
  };
  const conferencia = Object.keys(esperado).map((k) => ({ grupo: k, planilha: esperado[k], firestore: contagem.saida[k], confere: esperado[k] === contagem.saida[k] }));
  for (const [caminho, d] of Object.entries(docs)) {
    const tam = new TextEncoder().encode(JSON.stringify(d)).length;
    if (tam > LIMITE_DOC_BYTES) avisos.push(`Documento ${caminho} tem ${(tam / 1024).toFixed(0)} KB (limite do Firestore: 1 MiB).`);
  }
  return { docs, relatorio: { conferencia, avisos, documentos: Object.keys(docs).length } };
}

// Grava os documentos no Firestore. Recusa se já houve importação (para nunca apagar dados vivos), salvo forcar=true.
export async function importarParaFirestore(banco, exp, opcoes = {}) {
  const { forcar = false, segredoHash = "", chaveCompras = "" } = opcoes;
  const ja = await banco.ler("meta/importacao");
  if (ja && !forcar) throw new Error("Este banco já recebeu uma importação em " + ja.dados.quando + ". Para repetir, confirme o forçar (isso substitui os dados).");
  const { docs, relatorio } = await converterExportacao(exp, { segredoHash, chaveCompras });
  const caminhos = Object.keys(docs);
  for (let i = 0; i < caminhos.length; i += 100) {
    const r = await banco.gravar(caminhos.slice(i, i + 100).map((c) => ({ caminho: c, dados: docs[c] })));
    if (!r.ok) throw new Error("Falha ao gravar o lote " + (i / 100 + 1));
  }
  const quando = new Date().toISOString();
  await banco.gravar([{ caminho: "meta/importacao", dados: { quando, documentos: caminhos.length, todosConferem: relatorio.conferencia.every((c) => c.confere) } }]);
  return { quando, ...relatorio };
}
