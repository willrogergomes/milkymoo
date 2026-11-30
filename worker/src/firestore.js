// Cliente mínimo do Firestore por REST, para rodar em Cloudflare Workers (sem bibliotecas).
// - Autenticação por conta de serviço (JWT RS256 via WebCrypto)
// - Valores JavaScript <-> valores do Firestore
// - Gravação atômica com checagem de versão (concorrência otimista) e contador de versão

const ESCOPO = "https://www.googleapis.com/auth/datastore";
let tokenGuardado = { valor: null, expira: 0 };

// Uma função de gravação lança Recusa para devolver ao site uma resposta pronta (erro de regra, sessão vencida...)
export class Recusa extends Error {
  constructor(resposta) { super((resposta && resposta.error) || "recusado"); this.resposta = resposta; }
}

// ---------- valores ----------
export function paraFirestore(v) {
  if (v === null || v === undefined) return { nullValue: null };
  if (typeof v === "boolean") return { booleanValue: v };
  if (typeof v === "number") return Number.isInteger(v) ? { integerValue: String(v) } : { doubleValue: v };
  if (typeof v === "string") return { stringValue: v };
  if (Array.isArray(v)) return { arrayValue: { values: v.map(paraFirestore) } };
  if (typeof v === "object") {
    const campos = {};
    for (const k of Object.keys(v)) if (v[k] !== undefined) campos[k] = paraFirestore(v[k]);
    return { mapValue: { fields: campos } };
  }
  throw new Error("Tipo não suportado: " + typeof v);
}

export function doFirestore(v) {
  if (v === undefined || "nullValue" in v) return null;
  if ("booleanValue" in v) return v.booleanValue;
  if ("integerValue" in v) return Number(v.integerValue);
  if ("doubleValue" in v) return v.doubleValue;
  if ("stringValue" in v) return v.stringValue;
  if ("timestampValue" in v) return v.timestampValue;
  if ("arrayValue" in v) return (v.arrayValue.values || []).map(doFirestore);
  if ("mapValue" in v) {
    const o = {};
    const campos = v.mapValue.fields || {};
    for (const k of Object.keys(campos)) o[k] = doFirestore(campos[k]);
    return o;
  }
  return null;
}

const camposDe = (obj) => paraFirestore(obj).mapValue.fields;

