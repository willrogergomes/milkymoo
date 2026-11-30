// Rota usada só durante a migração. Protegida por IMPORT_TOKEN (segredo do Worker).
export function iguais(a, b) {
  a = String(a || ""); b = String(b || "");
  if (a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}

const CAMINHO_VALIDO = /^(funcionarios|lojas|gerentes|produtos|campanhas|escala|ponto|contas|pedidos|pedidos_historico|config|auditoria|meta)\/[A-Za-z0-9_-]+$/;

export async function rotaImportar(banco, env, corpo, token) {
  if (!env.IMPORT_TOKEN || !iguais(token, env.IMPORT_TOKEN)) return { __erro: "Token de importação inválido." };
  const acao = corpo.acao;
  if (acao === "verificar") {
    const ja = await banco.ler("meta/importacao");
    return { r: { jaImportado: !!ja, quando: ja ? ja.dados.quando : null } };
  }
  if (acao === "iniciar") {
    const ja = await banco.ler("meta/importacao");
    if (ja && !corpo.forcar) return { __erro: "Este banco já recebeu uma importação em " + ja.dados.quando + ". Marque \"substituir\" para repetir (isso troca os dados atuais)." };
    return { r: { ok: true } };
  }
  if (acao === "lote") {
    const docs = corpo.docs || {};
    const caminhos = Object.keys(docs);
    if (caminhos.length > 100) return { __erro: "Lote grande demais." };
    for (const c of caminhos) if (!CAMINHO_VALIDO.test(c) || c === "meta/importacao") return { __erro: "Caminho não permitido: " + c };
    const r = await banco.gravar(caminhos.map((c) => ({ caminho: c, dados: docs[c] })));
    if (!r.ok) return { __erro: "Falha ao gravar o lote." };
    return { r: { gravados: caminhos.length } };
  }
  if (acao === "concluir") {
    await banco.gravar([{ caminho: "meta/importacao", dados: { quando: new Date().toISOString(), documentos: Number(corpo.documentos) || 0, todosConferem: !!corpo.todosConferem } }]);
    return { r: { ok: true } };
  }
  return { __erro: "Ação desconhecida." };
}
