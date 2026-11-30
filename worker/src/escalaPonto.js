// Escala (quem trabalha onde em cada dia) e ponto (entrada, saída e lançamentos manuais).
import { Recusa } from "./firestore.js";
import { exigirSessao, registrarLog } from "./sessao.js";
import { txt, sucesso, falha } from "./util.js";
import { hojeTexto, itensDe } from "./tempo.js";
import { janelaEscala, janelaPontos } from "./leitura.js";
import { situacaoPorToken, respostaPonto } from "./acesso.js";
import { fecharPontosVencidos } from "./manutencao.js";

export const PREFIXO_LANCADO = "Lançado por ";
const FORMATO_DATA = /^\d{4}-\d{2}-\d{2}$/;
const FORMATO_HORA = /^\d{2}:\d{2}$/;

export function deslocarData(texto, dias) {
  const [a, m, d] = texto.split("-").map(Number);
  return new Date(Date.UTC(a, m - 1, d + dias)).toISOString().slice(0, 10);
}
const horaAgora = (env) => new Intl.DateTimeFormat("sv-SE", { timeZone: env.FUSO || "America/Sao_Paulo", hour: "2-digit", minute: "2-digit", hour12: false }).format(new Date());
const encerradasDe = (docsPonto) => {
  const m = {};
  docsPonto.forEach((d) => itensDe({ dados: d }).forEach((p) => { if (p.empId && p.saida) m[p.data + "|" + p.empId] = true; }));
  return m;
};
const ordenarEscala = (itens) => [...itens].sort((a, b) => (a.data + a.empId < b.data + b.empId ? -1 : 1));

// ---------- escala ----------
export async function definirEscalaDrive(ctx, token, data, empId, loja, tipo) {
  const sessao = await exigirSessao(ctx, token);
  data = txt(data); empId = txt(empId); loja = txt(loja);
  if (!FORMATO_DATA.test(data)) throw falha("Data inválida.");
  const mes = data.slice(0, 7);
  let registro = null;
  const r = await ctx.banco.atualizarVarios(["funcionarios/todos", "escala/" + mes, "ponto/" + mes], (d) => {
    registro = null;
    const func = itensDe({ dados: d["funcionarios/todos"] }).find((f) => f.id === empId);
    if (func && String(func.status || "Ativo") === "Inativo") throw falha("Colaborador inativo: reative o cadastro antes de escalar.");
    // A tela pode estar desatualizada: quem decide é o banco
    if (encerradasDe([d["ponto/" + mes]])[data + "|" + empId]) {
      throw new Recusa({ success: false, encerrada: true, error: "Esta diária já foi encerrada e não pode ser alterada." });
    }
    const tipoFinal = tipo === "Fixa" || tipo === "Taxa" ? tipo : func && func.vinculo === "Fixo" ? "Fixa" : "Taxa";
    const itens = itensDe({ dados: d["escala/" + mes] });
    const atual = itens.find((x) => x.data === data && x.empId === empId);
    const nome = func ? func.nome : empId;
    let novo, acao, detalhe;
    if (!loja) {
      if (!atual) return {};
      novo = itens.filter((x) => x !== atual); acao = "Tirou da escala"; detalhe = nome + " | " + data;
    } else if (atual) {
      novo = itens.map((x) => (x === atual ? { ...x, loja, tipo: tipoFinal } : x)); acao = "Alterou a escala"; detalhe = nome + " | " + data + " | " + loja + " | " + tipoFinal;
    } else {
      novo = [...itens, { data, empId, loja, tipo: tipoFinal }]; acao = "Escalou"; detalhe = nome + " | " + data + " | " + loja + " | " + tipoFinal;
    }
    registro = [acao, detalhe];
    return { ["escala/" + mes]: { itens: ordenarEscala(novo) } };
  });
  if (registro) await registrarLog(ctx, sessao.nome, registro[0], registro[1]);
  return { success: true, versao: r.versao || "" };
}

export async function copiarSemanaEscalaDrive(ctx, token, inicio) {
  const sessao = await exigirSessao(ctx, token);
  inicio = txt(inicio);
  if (!FORMATO_DATA.test(inicio)) throw falha("Data inválida.");
  const fim = deslocarData(inicio, 6), origemInicio = deslocarData(inicio, -7), origemFim = deslocarData(inicio, -1);
  const meses = [...new Set([origemInicio, origemFim, inicio, fim].map((x) => x.slice(0, 7)))];
  const caminhosEscala = meses.map((m) => "escala/" + m), caminhosPonto = meses.map((m) => "ponto/" + m);
  const r = await ctx.banco.atualizarVarios(["funcionarios/todos", ...caminhosEscala, ...caminhosPonto], (d) => {
    const encerradas = encerradasDe(caminhosPonto.map((c) => d[c]));
    const inativos = {};
    itensDe({ dados: d["funcionarios/todos"] }).forEach((f) => { if (String(f.status || "Ativo") === "Inativo") inativos[f.id] = true; });
    const todas = caminhosEscala.flatMap((c) => itensDe({ dados: d[c] }));
    const novas = [], mantidas = [];
    for (const x of todas) {
      if (inativos[x.empId]) { mantidas.push(x); continue; }
      if (x.data >= origemInicio && x.data <= origemFim) {
        const destino = deslocarData(x.data, 7);
        if (!encerradas[destino + "|" + x.empId]) novas.push({ data: destino, empId: x.empId, loja: x.loja, tipo: x.tipo || "" });
      }
      if (x.data >= inicio && x.data <= fim && !encerradas[x.data + "|" + x.empId]) continue;   // some, será refeita pela cópia
      mantidas.push(x);
    }
    const final = [...mantidas, ...novas];
    const saida = {};
    meses.forEach((m) => { saida["escala/" + m] = { itens: ordenarEscala(final.filter((x) => x.data.slice(0, 7) === m)) }; });
    return saida;
  });
  await registrarLog(ctx, sessao.nome, "Copiou a escala da semana anterior", "para a semana de " + inicio);
  return sucesso(r.versao, { escala: await janelaEscala(ctx) });
}