// ---------- autenticação ----------
function base64Url(bytes) {
  let s = "";
  const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  for (let i = 0; i < arr.length; i++) s += String.fromCharCode(arr[i]);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
const base64UrlTexto = (t) => base64Url(new TextEncoder().encode(t));

function pemParaDer(pem) {
  const corpo = pem.replace(/-----[^-]+-----/g, "").replace(/\s+/g, "");
  const bin = atob(corpo);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out.buffer;
}

export async function obterToken(env, relogio = () => Date.now()) {
  const agora = relogio();
  if (tokenGuardado.valor && tokenGuardado.expira - 60000 > agora) return tokenGuardado.valor;
  const conta = typeof env.FIREBASE_CONTA === "string" ? JSON.parse(env.FIREBASE_CONTA) : env.FIREBASE_CONTA;
  const iat = Math.floor(agora / 1000);
  const cab = base64UrlTexto(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const corpo = base64UrlTexto(JSON.stringify({
    iss: conta.client_email, scope: ESCOPO, aud: "https://oauth2.googleapis.com/token", iat, exp: iat + 3600
  }));
  const chave = await crypto.subtle.importKey("pkcs8", pemParaDer(conta.private_key),
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["sign"]);
  const assinatura = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", chave, new TextEncoder().encode(cab + "." + corpo));
  const jwt = cab + "." + corpo + "." + base64Url(assinatura);
  const resp = await (env.fetch || fetch)("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: "grant_type=" + encodeURIComponent("urn:ietf:params:oauth:grant-type:jwt-bearer") + "&assertion=" + jwt
  });
  if (!resp.ok) throw new Error("Falha ao autenticar no Firebase (" + resp.status + ")");
  const j = await resp.json();
  tokenGuardado = { valor: j.access_token, expira: agora + (j.expires_in || 3600) * 1000 };
  return tokenGuardado.valor;
}
export function esquecerToken() { tokenGuardado = { valor: null, expira: 0 }; }

// ---------- banco ----------
export class Banco {
  constructor(env) {
    this.env = env;
    this.http = env.fetch || fetch.bind(globalThis);
    const conta = typeof env.FIREBASE_CONTA === "string" ? JSON.parse(env.FIREBASE_CONTA) : env.FIREBASE_CONTA;
    this.projeto = conta.project_id;
    this.raiz = `projects/${this.projeto}/databases/(default)/documents`;
    this.url = `https://firestore.googleapis.com/v1/${this.raiz}`;
  }

  async chamar(metodo, url, corpo) {
    const token = await obterToken(this.env);
    const resp = await this.http(url, {
      method: metodo,
      headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
      body: corpo ? JSON.stringify(corpo) : undefined
    });
    if (resp.status === 401) esquecerToken();
    return resp;
  }

  nome(caminho) { return `${this.raiz}/${caminho}`; }

  // Lê um documento: { dados, versao } ou null se não existir
  async ler(caminho) {
    const resp = await this.chamar("GET", `${this.url}/${caminho}`);
    if (resp.status === 404) return null;
    if (!resp.ok) throw new Error("Firestore ler " + caminho + ": " + resp.status);
    const d = await resp.json();
    return { dados: doFirestore({ mapValue: { fields: d.fields || {} } }), versao: d.updateTime };
  }

  // Lê vários documentos de uma vez. Devolve { caminho: {dados, versao} | null }
  async lerVarios(caminhos) {
    if (!caminhos.length) return {};
    const resp = await this.chamar("POST", `${this.url}:batchGet`, { documents: caminhos.map((c) => this.nome(c)) });
    if (!resp.ok) throw new Error("Firestore lerVarios: " + resp.status);
    const lista = await resp.json();
    const out = {};
    caminhos.forEach((c) => { out[c] = null; });
    for (const item of lista) {
      if (item.found) {
        const caminho = item.found.name.slice(this.raiz.length + 1);
        out[caminho] = { dados: doFirestore({ mapValue: { fields: item.found.fields || {} } }), versao: item.found.updateTime };
      }
    }
    return out;
  }

  // Grava vários documentos numa operação atômica.
  // escritas: [{ caminho, dados, versaoEsperada? (string de updateTime | "nao-existe"), apagar? }]
  // contador: caminho de um documento cujo campo "n" sobe 1 a cada gravação (a versão geral do banco)
  async gravar(escritas, contador) {
    const writes = escritas.map((e) => {
      if (e.apagar) {
        const d = { delete: this.nome(e.caminho) };
        if (e.versaoEsperada && e.versaoEsperada !== "nao-existe") d.currentDocument = { updateTime: e.versaoEsperada };
        return d;
      }
      const w = { update: { name: this.nome(e.caminho), fields: camposDe(e.dados) } };
      if (e.versaoEsperada === "nao-existe") w.currentDocument = { exists: false };
      else if (e.versaoEsperada) w.currentDocument = { updateTime: e.versaoEsperada };
      return w;
    });
    if (contador) {
      writes.push({
        transform: { document: this.nome(contador), fieldTransforms: [{ fieldPath: "n", increment: { integerValue: "1" } }] }
      });
    }
    const resp = await this.chamar("POST", `${this.url}:commit`, { writes });
    if (resp.ok) {
      let versao = null;
      if (contador) {
        try {
          const j = await resp.json();
          const r = (j.writeResults || [])[writes.length - 1];
          const t = r && r.transformResults && r.transformResults[0];
          if (t && t.integerValue !== undefined) versao = String(t.integerValue);
        } catch (e) { /* versão fica nula */ }
      }
      return { ok: true, versao };
    }
    const texto = await resp.text();
    // 409 (ABORTED) ou 400 (FAILED_PRECONDITION): alguém gravou no meio
    if (resp.status === 409 || /FAILED_PRECONDITION|ABORTED/.test(texto)) return { ok: false, conflito: true };
    throw new Error("Firestore gravar: " + resp.status + " " + texto.slice(0, 200));
  }

  // Lê vários documentos, deixa a função decidir o que gravar em qualquer um deles e grava tudo de uma vez,
  // com checagem de versão em cada documento. Repete se alguém gravou no meio.
  // alterar({caminho: dados|null}) devolve { caminho: novosDados | null (apagar) } ou nada.
  // Devolve { versao } (nova versão geral dos dados; nula se nada foi gravado ou sem contador).
  async atualizarVarios(caminhos, alterar, { contador = "meta/versao", tentativas = 6 } = {}) {
    for (let i = 0; i < tentativas; i++) {
      const lidos = await this.lerVarios(caminhos);
      const atuais = {};
      caminhos.forEach((c) => { atuais[c] = lidos[c] ? lidos[c].dados : null; });
      const saida = await alterar(atuais);
      const alvos = saida ? Object.keys(saida) : [];
      if (!alvos.length) return { versao: null };
      const escritas = alvos.map((c) => (saida[c] === null
        ? { caminho: c, apagar: true, versaoEsperada: lidos[c] ? lidos[c].versao : undefined }
        : { caminho: c, dados: saida[c], versaoEsperada: lidos[c] ? lidos[c].versao : "nao-existe" }));
      const r = await this.gravar(escritas, contador);
      if (r.ok) return { versao: r.versao };
      await new Promise((res) => setTimeout(res, 40 + Math.random() * 120));
    }
    throw new Error("Muitas gravações ao mesmo tempo. Tente de novo.");
  }

  // Nomes dos documentos de uma coleção (sem os dados)
  async listar(colecao) {
    const saida = [];
    let pagina = "";
    do {
      const resp = await this.chamar("GET", `${this.url}/${colecao}?pageSize=300&mask.fieldPaths=n${pagina ? "&pageToken=" + encodeURIComponent(pagina) : ""}`);
      if (resp.status === 404) return saida;
      if (!resp.ok) throw new Error("Firestore listar " + colecao + ": " + resp.status);
      const j = await resp.json();
      (j.documents || []).forEach((d) => saida.push(d.name.slice(this.raiz.length + 1)));
      pagina = j.nextPageToken || "";
    } while (pagina);
    return saida;
  }

  // Lê, deixa a função alterar e grava com checagem de versão; repete se houver conflito.
  // alterar(dadosAtuais | null) devolve os dados novos (ou undefined para não gravar nada).
  async atualizar(caminho, alterar, { contador = "meta/versao", tentativas = 6 } = {}) {
    for (let i = 0; i < tentativas; i++) {
      const atual = await this.ler(caminho);
      const novo = await alterar(atual ? atual.dados : null);
      if (novo === undefined) return atual ? atual.dados : null;
      const r = await this.gravar([{ caminho, dados: novo, versaoEsperada: atual ? atual.versao : "nao-existe" }], contador);
      if (r.ok) return novo;
      await new Promise((res) => setTimeout(res, 40 + Math.random() * 120));
    }
    throw new Error("Muitas gravações ao mesmo tempo. Tente de novo.");
  }
}