// ---------- lançamento manual de diária ----------
export async function lancarDiariaDrive(ctx, token, lancamento) {
  const sessao = await exigirSessao(ctx, token);
  lancamento = lancamento || {};
  const data = txt(lancamento.data);
  if (!FORMATO_DATA.test(data) || data > hojeTexto(ctx.env)) throw falha("O lançamento é só para hoje ou dias que já passaram.");
  if (!txt(lancamento.loja)) throw falha("Selecione a loja.");
  if (!FORMATO_HORA.test(lancamento.entrada || "") || !FORMATO_HORA.test(lancamento.saida || "")) throw falha("Informe entrada e saída.");
  if (lancamento.saida <= lancamento.entrada) throw falha("A saída precisa ser depois da entrada.");
  const mes = data.slice(0, 7);
  let func = null;
  const r = await ctx.banco.atualizarVarios(["funcionarios/todos", "ponto/" + mes], (d) => {
    func = itensDe({ dados: d["funcionarios/todos"] }).find((f) => f.id === txt(lancamento.empId));
    if (!func) throw falha("Colaborador não encontrado.");
    const itens = itensDe({ dados: d["ponto/" + mes] });
    if (itens.some((p) => p.empId === func.id && p.data === data)) throw falha("Este dia já tem ponto registrado.");
    const tipo = lancamento.tipo === "Fixa" || lancamento.tipo === "Taxa" ? lancamento.tipo : func.vinculo === "Fixo" ? "Fixa" : "Taxa";
    return { ["ponto/" + mes]: { itens: [...itens, { id: "PONTO" + Date.now(), empId: func.id, nome: func.nome, loja: txt(lancamento.loja), data, entrada: lancamento.entrada, saida: lancamento.saida, status: PREFIXO_LANCADO + sessao.nome, tipo }] } };
  });
  await registrarLog(ctx, sessao.nome, "Lançou a diária à mão", func.nome + " | " + data + " | " + lancamento.entrada + "-" + lancamento.saida + " | " + txt(lancamento.loja));
  return sucesso(r.versao, { pontos: await janelaPontos(ctx) });
}

export async function desfazerLancamentoDrive(ctx, token, empId, data) {
  const sessao = await exigirSessao(ctx, token);
  data = txt(data); empId = txt(empId);
  if (!FORMATO_DATA.test(data)) throw falha("Data inválida.");
  const mes = data.slice(0, 7);
  let nome = "";
  const r = await ctx.banco.atualizarVarios(["ponto/" + mes], (d) => {
    const itens = itensDe({ dados: d["ponto/" + mes] });
    const alvo = itens.find((p) => p.empId === empId && p.data === data);
    if (!alvo || String(alvo.status || "").indexOf(PREFIXO_LANCADO) !== 0) throw falha("Só é possível desfazer lançamentos manuais.");
    nome = alvo.nome;
    return { ["ponto/" + mes]: { itens: itens.filter((p) => p !== alvo) } };
  });
  await registrarLog(ctx, sessao.nome, "Desfez o lançamento da diária", (nome || "colaborador") + " | " + data);
  return sucesso(r.versao, { pontos: await janelaPontos(ctx) });
}

// ---------- ponto do taxeiro ----------
export async function iniciarExpediente(ctx, token) {
  await fecharPontosVencidos(ctx);
  let situacao = await situacaoPorToken(ctx, token);
  if (situacao.estado === "escalado") {
    const hora = horaAgora(ctx.env), mes = situacao.hoje.slice(0, 7);
    let registrou = false;
    await ctx.banco.atualizarVarios(["ponto/" + mes], (d) => {
      const itens = itensDe({ dados: d["ponto/" + mes] });
      registrou = false;
      if (itens.some((p) => p.empId === situacao.empId && p.data === situacao.hoje)) return {};   // clique duplo: já tem ponto hoje
      registrou = true;
      return { ["ponto/" + mes]: { itens: [...itens, { id: "PONTO" + Date.now(), empId: situacao.empId, nome: situacao.nome, loja: situacao.loja, data: situacao.hoje, entrada: hora, saida: "", status: "Trabalhando", tipo: situacao.tipo || "Taxa" }] } };
    });
    if (registrou) await registrarLog(ctx, situacao.nome, "Bateu a entrada", (situacao.loja || "") + " às " + hora + " | " + (situacao.tipo || "Taxa"));
    situacao = await situacaoPorToken(ctx, token);
  }
  return respostaPonto(situacao);
}

export async function encerrarExpediente(ctx, token) {
  await fecharPontosVencidos(ctx);
  let situacao = await situacaoPorToken(ctx, token);
  if (situacao.estado === "trabalhando") {
    const hora = horaAgora(ctx.env), mes = situacao.hoje.slice(0, 7);
    let fechou = false;
    await ctx.banco.atualizarVarios(["ponto/" + mes], (d) => {
      const itens = itensDe({ dados: d["ponto/" + mes] });
      const alvo = itens.find((p) => p.id === situacao.registro);
      fechou = false;
      if (!alvo || alvo.saida) return {};
      fechou = true;
      return { ["ponto/" + mes]: { itens: itens.map((p) => (p === alvo ? { ...p, saida: hora, status: "Concluído" } : p)) } };
    });
    if (fechou) await registrarLog(ctx, situacao.nome, "Bateu a saída", (situacao.loja || "") + " às " + hora);
    situacao = await situacaoPorToken(ctx, token);
  }
  return respostaPonto(situacao);
}
