// Milky Moo - Worker (arquivo único gerado por construir.py). Não edite à mão.
// Cliente mínimo do Firestore por REST, para rodar em Cloudflare Workers (sem bibliotecas).
// - Autenticação por conta de serviço (JWT RS256 via WebCrypto)
// - Valores JavaScript <-> valores do Firestore
// - Gravação atômica com checagem de versão (concorrência otimista) e contador de versão

const ESCOPO = "https://www.googleapis.com/auth/datastore";
let tokenGuardado = { valor: null, expira: 0 };

// Uma função de gravação lança Recusa para devolver ao site uma resposta pronta (erro de regra, sessão vencida...)
class Recusa extends Error {
  constructor(resposta) { super((resposta && resposta.error) || "recusado"); this.resposta = resposta; }
}

// ---------- valores ----------
function paraFirestore(v) {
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

function doFirestore(v) {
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

async function obterToken(env, relogio = () => Date.now()) {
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
function esquecerToken() { tokenGuardado = { valor: null, expira: 0 }; }

// ---------- banco ----------
class Banco {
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

// Hash, assinatura e comparação segura. Mesmos formatos do Apps Script, para os hashes já gravados continuarem valendo.
const codificador = new TextEncoder();
const paraHex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");

async function sha256Hex(texto) {
  return paraHex(await crypto.subtle.digest("SHA-256", codificador.encode(String(texto))));
}
async function hmacBruto(texto, segredo) {
  const chave = await crypto.subtle.importKey("raw", codificador.encode(String(segredo)), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return crypto.subtle.sign("HMAC", chave, codificador.encode(String(texto)));
}
async function hmacHex(texto, segredo) { return paraHex(await hmacBruto(texto, segredo)); }

// Igual ao Utilities.base64EncodeWebSafe do Apps Script (mantém o "=" do final)
async function assinar(env, texto) {
  const bytes = new Uint8Array(await hmacBruto(texto, env.SEGREDO_SESSAO));
  let s = "";
  for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_");
}

function compararSeguro(a, b) {
  a = String(a); b = String(b);
  if (a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}

const chaveCurta = async (texto) => (await sha256Hex(texto)).slice(0, 20);
const aparelhoValido = (a) => (/^[\w-]{8,64}$/.test(String(a || "")) ? String(a) : "sem");

// --- CPF ---
function normalizarCpf(valor) {
  let d = String(valor || "").replace(/\D/g, "");
  if (!d) return "";
  while (d.length < 11) d = "0" + d;
  return d;
}
const hashCpf = (env, cpf) => sha256Hex(env.SEGREDO_HASH + "|cpf|" + normalizarCpf(cpf));

// --- PIN ---
const ePinHashV2 = (v) => /^v2:[0-9a-f]{32}:[0-9a-f]{64}$/.test(String(v || "").trim());
const ePinHash = (v) => ePinHashV2(v) || /^[0-9a-f]{32}:[0-9a-f]{64}$/.test(String(v || "").trim());

async function criarHashPin(env, pin) {
  const salt = crypto.randomUUID().replace(/-/g, "");
  return "v2:" + salt + ":" + (await hmacHex(salt + "|pin|" + String(pin), env.SEGREDO_HASH));
}
async function conferirPin(env, guardado, pin) {
  guardado = String(guardado || "").trim();
  const p = String(pin || "").trim();
  if (!guardado || !p) return false;
  if (ePinHashV2(guardado)) {
    const partes = guardado.split(":");
    return compararSeguro(await hmacHex(partes[1] + "|pin|" + p, env.SEGREDO_HASH), partes[2]);
  }
  if (ePinHash(guardado)) {
    const i = guardado.indexOf(":");
    return compararSeguro(await sha256Hex(guardado.slice(0, i) + "|" + p), guardado.slice(i + 1));
  }
  return compararSeguro(guardado, p);
}

const FUSO_PADRAO = "America/Sao_Paulo";
function hojeTexto(env, agora = Date.now()) {
  return new Intl.DateTimeFormat("en-CA", { timeZone: (env && env.FUSO) || FUSO_PADRAO, year: "numeric", month: "2-digit", day: "2-digit" }).format(agora);
}
// "2026-11" deslocado em n meses
function deslocarMes(mes, n) {
  const [a, m] = mes.split("-").map(Number);
  const t = a * 12 + (m - 1) + n;
  return `${Math.floor(t / 12)}-${String((t % 12) + 1).padStart(2, "0")}`;
}
function listaMeses(hoje, de, ate) {
  const base = hoje.slice(0, 7), saida = [];
  for (let n = de; n <= ate; n++) saida.push(deslocarMes(base, n));
  return saida;
}

// Lista "itens" de um documento lido do Firestore (ou vazia)
const itensDe = (doc) => (doc && doc.dados && doc.dados.itens) || [];

// Contadores de tentativas (substituem o CacheService). Cada contador é um documento com prazo de validade.
// Não mexem na versão geral dos dados: gravar aqui não invalida o cache dos painéis.

const chaveDoc = async (chave) => "limites/" + (await sha256Hex(chave)).slice(0, 32);

async function contarLimite(banco, chave, agora = Date.now()) {
  const d = await banco.ler(await chaveDoc(chave));
  return d && d.dados.ate > agora ? d.dados.n : 0;
}
async function somarLimite(banco, chave, segundos, agora = Date.now()) {
  const caminho = await chaveDoc(chave);
  let n = 0;
  await banco.atualizar(caminho, (atual) => {
    n = atual && atual.ate > agora ? atual.n + 1 : 1;
    return { n, ate: atual && atual.ate > agora ? atual.ate : agora + segundos * 1000 };
  }, { contador: null });
  return n;
}
async function zerarLimite(banco, chave) {
  await banco.gravar([{ caminho: await chaveDoc(chave), apagar: true }]);
}

// Sessão dos gerentes (token assinado, 14 dias com renovação) e registro de auditoria.



const NIVEL_GERAL = "Geral";
const NIVEL_ADMIN = "Admin";
const ID_MASTER = "MASTER";
const DURACAO_SESSAO_MS = 14 * 24 * 60 * 60 * 1000;
const RENOVAR_SESSAO_MS = 7 * 24 * 60 * 60 * 1000;
const RESPOSTA_SESSAO_EXPIRADA = { success: false, sessaoExpirada: true };
const RESPOSTA_SO_GERAL = { success: false, error: "Só o admin geral pode alterar admins." };

// Gerentes ativos, com a regra do nível Geral (nunca fica sem geral)
function gerentesAtivos(itens) {
  const ativos = (itens || [])
    .filter((g) => g.id && g.pin && String(g.status || "Ativo").trim() === "Ativo")
    .map((g) => ({ id: g.id, nome: g.nome, usuario: String(g.usuario || g.nome).trim().toLowerCase(), pin: g.pin, nivel: g.nivel === NIVEL_GERAL ? NIVEL_GERAL : NIVEL_ADMIN }));
  if (ativos.length > 0 && !ativos.some((g) => g.nivel === NIVEL_GERAL)) {
    const willian = ativos.find((g) => /^willia[nm]$/i.test(g.nome.split(/\s+/)[0]) || /^willia[nm]/i.test(g.usuario));
    (willian || ativos[0]).nivel = NIVEL_GERAL;
  }
  return ativos;
}

// Gerentes e versões de sessão ficam guardados por poucos segundos em cada servidor.
// A versão geral dos dados (meta/versao) é lida sempre, para o painel nunca receber "nada mudou" quando mudou.
let memoria = { ate: 0, valor: null };
function esquecerAutenticacao() { memoria = { ate: 0, valor: null }; }
async function lerAutenticacao(banco, agora = Date.now()) {
  const versaoPromessa = banco.ler("meta/versao");
  if (!memoria.valor || memoria.ate <= agora) {
    const r = await banco.lerVarios(["gerentes/todos", "sessoes/versoes"]);
    memoria = {
      ate: agora + 5000,
      valor: { gerentes: r["gerentes/todos"] ? r["gerentes/todos"].dados.itens || [] : [], versoes: r["sessoes/versoes"] ? r["sessoes/versoes"].dados : {} }
    };
  }
  const v = await versaoPromessa;
  return { ...memoria.valor, versaoDados: v ? String(v.dados.n) : "0" };
}

async function criarToken(env, auth, idGerente, agora = Date.now()) {
  const conteudo = idGerente + "." + (agora + DURACAO_SESSAO_MS) + "." + Number(auth.versoes[idGerente] || 0);
  return conteudo + "." + (await assinar(env, conteudo));
}

// Devolve { id, nivel, nome } se o token vale; senão null
async function validarSessao(env, banco, token, agora = Date.now()) {
  const partes = String(token || "").split(".");
  if (partes.length !== 4) return null;
  const conteudo = partes[0] + "." + partes[1] + "." + partes[2];
  if (!compararSeguro(await assinar(env, conteudo), partes[3])) return null;
  if (agora > Number(partes[1])) return null;
  const auth = await lerAutenticacao(banco, agora);
  if (String(Number(auth.versoes[partes[0]] || 0)) !== partes[2]) return null;
  const ativos = gerentesAtivos(auth.gerentes);
  if (partes[0] === ID_MASTER) return ativos.length === 0 ? { id: ID_MASTER, nivel: NIVEL_GERAL, nome: "Master", auth, expira: Number(partes[1]) } : null;
  const g = ativos.find((x) => x.id === partes[0]);
  return g ? { id: g.id, nivel: g.nivel, nome: g.nome, auth, expira: Number(partes[1]) } : null;
}

// Auditoria: um documento por dia; não altera a versão dos dados
async function registrarLog(ctx, quem, acao, detalhe) {
  const tarefa = (async () => {
    try {
      const agora = new Date();
      const dia = hojeTexto(ctx.env, agora.getTime());
      const hora = new Intl.DateTimeFormat("sv-SE", { timeZone: ctx.env.FUSO || "America/Sao_Paulo", hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false }).format(agora);
      await ctx.banco.atualizar("auditoria/" + dia, (d) => ({
        itens: [...((d && d.itens) || []), { quando: dia + " " + hora, quem: String(quem || "Sistema"), acao: String(acao || ""), detalhe: String(detalhe || "").slice(0, 300) }]
      }), { contador: null });
    } catch (e) { console.warn("Registro de auditoria falhou: " + e.message); }
  })();
  if (ctx.esperar) ctx.esperar(tarefa); else await tarefa;
}

// Confere a sessão; se não valer, interrompe com a resposta pronta. geral=true exige admin geral.
async function exigirSessao(ctx, token, { geral = false } = {}) {
  const s = await validarSessao(ctx.env, ctx.banco, token);
  if (!s) throw new Recusa(RESPOSTA_SESSAO_EXPIRADA);
  if (geral && s.nivel !== NIVEL_GERAL) throw new Recusa(RESPOSTA_SO_GERAL);
  return s;
}

// Pequenos auxiliares das gravações

const txt = (v) => (v === null || v === undefined ? "" : String(v).trim());
const sucesso = (versao, extra) => ({ success: true, versao: versao || "", ...extra });
const falha = (error) => new Recusa({ success: false, error });
const trocar = (lista, item) => (lista.some((x) => x.id === item.id) ? lista.map((x) => (x.id === item.id ? item : x)) : [...lista, item]);

// Fecha, uma vez por dia, os pontos que ficaram abertos em dias anteriores (23:59, "Fechado automático").


const STATUS_FECHADO_AUTOMATICO = "Fechado automático";
let fechadoAte = "";   // memória deste servidor: evita reler a cada chamada

async function fecharPontosVencidos(ctx) {
  const hoje = hojeTexto(ctx.env);
  if (fechadoAte === hoje) return;
  try {
    const meses = listaMeses(hoje, -2, 0).map((m) => "ponto/" + m);
    let fechados = 0, jaFeito = false;
    // A versão só muda se houver ponto a fechar; senão a marcação do dia não faz todos os aparelhos recarregarem
    const lidos = await ctx.banco.lerVarios(meses);
    const haVencido = meses.some((c) => itensDe(lidos[c]).some((p) => p.empId && !p.saida && p.data < hoje));
    await ctx.banco.atualizarVarios([...meses, "meta/manutencao"], (d) => {
      fechados = 0; jaFeito = !!(d["meta/manutencao"] && d["meta/manutencao"].fechadoAte === hoje);
      if (jaFeito) return {};
      const saida = { "meta/manutencao": { fechadoAte: hoje } };
      for (const c of meses) {
        const itens = itensDe({ dados: d[c] });
        if (!itens.some((p) => p.empId && !p.saida && p.data < hoje)) continue;
        saida[c] = { itens: itens.map((p) => (p.empId && !p.saida && p.data < hoje ? (fechados++, { ...p, saida: "23:59", status: STATUS_FECHADO_AUTOMATICO }) : p)) };
      }
      return saida;
    }, { contador: haVencido ? "meta/versao" : null });
    fechadoAte = hoje;
    if (fechados > 0) await registrarLog(ctx, "Sistema", "Fechou " + fechados + " ponto(s) em aberto às 23:59", "");
  } catch (e) {
    console.warn("Fechamento de pontos falhou: " + e.message);
  }
}

// Leitura dos dados do painel a partir dos documentos agrupados do Firestore.




const RESPOSTA_LINK_INVALIDO = { success: false, error: "Link desatualizado. Peça o link novo ao gerente." };

// Pedidos guardados de forma compacta ({i,q,c}) viram a lista completa com nome e unidade do produto
function expandirPedidos(pedidos, produtos) {
  const porId = {};
  produtos.forEach((p) => { porId[p.id] = p; });
  return pedidos.map((p) => {
    let completo = false;
    const itens = [];
    (p.itens || []).forEach((i) => {
      if (i && i.q !== undefined) {
        completo = true;
        const prod = porId[String(i.i)];
        if (prod) itens.push({ id: prod.id, nome: prod.nome, unidade: prod.unidade, qtd: Number(i.q) || 0, tipo: prod.tipo, campanha: String(i.c || "") });
      } else if (i) itens.push(i);
    });
    return { id: p.id, dataHora: p.dataHora, loja: p.loja, itens, status: p.status || "Novo", completo };
  }).sort((a, b) => (a.dataHora < b.dataHora ? 1 : -1));
}

const porNome = (a, b) => String(a.nome).localeCompare(String(b.nome), "pt-BR");
const formatarFuncionarios = (itens) => itens.map((f) => ({ ...f, cpfTem: !!f.cpfHash, fixo: f.vinculo === "Fixo" })).sort(porNome);
const ordenarPorNome = (itens) => [...itens].sort(porNome);
const ordenarCampanhas = (itens) => [...itens].sort((a, b) => (a.inicio < b.inicio ? -1 : a.inicio > b.inicio ? 1 : 0));

const chaveComprasAtual = (ctx, config) => String((config && config.chaveCompras) || ctx.env.CHAVE_COMPRAS || "");
function chaveComprasValida(ctx, config, chave) {
  chave = String(chave || "");
  const certa = chaveComprasAtual(ctx, config);
  return /^[0-9a-f]{32}$/.test(chave) && !!certa && compararSeguro(chave, certa);
}

async function lerDadosPainel(ctx) {
  const hoje = hojeTexto(ctx.env);
  const anoAtual = Number(hoje.slice(0, 4));
  const caminhos = [
    "funcionarios/todos", "lojas/todas", "produtos/todos", "campanhas/todas", "config/painel", "pedidos/recentes", "sugestoes/abertas", "meta/versao",
    ...listaMeses(hoje, -3, 3).map((m) => "escala/" + m),
    ...listaMeses(hoje, -3, 0).map((m) => "ponto/" + m),
    ...[anoAtual - 1, anoAtual, anoAtual + 1].map((a) => "contas/" + a), "contas/sem-data"
  ];
  const d = await ctx.banco.lerVarios(caminhos);
  const prefixo = (p) => caminhos.filter((c) => c.startsWith(p + "/")).flatMap((c) => itensDe(d[c]));
  const produtos = itensDe(d["produtos/todos"]);
  const cfg = (d["config/painel"] && d["config/painel"].dados) || {};
  return {
    success: true,
    funcionarios: formatarFuncionarios(itensDe(d["funcionarios/todos"])),
    lojas: ordenarPorNome(itensDe(d["lojas/todas"])),
    pontos: prefixo("ponto"),
    produtos: ordenarPorNome(produtos),
    campanhas: ordenarCampanhas(itensDe(d["campanhas/todas"])),
    contas: prefixo("contas"),
    escala: prefixo("escala"),
    pedidos: expandirPedidos(itensDe(d["pedidos/recentes"]), produtos),
    // Itens que as lojas avisaram que faltam no cadastro (mais novos primeiro)
    sugestoes: [...itensDe(d["sugestoes/abertas"])].sort((a, b) => (a.dataHora < b.dataHora ? 1 : -1)),
    webUrl: cfg.webUrl || "", logoUrl: cfg.logoUrl || "", fundoUrl: cfg.fundoUrl || "",
    chaveCompras: chaveComprasAtual(ctx, cfg),
    versao: d["meta/versao"] ? String(d["meta/versao"].dados.n) : "0"
  };
}

async function getDadosCompletos(ctx, token, versaoCliente) {
  // Antes de ler a versão: o fechamento diário pode mudar os dados
  if (token) await fecharPontosVencidos(ctx);
  const sessao = await validarSessao(ctx.env, ctx.banco, token);
  if (!sessao) return RESPOSTA_SESSAO_EXPIRADA;
  const renovar = sessao.expira - Date.now() < RENOVAR_SESSAO_MS;
  // Nada mudou desde a última carga deste aparelho: resposta mínima
  if (versaoCliente && String(versaoCliente) === sessao.auth.versaoDados) {
    const leve = { success: true, semMudanca: true, versao: String(versaoCliente) };
    if (renovar) leve.novoToken = await criarToken(ctx.env, sessao.auth, sessao.id);
    return leve;
  }
  const dados = await lerDadosPainel(ctx);
  dados.nivel = sessao.nivel;
  if (sessao.nivel === NIVEL_GERAL) dados.gerentes = listaGerentes(sessao.auth.gerentes);
  if (renovar) dados.novoToken = await criarToken(ctx.env, sessao.auth, sessao.id);
  return dados;
}

// Lista de admins para a tela de ajustes (nunca leva o PIN)
function listaGerentes(itens) {
  return [...itens].map((g) => ({ id: g.id, nome: g.nome, usuario: g.usuario || g.nome, status: g.status || "Ativo", nivel: g.nivel === NIVEL_GERAL ? NIVEL_GERAL : "Admin" }))
    .sort((a, b) => String(a.nome).localeCompare(String(b.nome), "pt-BR"));
}

async function getDadosPublicosCompras(ctx, chave, versaoCliente) {
  const d = await ctx.banco.lerVarios(["config/painel", "meta/versao", "lojas/todas", "produtos/todos", "campanhas/todas"]);
  const cfg = (d["config/painel"] && d["config/painel"].dados) || {};
  if (!chaveComprasValida(ctx, cfg, chave)) return RESPOSTA_LINK_INVALIDO;
  const versao = d["meta/versao"] ? String(d["meta/versao"].dados.n) : "0";
  if (versaoCliente && String(versaoCliente) === versao) return { success: true, semMudanca: true, versao };
  return {
    success: true, versao,
    lojas: itensDe(d["lojas/todas"]).map((l) => ({ id: l.id, nome: l.nome })),
    // A loja não precisa ver mínimo nem onde se compra
    produtos: itensDe(d["produtos/todos"]).map((p) => ({ id: p.id, nome: p.nome, categoria: p.categoria, unidade: p.unidade, tipo: p.tipo, campanhas: p.campanhas })),
    campanhas: itensDe(d["campanhas/todas"]),
    logoUrl: cfg.logoUrl || "", fundoUrl: cfg.fundoUrl || ""
  };
}

async function getContagemLoja(ctx, loja, chave) {
  const d = await ctx.banco.lerVarios(["config/painel", "pedidos/recentes", "produtos/todos"]);
  const cfg = (d["config/painel"] && d["config/painel"].dados) || {};
  if (!chaveComprasValida(ctx, cfg, chave)) return RESPOSTA_LINK_INVALIDO;
  loja = String(loja || "").trim();
  if (!loja) return { success: false, error: "Selecione a loja." };
  const produtos = itensDe(d["produtos/todos"]);
  const ultimo = expandirPedidos(itensDe(d["pedidos/recentes"]), produtos).find((p) => p.loja === loja);
  const itens = {};
  if (ultimo) {
    ultimo.itens.forEach((i) => {
      let id = i.id;
      if (!id) {
        const nome = String(i.nome || "").trim().toLowerCase();
        const achado = produtos.find((p) => String(p.nome).trim().toLowerCase() === nome);
        id = achado ? achado.id : "";
      }
      if (id && Number(i.qtd) >= 1) itens[id] = Number(i.qtd);
    });
  }
  return { success: true, loja, dataHora: ultimo ? ultimo.dataHora : "", itens };
}

// Janelas usadas pelas gravações que devolvem a lista inteira ao site
async function janelaEscala(ctx) {
  const hoje = hojeTexto(ctx.env);
  const caminhos = listaMeses(hoje, -3, 3).map((m) => "escala/" + m);
  const d = await ctx.banco.lerVarios(caminhos);
  return caminhos.flatMap((c) => itensDe(d[c]));
}
async function janelaPontos(ctx) {
  const hoje = hojeTexto(ctx.env);
  const caminhos = listaMeses(hoje, -3, 0).map((m) => "ponto/" + m);
  const d = await ctx.banco.lerVarios(caminhos);
  return caminhos.flatMap((c) => itensDe(d[c]));
}

// Cadastros: funcionários, lojas, admins, ajustes do painel, campanhas e produtos.





// ---------- funcionários ----------
async function salvarFuncionarioDrive(ctx, token, data) {
  const sessao = await exigirSessao(ctx, token);
  data = data || {};
  const digitos = normalizarCpf(data.cpf);
  const cpfNovo = digitos.length === 11 ? await hashCpf(ctx.env, digitos) : "";
  const status = txt(data.status) === "Inativo" ? "Inativo" : "Ativo";
  const vinculo = txt(data.vinculo) === "Fixo" ? "Fixo" : "Taxa";
  let existia = false, lista = [];
  const r = await ctx.banco.atualizarVarios(["funcionarios/todos"], (d) => {
    const itens = itensDe({ dados: d["funcionarios/todos"] });
    const atual = itens.find((f) => f.id === txt(data.id));
    existia = !!atual;
    const cpfHash = cpfNovo || (atual ? atual.cpfHash : "");
    if (!cpfHash) throw falha("Digite os 11 números do CPF: é com ele que o colaborador entra para bater ponto.");
    lista = trocar(itens, { id: txt(data.id), nome: txt(data.nome), cpfHash, telefone: txt(data.telefone), loja: txt(data.loja), diaria: parseFloat(data.diaria) || 0, pix: txt(data.pix), status, vinculo });
    return { "funcionarios/todos": { itens: lista } };
  });
  await registrarLog(ctx, sessao.nome, existia ? "Editou o cadastro do colaborador" : "Cadastrou o colaborador", txt(data.nome) + " | Status: " + status + " | Vínculo: " + vinculo);
  return sucesso(r.versao, { funcionarios: formatarFuncionarios(lista) });
}

async function excluirFuncionarioDrive(ctx, token, id) {
  const sessao = await exigirSessao(ctx, token);
  id = txt(id);
  const mesesEscala = await ctx.banco.listar("escala");
  const caminhos = ["funcionarios/todos", ...mesesEscala];
  let nome = "", lista = [];
  const r = await ctx.banco.atualizarVarios(caminhos, (d) => {
    const itens = itensDe({ dados: d["funcionarios/todos"] });
    const alvo = itens.find((f) => f.id === id);
    nome = alvo ? alvo.nome : "";
    lista = itens.filter((f) => f.id !== id);
    const saida = {};
    if (alvo) saida["funcionarios/todos"] = { itens: lista };
    for (const c of mesesEscala) {
      const e = itensDe({ dados: d[c] });
      if (e.some((x) => x.empId === id)) saida[c] = { itens: e.filter((x) => x.empId !== id) };
    }
    return saida;
  });
  if (nome) await registrarLog(ctx, sessao.nome, "Excluiu o colaborador", nome + " (o histórico de pontos ficou no ponto)");
  return sucesso(r.versao, { funcionarios: formatarFuncionarios(lista), escala: await janelaEscala(ctx) });
}

// ---------- lojas ----------
// CNPJ: 14 números com os dois dígitos verificadores certos (vazio é aceito)
function cnpjValido(d) {
  if (!/^\d{14}$/.test(d) || /^(\d)\1{13}$/.test(d)) return false;
  const dv = (n) => {
    let soma = 0, peso = n - 7;
    for (let i = 0; i < n; i++) { soma += Number(d[i]) * peso--; if (peso < 2) peso = 9; }
    const r = soma % 11;
    return r < 2 ? 0 : 11 - r;
  };
  return dv(12) === Number(d[12]) && dv(13) === Number(d[13]);
}

async function salvarLojaDrive(ctx, token, data) {
  const sessao = await exigirSessao(ctx, token);
  data = data || {};
  const cnpj = txt(data.cnpj).replace(/\D/g, "");
  if (cnpj && !cnpjValido(cnpj)) throw falha("CNPJ inválido. Confira os 14 números.");
  let existia = false, lista = [];
  const r = await ctx.banco.atualizarVarios(["lojas/todas"], (d) => {
    const itens = itensDe({ dados: d["lojas/todas"] });
    existia = itens.some((l) => l.id === txt(data.id));
    lista = trocar(itens, { id: txt(data.id), nome: txt(data.nome), cnpj, telefone: txt(data.telefone), endereco: txt(data.endereco) });
    return { "lojas/todas": { itens: lista } };
  });
  await registrarLog(ctx, sessao.nome, existia ? "Editou a loja" : "Cadastrou a loja", txt(data.nome));
  return sucesso(r.versao, { lojas: ordenarPorNome(lista) });
}

async function excluirLojaDrive(ctx, token, id) {
  const sessao = await exigirSessao(ctx, token);
  let nome = "", lista = [];
  const r = await ctx.banco.atualizarVarios(["lojas/todas"], (d) => {
    const itens = itensDe({ dados: d["lojas/todas"] });
    const alvo = itens.find((l) => l.id === txt(id));
    nome = alvo ? alvo.nome : "";
    lista = itens.filter((l) => l.id !== txt(id));
    return alvo ? { "lojas/todas": { itens: lista } } : {};
  });
  if (nome) await registrarLog(ctx, sessao.nome, "Excluiu a loja", nome);
  return sucesso(r.versao, { lojas: ordenarPorNome(lista) });
}

// ---------- admins (só o geral) ----------
const ultimoGeral = (itens, id) => {
  const gerais = gerentesAtivos(itens).filter((g) => g.nivel === NIVEL_GERAL);
  return gerais.length === 1 && gerais[0].id === txt(id);
};
const respostaGerentes = (sessao, itens, versao) => ({ success: true, gerentes: listaGerentes(itens), nivel: sessao.nivel, versao: versao || "" });

async function salvarGerenteDrive(ctx, token, data) {
  const sessao = await exigirSessao(ctx, token, { geral: true });
  data = data || {};
  const nivel = data.nivel === NIVEL_GERAL ? NIVEL_GERAL : NIVEL_ADMIN;
  const pinDigitado = txt(data.pin) === "****" ? "" : txt(data.pin);
  const pinRedefinido = !!pinDigitado;
  // PIN novo precisa ter pelo menos 6 caracteres (os antigos continuam valendo até serem trocados)
  if (pinRedefinido && !ePinHash(pinDigitado) && pinDigitado.length < 6) throw falha("O PIN precisa ter pelo menos 6 caracteres.");
  const pinHashNovo = pinRedefinido && !ePinHash(pinDigitado) ? await criarHashPin(ctx.env, pinDigitado) : pinDigitado;
  let existia = false, lista = [];
  const r = await ctx.banco.atualizarVarios(["gerentes/todos"], async (d) => {
    const itens = itensDe({ dados: d["gerentes/todos"] });
    if (ultimoGeral(itens, data.id) && (nivel !== NIVEL_GERAL || data.status !== "Ativo")) throw falha("É preciso ter pelo menos um admin geral ativo.");
    // Grava como Geral quem hoje é geral só pela regra automática: marcar outro geral não tira o atual
    const gerais = gerentesAtivos(itens).filter((g) => g.nivel === NIVEL_GERAL).map((g) => g.id);
    let base = itens.map((g) => (gerais.includes(g.id) ? { ...g, nivel: NIVEL_GERAL } : g));
    const atual = base.find((g) => g.id === txt(data.id));
    existia = !!atual;
    let pin = pinHashNovo || (atual ? atual.pin : "");
    if (pin && !ePinHash(pin)) pin = await criarHashPin(ctx.env, pin);   // PIN antigo em texto puro também é convertido
    if (!pin) throw falha("Defina um PIN para o novo admin.");
    lista = trocar(base, { id: txt(data.id), nome: txt(data.nome), usuario: txt(data.usuario), pin, status: txt(data.status) || "Ativo", nivel });
    return { "gerentes/todos": { itens: lista } };
  });
  esquecerAutenticacao();
  // O valor do PIN nunca vai para o log: só o fato de ter sido redefinido
  await registrarLog(ctx, sessao.nome, existia ? "Editou o admin" : "Criou o admin", txt(data.nome) + (pinRedefinido ? " | PIN redefinido" : "") + " | " + nivel + ", " + txt(data.status));
  return respostaGerentes(sessao, lista, r.versao);
}

async function excluirGerenteDrive(ctx, token, id) {
  const sessao = await exigirSessao(ctx, token, { geral: true });
  let nome = "", lista = [];
  const r = await ctx.banco.atualizarVarios(["gerentes/todos"], (d) => {
    const itens = itensDe({ dados: d["gerentes/todos"] });
    if (ultimoGeral(itens, id)) throw falha("É preciso ter pelo menos um admin geral ativo.");
    const alvo = itens.find((g) => g.id === txt(id));
    nome = alvo ? alvo.nome : "";
    lista = itens.filter((g) => g.id !== txt(id));
    return alvo ? { "gerentes/todos": { itens: lista } } : {};
  });
  esquecerAutenticacao();
  if (nome) await registrarLog(ctx, sessao.nome, "Excluiu o admin", nome);
  return respostaGerentes(sessao, lista, r.versao);
}

// ---------- ajustes, sessões e chave das lojas ----------
async function salvarConfiguracoesDrive(ctx, token, data) {
  const sessao = await exigirSessao(ctx, token);
  data = data || {};
  const cfg = { webUrl: txt(data.webUrl), logoUrl: txt(data.logoUrl), fundoUrl: txt(data.fundoUrl) };
  const r = await ctx.banco.atualizarVarios(["config/painel"], (d) => ({ "config/painel": { ...(d["config/painel"] || {}), ...cfg } }));
  await registrarLog(ctx, sessao.nome, "Alterou as configurações do painel", "");
  return sucesso(r.versao, cfg);
}

async function encerrarSessoesDrive(ctx, token) {
  const sessao = await exigirSessao(ctx, token);
  await ctx.banco.atualizarVarios(["sessoes/versoes"], (d) => {
    const v = { ...(d["sessoes/versoes"] || {}) };
    v[sessao.id] = Number(v[sessao.id] || 0) + 1;
    return { "sessoes/versoes": v };
  }, { contador: null });
  esquecerAutenticacao();
  await registrarLog(ctx, sessao.nome, "Encerrou as sessões em todos os aparelhos", "");
  return { success: true };
}

async function trocarChaveComprasDrive(ctx, token) {
  const sessao = await exigirSessao(ctx, token, { geral: true });
  const chave = crypto.randomUUID().replace(/-/g, "");
  await ctx.banco.atualizarVarios(["config/painel"], (d) => ({ "config/painel": { ...(d["config/painel"] || {}), chaveCompras: chave } }));
  await registrarLog(ctx, sessao.nome, "Trocou a chave do link das lojas", "o link antigo deixou de funcionar");
  return { success: true, chaveCompras: chave };
}

// ---------- campanhas ----------
async function salvarCampanhaDrive(ctx, token, data) {
  const sessao = await exigirSessao(ctx, token);
  data = data || {};
  const nome = txt(data.nome), datas = /^\d{4}-\d{2}-\d{2}$/;
  if (!nome) throw falha("Preencha o nome da campanha.");
  if (!datas.test(txt(data.inicio)) || !datas.test(txt(data.fim))) throw falha("Informe o início e o fim da campanha.");
  if (data.fim < data.inicio) throw falha("O fim precisa ser depois do início.");
  if (!/^[\w-]+$/.test(txt(data.id))) throw falha("Campanha inválida. Atualize a página.");
  let existia = false, lista = [];
  const r = await ctx.banco.atualizarVarios(["campanhas/todas"], (d) => {
    const itens = itensDe({ dados: d["campanhas/todas"] });
    existia = itens.some((c) => c.id === data.id);
    lista = trocar(itens, { id: data.id, nome, inicio: data.inicio, fim: data.fim });
    return { "campanhas/todas": { itens: lista } };
  });
  await registrarLog(ctx, sessao.nome, existia ? "Editou a campanha" : "Criou a campanha", nome + " | " + data.inicio + " a " + data.fim);
  return sucesso(r.versao, { campanhas: ordenarCampanhas(lista) });
}

async function excluirCampanhaDrive(ctx, token, id) {
  const sessao = await exigirSessao(ctx, token);
  id = txt(id);
  let nome = "", campanhas = [], produtos = [];
  const r = await ctx.banco.atualizarVarios(["campanhas/todas", "produtos/todos"], (d) => {
    const itens = itensDe({ dados: d["campanhas/todas"] });
    const alvo = itens.find((c) => c.id === id);
    nome = alvo ? alvo.nome : "";
    campanhas = itens.filter((c) => c.id !== id);
    produtos = itensDe({ dados: d["produtos/todos"] }).map((p) => ((p.campanhas || []).includes(id) ? { ...p, campanhas: p.campanhas.filter((x) => x !== id) } : p));
    return { "campanhas/todas": { itens: campanhas }, "produtos/todos": { itens: produtos } };
  });
  if (nome) await registrarLog(ctx, sessao.nome, "Excluiu a campanha", nome);
  return sucesso(r.versao, { campanhas: ordenarCampanhas(campanhas), produtos: ordenarPorNome(produtos) });
}

// ---------- produtos ----------
const numeroMinimo = (v) => {
  if (v === "" || v === null || v === undefined) return null;
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 && n <= 9999 && n === Math.floor(n) ? n : null;
};

async function salvarProdutoDrive(ctx, token, data) {
  const sessao = await exigirSessao(ctx, token);
  data = data || {};
  const minimo = numeroMinimo(data.minimo);
  const minimosLoja = {};
  if (data.minimosLoja && typeof data.minimosLoja === "object") {
    Object.keys(data.minimosLoja).forEach((id) => { const n = numeroMinimo(data.minimosLoja[id]); if (n !== null && /^[\w-]+$/.test(id)) minimosLoja[id] = n; });
  }
  const local = String(data.local || "").replace(/\s+/g, " ").trim().slice(0, 60);
  const tipo = txt(data.tipo) === "Sazonal" ? "Sazonal" : "Continuo";
  // Só produto sazonal tem campanhas
  const campanhas = tipo === "Sazonal" && Array.isArray(data.campanhas) ? data.campanhas.map(txt).filter((x) => /^[\w-]+$/.test(x)) : [];
  // Cadastro feito a partir do aviso de uma loja: o aviso sai da lista no mesmo passo
  const sugestaoId = txt(data.sugestaoId);
  const caminhos = sugestaoId ? ["produtos/todos", "sugestoes/abertas"] : ["produtos/todos"];
  let existia = false, lista = [], sugestoes = null;
  const r = await ctx.banco.atualizarVarios(caminhos, (d) => {
    const itens = itensDe({ dados: d["produtos/todos"] });
    existia = itens.some((p) => p.id === txt(data.id));
    lista = trocar(itens, { id: txt(data.id), nome: txt(data.nome), categoria: txt(data.categoria) || "Geral", unidade: txt(data.unidade) || "Unidades", tipo, campanhas, minimo, minimosLoja, local });
    const saida = { "produtos/todos": { itens: lista } };
    if (sugestaoId) {
      const avisos = itensDe({ dados: d["sugestoes/abertas"] });
      sugestoes = avisos.filter((x) => x.id !== sugestaoId);
      if (sugestoes.length !== avisos.length) saida["sugestoes/abertas"] = { itens: sugestoes };
    }
    return saida;
  });
  await registrarLog(ctx, sessao.nome, existia ? "Editou o produto" : "Cadastrou o produto", txt(data.nome) + " | " + tipo + (campanhas.length ? " | campanhas: " + campanhas.join(",") : "") + (minimo !== null ? " | mínimo: " + minimo : "") + (local ? " | local: " + local : ""));
  const resposta = { success: true, produtos: ordenarPorNome(lista), versao: r.versao || "" };
  if (sugestoes) resposta.sugestoes = [...sugestoes].sort((a, b) => (a.dataHora < b.dataHora ? 1 : -1));
  return resposta;
}

async function excluirProdutoDrive(ctx, token, id) {
  const sessao = await exigirSessao(ctx, token);
  let nome = "", lista = [];
  const r = await ctx.banco.atualizarVarios(["produtos/todos"], (d) => {
    const itens = itensDe({ dados: d["produtos/todos"] });
    const alvo = itens.find((p) => p.id === txt(id));
    nome = alvo ? alvo.nome : "";
    lista = itens.filter((p) => p.id !== txt(id));
    return alvo ? { "produtos/todos": { itens: lista } } : {};
  });
  if (nome) await registrarLog(ctx, sessao.nome, "Excluiu o produto", nome);
  return { success: true, produtos: ordenarPorNome(lista), versao: r.versao || "" };
}

// Login do gerente, login do taxeiro e situação do ponto.





const MAX_TENTATIVAS_LOGIN = 5;
const MAX_TENTATIVAS_LOGIN_USUARIO = 25;
const MAX_FALHAS_LOGIN_TAXEIRO = 150;
const MAX_FALHAS_TAXEIRO_APARELHO = 8;

async function loginGerente(ctx, usuario, pin, aparelho) {
  usuario = String(usuario || "").trim().toLowerCase();
  pin = String(pin || "").trim();
  const chaveAparelho = "tent_" + (await chaveCurta(usuario + "|" + aparelhoValido(aparelho)));
  const chaveUsuario = "tent_usu_" + (await chaveCurta(usuario));
  if ((await contarLimite(ctx.banco, chaveAparelho)) >= MAX_TENTATIVAS_LOGIN) return { success: false, error: "Muitas tentativas neste aparelho. Aguarde 10 minutos." };
  if ((await contarLimite(ctx.banco, chaveUsuario)) >= MAX_TENTATIVAS_LOGIN_USUARIO) return { success: false, error: "Muitas tentativas para este usuário. Aguarde 10 minutos." };

  esquecerAutenticacao();
  const auth = await lerAutenticacao(ctx.banco);
  const ativos = gerentesAtivos(auth.gerentes);
  let gerente = null;
  for (const g of ativos) if (g.usuario === usuario && (await conferirPin(ctx.env, g.pin, pin))) { gerente = g; break; }
  // admin/1234 só vale enquanto não existir nenhum gerente ativo (primeiro acesso)
  if (!gerente && ativos.length === 0 && usuario === "admin" && pin === "1234") gerente = { id: ID_MASTER, nome: "Master" };

  if (!gerente) {
    await somarLimite(ctx.banco, chaveAparelho, 600);
    await somarLimite(ctx.banco, chaveUsuario, 600);
    await registrarLog(ctx, "Desconhecido", "Tentativa de login com PIN errado", "usuário: " + usuario);
    return { success: false, error: "Usuário ou PIN Incorretos!" };
  }
  await zerarLimite(ctx.banco, chaveAparelho);
  await zerarLimite(ctx.banco, chaveUsuario);
  // PIN em texto puro ou no formato antigo vira hash reforçado na primeira entrada
  if (gerente.id !== ID_MASTER && gerente.pin && !ePinHashV2(gerente.pin)) {
    try {
      const novoPin = await criarHashPin(ctx.env, pin);
      await ctx.banco.atualizar("gerentes/todos", (d) => ({ itens: d.itens.map((g) => (g.id === gerente.id ? { ...g, pin: novoPin } : g)) }), { contador: null });
      esquecerAutenticacao();
      await registrarLog(ctx, "Sistema", "PIN convertido para hash reforçado no login", gerente.nome);
    } catch (e) { console.warn("PIN não convertido: " + e.message); }
  }
  await registrarLog(ctx, gerente.nome || "Master", "Entrou no painel", "");
  return { success: true, token: await criarToken(ctx.env, await lerAutenticacao(ctx.banco), gerente.id), nome: gerente.nome };
}

// --- taxeiro ---
const assinaturaTaxeiro = async (env, empId, dia) => (await assinar(env, "taxeiro:" + empId + ":" + dia)).slice(0, 22);
async function criarTokenTaxeiro(env, empId) {
  const dia = hojeTexto(env);
  return empId + "." + dia + "." + (await assinaturaTaxeiro(env, empId, dia));
}
async function empIdDoToken(env, token) {
  const p = String(token || "").split(".");
  if (p.length !== 3) return "";
  if (!compararSeguro(await assinaturaTaxeiro(env, p[0], p[1]), p[2])) return "";
  return p[1] === hojeTexto(env) ? p[0] : "";
}

async function situacaoDoFuncionario(ctx, func) {
  const hoje = hojeTexto(ctx.env);
  const base = { nome: func.nome, hoje, diaria: func.diaria, empId: func.id, registro: null };
  const meses = listaMeses(hoje, 0, 2);
  const d = await ctx.banco.lerVarios(["ponto/" + hoje.slice(0, 7), ...meses.map((m) => "escala/" + m)]);
  const deHoje = itensDe(d["ponto/" + hoje.slice(0, 7)]).filter((p) => p.empId === func.id && p.data === hoje).pop();
  if (deHoje && !deHoje.saida) return { ...base, estado: "trabalhando", loja: deHoje.loja, entrada: deHoje.entrada, registro: deHoje.id };
  if (deHoje) return { ...base, estado: "concluido", entrada: deHoje.entrada, saida: deHoje.saida };
  const escala = meses.flatMap((m) => itensDe(d["escala/" + m])).filter((x) => x.empId === func.id && x.data >= hoje).sort((a, b) => (a.data < b.data ? -1 : 1));
  if (escala.length > 0 && escala[0].data === hoje) {
    return { ...base, estado: "escalado", loja: escala[0].loja, tipo: escala[0].tipo || (func.vinculo === "Fixo" ? "Fixa" : "Taxa") };
  }
  return { ...base, estado: "nao_escalado", proximo: escala.length > 0 ? { data: escala[0].data, loja: escala[0].loja } : null };
}

// Não devolve ID interno ao navegador
const respostaPonto = (s) => { const { registro, empId, ...resto } = s; return resto; };

async function loginTaxeiro(ctx, cpf, aparelho) {
  await fecharPontosVencidos(ctx);
  const chaveAparelho = "falhas_tx_" + (await chaveCurta(aparelhoValido(aparelho)));
  const chaveGeral = "falhas_taxeiro";
  if ((await contarLimite(ctx.banco, chaveAparelho)) >= MAX_FALHAS_TAXEIRO_APARELHO) return { error: "Muitas tentativas neste aparelho. Aguarde alguns minutos." };
  if ((await contarLimite(ctx.banco, chaveGeral)) >= MAX_FALHAS_LOGIN_TAXEIRO) return { error: "Muitas tentativas. Aguarde alguns minutos." };

  const digitos = normalizarCpf(cpf);
  const hashDigitado = digitos.length === 11 ? await hashCpf(ctx.env, digitos) : "";
  const doc = await ctx.banco.ler("funcionarios/todos");
  const func = hashDigitado ? itensDe(doc).find((f) => f.cpfHash && compararSeguro(f.cpfHash, hashDigitado)) : null;
  if (!func) {
    await somarLimite(ctx.banco, chaveAparelho, 600);
    await somarLimite(ctx.banco, chaveGeral, 600);
    // O CPF digitado não vai para o log (LGPD)
    await registrarLog(ctx, "Desconhecido", "Tentou bater ponto com CPF não encontrado", "");
    return { error: "CPF não encontrado. Fale com o gerente." };
  }
  if (String(func.status || "Ativo").trim() === "Inativo") {
    await registrarLog(ctx, func.nome, "Tentou bater ponto com cadastro inativo", "");
    return { error: "Cadastro inativo. Fale com o gerente." };
  }
  await zerarLimite(ctx.banco, chaveAparelho);
  await registrarLog(ctx, func.nome, "Entrou para bater ponto", "");
  const situacao = await situacaoDoFuncionario(ctx, func);
  // Fora da escala não ganha login: só vê o aviso
  if (situacao.estado !== "nao_escalado") situacao.token = await criarTokenTaxeiro(ctx.env, func.id);
  return respostaPonto(situacao);
}

async function getSituacaoPonto(ctx, token) {
  await fecharPontosVencidos(ctx);
  const empId = await empIdDoToken(ctx.env, token);
  const doc = empId ? await ctx.banco.ler("funcionarios/todos") : null;
  const func = doc ? itensDe(doc).find((f) => f.id === empId) : null;
  return respostaPonto(func ? await situacaoDoFuncionario(ctx, func) : { estado: "invalido" });
}

async function situacaoPorToken(ctx, token) {
  const empId = await empIdDoToken(ctx.env, token);
  const doc = empId ? await ctx.banco.ler("funcionarios/todos") : null;
  const func = doc ? itensDe(doc).find((f) => f.id === empId) : null;
  return func ? await situacaoDoFuncionario(ctx, func) : { estado: "invalido" };
}

// Escala (quem trabalha onde em cada dia) e ponto (entrada, saída e lançamentos manuais).







const PREFIXO_LANCADO = "Lançado por ";
const FORMATO_DATA = /^\d{4}-\d{2}-\d{2}$/;
const FORMATO_HORA = /^\d{2}:\d{2}$/;

function deslocarData(texto, dias) {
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
async function definirEscalaDrive(ctx, token, data, empId, loja, tipo) {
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

async function copiarSemanaEscalaDrive(ctx, token, inicio) {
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
async function lancarDiariaDrive(ctx, token, lancamento) {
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

async function desfazerLancamentoDrive(ctx, token, empId, data) {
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
async function iniciarExpediente(ctx, token) {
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

async function encerrarExpediente(ctx, token) {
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

// Contas a pagar. Cada ano de vencimento é um documento (contas/AAAA); sem vencimento fica em contas/sem-data.



const reais = (n) => "R$ " + (Number(n) || 0).toFixed(2).replace(".", ",");
const anoDe = (venc) => (venc ? venc.slice(0, 4) : "sem-data");

// Mesmo dia no mês seguinte (31 vira o último dia do mês, como antes)
function proximoMes(texto) {
  const [a, m, d] = texto.split("-").map(Number);
  const ultimo = new Date(Date.UTC(a, m + 1, 0)).getUTCDate();
  return new Date(Date.UTC(a, m, Math.min(d, ultimo))).toISOString().slice(0, 10);
}

function caminhosContas(env, extra = []) {
  const ano = Number(hojeTexto(env).slice(0, 4));
  const anos = new Set([ano - 1, ano, ano + 1, ano + 2].map(String));
  extra.forEach((a) => anos.add(a));
  return [...anos, "sem-data"].map((a) => "contas/" + a);
}
const todasAsContas = (d, caminhos) => caminhos.flatMap((c) => itensDe({ dados: d[c] }));
const janelaLeitura = (ctx) => caminhosContas(ctx.env).filter((c) => c !== "contas/" + (Number(hojeTexto(ctx.env).slice(0, 4)) + 2));
async function lerContas(ctx) {
  const caminhos = janelaLeitura(ctx);
  const d = await ctx.banco.lerVarios(caminhos);
  return caminhos.flatMap((c) => itensDe(d[c]));
}

// Aplica uma alteração nas contas: acha a conta pelo id em qualquer ano, deixa a função decidir e regrava só o que mudou
async function mudarContas(ctx, extras, alterar) {
  const caminhos = caminhosContas(ctx.env, extras);
  return ctx.banco.atualizarVarios(caminhos, (d) => {
    const mapa = {};
    caminhos.forEach((c) => { mapa[c] = [...itensDe({ dados: d[c] })]; });
    const mudados = new Set();
    const api = {
      achar: (id) => { for (const c of caminhos) { const x = mapa[c].find((k) => k.id === id); if (x) return { caminho: c, conta: x }; } return null; },
      remover: (id) => { for (const c of caminhos) { const i = mapa[c].findIndex((k) => k.id === id); if (i > -1) { mapa[c].splice(i, 1); mudados.add(c); } } },
      colocar: (conta) => { const c = "contas/" + anoDe(conta.vencimento); mapa[c].push(conta); mudados.add(c); }
    };
    alterar(api);
    const saida = {};
    mudados.forEach((c) => { saida[c] = { itens: mapa[c] }; });
    return saida;
  });
}

async function salvarContaDrive(ctx, token, data) {
  const sessao = await exigirSessao(ctx, token);
  data = data || {};
  const valor = Number(data.valor);
  if (!txt(data.descricao)) throw falha("Preencha a descrição.");
  if (!(valor > 0)) throw falha("Informe um valor maior que zero.");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(txt(data.vencimento))) throw falha("Informe o vencimento.");
  const id = txt(data.id);
  if (!id) throw falha("Conta inválida. Atualize a página.");
  let existia = false;
  const r = await mudarContas(ctx, [anoDe(data.vencimento)], (api) => {
    const achada = api.achar(id);
    existia = !!achada;
    api.remover(id);
    api.colocar({
      id, descricao: txt(data.descricao), loja: txt(data.loja), categoria: txt(data.categoria), valor, vencimento: data.vencimento,
      status: achada ? achada.conta.status : "Aberta", dataPagamento: achada ? achada.conta.dataPagamento : "",
      recorrente: !!data.recorrente, linhaPagamento: txt(data.linhaPagamento),
      ...(achada && achada.conta.comprovante ? { comprovante: achada.conta.comprovante } : {})
    });
  });
  await registrarLog(ctx, sessao.nome, existia ? "Editou a conta" : "Criou a conta", '"' + txt(data.descricao) + '" | ' + reais(valor));
  return sucesso(r.versao, { contas: await lerContas(ctx) });
}

async function pagarContaDrive(ctx, token, id, imagem) {
  const sessao = await exigirSessao(ctx, token);
  id = txt(id);
  // O comprovante é conferido antes de pagar, para não pagar e depois recusar a foto
  if (imagem) conferirComprovante(id, imagem);
  let paga = null;
  const r = await mudarContas(ctx, [], (api) => {
    const achada = api.achar(id);
    paga = null;
    // Dois toques seguidos não pagam nem geram a próxima duas vezes
    if (!achada || achada.conta.status === "Paga") return;
    const c = achada.conta;
    paga = c;
    api.remover(id);
    api.colocar({ ...c, status: "Paga", dataPagamento: hojeTexto(ctx.env) });
    if (c.recorrente && c.vencimento) {
      api.colocar({ id: "CONTA" + Date.now(), descricao: c.descricao, loja: c.loja, categoria: c.categoria, valor: c.valor, vencimento: proximoMes(c.vencimento), status: "Aberta", dataPagamento: "", recorrente: true, linhaPagamento: "" });
    }
  });
  if (paga) await registrarLog(ctx, sessao.nome, "Marcou a conta como paga", '"' + paga.descricao + '" | ' + reais(paga.valor));
  if (imagem) {
    // Dois toques seguidos: a conta já estava paga, mas o comprovante enviado ainda vale
    const v = await guardarComprovante(ctx, sessao, id, imagem);
    if (v.erro) throw falha(v.erro);
    return sucesso(v.versao || r.versao, { contas: await lerContas(ctx) });
  }
  return sucesso(r.versao, { contas: await lerContas(ctx) });
}

async function reabrirContaDrive(ctx, token, id) {
  const sessao = await exigirSessao(ctx, token);
  id = txt(id);
  let alvo = null;
  const r = await mudarContas(ctx, [], (api) => {
    const achada = api.achar(id);
    alvo = achada ? achada.conta : null;
    if (!achada) return;
    api.remover(id);
    api.colocar({ ...achada.conta, status: "Aberta", dataPagamento: "" });
  });
  if (alvo) await registrarLog(ctx, sessao.nome, "Reabriu a conta", '"' + alvo.descricao + '"');
  return sucesso(r.versao, { contas: await lerContas(ctx) });
}

async function excluirContaDrive(ctx, token, id) {
  const sessao = await exigirSessao(ctx, token);
  id = txt(id);
  let alvo = null;
  const r = await mudarContas(ctx, [], (api) => {
    const achada = api.achar(id);
    alvo = achada ? achada.conta : null;
    if (achada) api.remover(id);
  });
  if (alvo && alvo.comprovante) await ctx.banco.gravar([{ caminho: caminhoComprovante(id), apagar: true }]);
  if (alvo) await registrarLog(ctx, sessao.nome, "Excluiu a conta", '"' + alvo.descricao + '"');
  return sucesso(r.versao, { contas: await lerContas(ctx) });
}

// ---------- Comprovantes de pagamento ----------
// Cada comprovante é um documento próprio (comprovantes/<id da conta>), com a foto já reduzida pelo celular.
// Fica fora de contas/AAAA para o painel não baixar as fotos toda vez; só lê quando alguém abre o comprovante.
// A conta guarda só a marca "comprovante" (data do envio), para a lista mostrar o ícone.
const LIMITE_COMPROVANTE = 700000; // caracteres da imagem em base64 (cerca de 500 KB)
const caminhoComprovante = (id) => "comprovantes/" + id;

function conferirComprovante(id, imagem) {
  if (!/^[A-Za-z0-9_-]{1,100}$/.test(id)) throw falha("Conta inválida. Atualize a página.");
  if (typeof imagem !== "string" || !/^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(imagem)) throw falha("Comprovante inválido. Escolha uma foto.");
  if (imagem.length > LIMITE_COMPROVANTE) throw falha("A foto do comprovante ficou grande demais. Tente outra foto.");
}

// Grava a foto e marca a conta. Devolve { versao } ou { erro }.
async function guardarComprovante(ctx, sessao, id, imagem) {
  const hoje = hojeTexto(ctx.env);
  let conta = null;
  const r = await mudarContas(ctx, [], (api) => {
    const achada = api.achar(id);
    conta = achada ? achada.conta : null;
    if (!achada || achada.conta.status !== "Paga") return;
    api.remover(id);
    api.colocar({ ...achada.conta, comprovante: hoje });
  });
  if (!conta) return { erro: "Conta não encontrada. Atualize a página." };
  if (conta.status !== "Paga") return { erro: "Marque a conta como paga antes de anexar o comprovante." };
  await ctx.banco.gravar([{ caminho: caminhoComprovante(id), dados: {
    contaId: id, descricao: conta.descricao, valor: conta.valor, dataPagamento: conta.dataPagamento,
    imagem, enviadoPor: sessao.nome, enviadoEm: hoje
  } }]);
  await registrarLog(ctx, sessao.nome, conta.comprovante ? "Trocou o comprovante" : "Anexou comprovante", '"' + conta.descricao + '" | ' + reais(conta.valor));
  return { versao: r.versao };
}

// Anexa (ou troca) o comprovante de uma conta que já está paga
async function anexarComprovanteDrive(ctx, token, id, imagem) {
  const sessao = await exigirSessao(ctx, token);
  id = txt(id);
  conferirComprovante(id, imagem);
  const v = await guardarComprovante(ctx, sessao, id, imagem);
  if (v.erro) throw falha(v.erro);
  return sucesso(v.versao, { contas: await lerContas(ctx) });
}

async function verComprovanteDrive(ctx, token, id) {
  await exigirSessao(ctx, token);
  id = txt(id);
  if (!/^[A-Za-z0-9_-]{1,100}$/.test(id)) throw falha("Conta inválida. Atualize a página.");
  const doc = await ctx.banco.ler(caminhoComprovante(id));
  if (!doc || !doc.dados.imagem) throw falha("Esta conta ainda não tem comprovante.");
  const d = doc.dados;
  return { success: true, imagem: d.imagem, enviadoPor: d.enviadoPor || "", enviadoEm: d.enviadoEm || "" };
}

// Contagens de estoque enviadas pelas lojas (e conferência pelo painel).






const MAX_ITENS_PEDIDO = 200;
const MAX_ENVIOS_PEDIDO = 200;      // por 10 minutos, somando todas as lojas
const MAX_ENVIOS_PEDIDO_LOJA = 20;  // por 10 minutos, por loja
const MAX_PEDIDOS_RECENTES = 100;
const maisRecentesPrimeiro = (a, b) => (a.dataHora < b.dataHora ? 1 : -1);

// Quais pedidos ficam em "recentes": o último de cada loja mais os mais novos até o limite
function dividirPedidos(itens) {
  const ordenados = [...itens].sort(maisRecentesPrimeiro);
  const vistos = new Set(), manter = new Set();
  ordenados.forEach((p) => { if (!vistos.has(p.loja)) { vistos.add(p.loja); manter.add(p.id); } });
  ordenados.forEach((p) => { if (manter.size < MAX_PEDIDOS_RECENTES) manter.add(p.id); });
  return { ficam: ordenados.filter((p) => manter.has(p.id)), saem: ordenados.filter((p) => !manter.has(p.id)) };
}

// Passa o excesso para o histórico mensal (primeiro grava no histórico, no mesmo passo remove dos recentes)
async function arquivarExcessoPedidos(ctx) {
  try {
    const rec = await ctx.banco.ler("pedidos/recentes");
    const { saem } = dividirPedidos(itensDe(rec));
    if (!saem.length) return;
    const meses = [...new Set(saem.map((p) => (p.dataHora || "sem-data").slice(0, 7)))];
    const caminhos = ["pedidos/recentes", ...meses.map((m) => "pedidos_historico/" + m)];
    await ctx.banco.atualizarVarios(caminhos, (d) => {
      const { ficam, saem: fora } = dividirPedidos(itensDe({ dados: d["pedidos/recentes"] }));
      const saida = { "pedidos/recentes": { itens: ficam } };
      meses.forEach((m) => {
        const doMes = fora.filter((p) => (p.dataHora || "sem-data").slice(0, 7) === m);
        const atuais = itensDe({ dados: d["pedidos_historico/" + m] });
        const novos = doMes.filter((p) => !atuais.some((x) => x.id === p.id));
        if (novos.length) saida["pedidos_historico/" + m] = { itens: [...atuais, ...novos].sort(maisRecentesPrimeiro) };
      });
      return fora.every((p) => meses.includes((p.dataHora || "sem-data").slice(0, 7))) ? saida : {};
    }, { contador: "meta/versao" });
  } catch (e) { console.warn("Arquivamento de pedidos falhou: " + e.message); }
}

const dataHoraAgora = (env) => new Intl.DateTimeFormat("sv-SE", { timeZone: env.FUSO || "America/Sao_Paulo", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false }).format(new Date());

async function enviarPedidoCompras(ctx, pedido) {
  pedido = pedido || {};
  const d = await ctx.banco.lerVarios(["config/painel", "lojas/todas", "produtos/todos", "campanhas/todas"]);
  const cfg = (d["config/painel"] && d["config/painel"].dados) || {};
  if (!chaveComprasValida(ctx, cfg, pedido.chave)) return RESPOSTA_LINK_INVALIDO;
  if ((await contarLimite(ctx.banco, "envios_pedido")) >= MAX_ENVIOS_PEDIDO) return { success: false, error: "Muitas contagens em pouco tempo. Aguarde alguns minutos." };
  const id = txt(pedido.id);
  if (!/^PED[\w-]{1,60}$/.test(id)) return { success: false, error: "Contagem inválida. Atualize a página." };
  const loja = txt(pedido.loja);
  if (!itensDe(d["lojas/todas"]).some((l) => txt(l.nome) === loja)) return { success: false, error: "Selecione a loja." };
  const chaveLoja = "envios_loja_" + (await chaveCurta(loja));
  if ((await contarLimite(ctx.banco, chaveLoja)) >= MAX_ENVIOS_PEDIDO_LOJA) return { success: false, error: "Muitas contagens desta loja em pouco tempo. Aguarde alguns minutos." };

  const produtos = itensDe(d["produtos/todos"]), campanhas = itensDe(d["campanhas/todas"]), hoje = hojeTexto(ctx.env);
  const itens = [];
  (Array.isArray(pedido.itens) ? pedido.itens : []).slice(0, MAX_ITENS_PEDIDO).forEach((item) => {
    const produto = produtos.find((p) => p.id === String(item.id));
    const qtd = Number(item.qtd);
    if (produto && qtd === Math.floor(qtd) && qtd >= 0 && qtd <= 999) {
      let nomeCampanha = "";
      if (produto.tipo === "Sazonal") {
        const ativa = campanhas.find((c) => (produto.campanhas || []).includes(c.id) && c.inicio <= hoje && hoje <= c.fim);
        if (ativa) nomeCampanha = ativa.nome;
      }
      const guardado = { i: produto.id, q: qtd };
      if (nomeCampanha) guardado.c = nomeCampanha;
      itens.push(guardado);
    }
  });
  const comEstoque = itens.filter((i) => i.q >= 1).length;
  if (comEstoque === 0) return { success: false, error: "Informe a quantidade de pelo menos um produto." };

  let gravou = false, total = 0;
  await ctx.banco.atualizarVarios(["pedidos/recentes"], (dd) => {
    const atuais = itensDe({ dados: dd["pedidos/recentes"] });
    gravou = false; total = atuais.length;
    // Reenvio do mesmo pedido (dois toques, internet ruim) não cria outro
    if (atuais.some((p) => p.id === id)) return {};
    gravou = true; total = atuais.length + 1;
    return { "pedidos/recentes": { itens: [{ id, dataHora: dataHoraAgora(ctx.env), loja, itens, status: "Novo", dataCompra: "" }, ...atuais].sort(maisRecentesPrimeiro) } };
  });
  if (gravou) {
    await somarLimite(ctx.banco, "envios_pedido", 600);
    await somarLimite(ctx.banco, chaveLoja, 600);
    await registrarLog(ctx, loja, "Enviou contagem de estoque", comEstoque + " item(ns) com estoque, " + itens.length + " contado(s)");
    if (total > MAX_PEDIDOS_RECENTES) await arquivarExcessoPedidos(ctx);
  }
  return { success: true };
}

async function mudarPedido(ctx, id, alterar) {
  let lojaPedido = "", achou = false, produtos = [], lista = [];
  const r = await ctx.banco.atualizarVarios(["pedidos/recentes", "produtos/todos"], (d) => {
    const itens = itensDe({ dados: d["pedidos/recentes"] });
    produtos = itensDe({ dados: d["produtos/todos"] });
    const alvo = itens.find((p) => p.id === id);
    achou = !!alvo; lojaPedido = alvo ? alvo.loja : "";
    lista = alterar(itens, alvo);
    return alvo ? { "pedidos/recentes": { itens: lista } } : {};
  });
  return { r, lojaPedido, achou, pedidos: expandirPedidos(lista.length || achou ? lista : [], produtos) };
}

async function marcarPedidoDrive(ctx, token, id, comprado) {
  const sessao = await exigirSessao(ctx, token);
  id = txt(id);
  const m = await mudarPedido(ctx, id, (itens, alvo) => itens.map((p) => (p === alvo ? { ...p, status: comprado ? "Comprado" : "Novo", dataCompra: comprado ? hojeTexto(ctx.env) : "" } : p)));
  if (m.achou) await registrarLog(ctx, sessao.nome, comprado ? "Marcou a contagem como conferida" : "Reabriu a contagem", m.lojaPedido);
  return { success: true, versao: m.r.versao || "", pedidos: m.pedidos };
}

async function excluirPedidoDrive(ctx, token, id) {
  const sessao = await exigirSessao(ctx, token);
  id = txt(id);
  const m = await mudarPedido(ctx, id, (itens, alvo) => itens.filter((p) => p !== alvo));
  if (m.achou) await registrarLog(ctx, sessao.nome, "Excluiu a contagem de estoque", m.lojaPedido);
  return { success: true, versao: m.r.versao || "", pedidos: m.pedidos };
}

// ---- Itens que a loja usa e ainda não estão no cadastro ----
// A loja avisa pelo link de contagem; o gerente vê no painel e cadastra (decidindo se é uso contínuo ou sazonal) ou dispensa.
const MAX_SUGESTOES = 100;          // aguardando o gerente ao mesmo tempo
const MAX_ENVIOS_SUGESTAO = 30;     // por 10 minutos, somando todas as lojas
const limparTexto = (v, max) => txt(v).replace(/\s+/g, " ").slice(0, max);
const ordenarSugestoes = (itens) => [...itens].sort(maisRecentesPrimeiro);

async function sugerirProdutoCompras(ctx, s) {
  s = s || {};
  const d = await ctx.banco.lerVarios(["config/painel", "lojas/todas"]);
  const cfg = (d["config/painel"] && d["config/painel"].dados) || {};
  if (!chaveComprasValida(ctx, cfg, s.chave)) return RESPOSTA_LINK_INVALIDO;
  if ((await contarLimite(ctx.banco, "envios_sugestao")) >= MAX_ENVIOS_SUGESTAO) return { success: false, error: "Muitos avisos em pouco tempo. Aguarde alguns minutos." };
  const id = txt(s.id);
  if (!/^SUG[\w-]{1,60}$/.test(id)) return { success: false, error: "Aviso inválido. Atualize a página." };
  const loja = txt(s.loja);
  if (!itensDe(d["lojas/todas"]).some((l) => txt(l.nome) === loja)) return { success: false, error: "Selecione a loja." };
  const nome = limparTexto(s.nome, 80);
  if (nome.length < 2) return { success: false, error: "Escreva o nome do item." };
  const obs = limparTexto(s.obs, 200);

  let gravou = false;
  await ctx.banco.atualizarVarios(["sugestoes/abertas"], (dd) => {
    const atuais = itensDe({ dados: dd["sugestoes/abertas"] });
    gravou = false;
    if (atuais.some((x) => x.id === id)) return {}; // dois toques não duplicam
    if (atuais.length >= MAX_SUGESTOES) throw falha("Há muitos itens aguardando o gerente. Avise-o direto, por favor.");
    gravou = true;
    return { "sugestoes/abertas": { itens: ordenarSugestoes([{ id, dataHora: dataHoraAgora(ctx.env), loja, nome, obs }, ...atuais]) } };
  });
  if (gravou) {
    await somarLimite(ctx.banco, "envios_sugestao", 600);
    await registrarLog(ctx, loja, "Avisou item fora do cadastro", nome + (obs ? " | " + obs : ""));
  }
  return { success: true };
}

async function dispensarSugestaoDrive(ctx, token, id) {
  const sessao = await exigirSessao(ctx, token);
  id = txt(id);
  let alvo = null, lista = [];
  const r = await ctx.banco.atualizarVarios(["sugestoes/abertas"], (d) => {
    const itens = itensDe({ dados: d["sugestoes/abertas"] });
    alvo = itens.find((x) => x.id === id) || null;
    lista = itens.filter((x) => x.id !== id);
    return alvo ? { "sugestoes/abertas": { itens: lista } } : {};
  });
  if (alvo) await registrarLog(ctx, sessao.nome, "Dispensou o aviso de item", alvo.nome + " | " + alvo.loja);
  return { success: true, versao: r.versao || "", sugestoes: ordenarSugestoes(lista) };
}

// Funções chamadas pelo site (mesmos nomes do Apps Script). Cada uma recebe (ctx, ...args),
// onde ctx = { env, banco, esperar }. As próximas fases vão preenchendo esta lista.






const FUNCOES = {
  async ping(ctx) {
    const v = await ctx.banco.ler("meta/versao");
    return { ok: true, versao: v ? v.dados.n : 0, importado: !!(await ctx.banco.ler("meta/importacao")) };
  },
  loginGerente, loginTaxeiro, getSituacaoPonto,
  getDadosCompletos, getDadosPublicosCompras, getContagemLoja,
  salvarFuncionarioDrive, excluirFuncionarioDrive, salvarLojaDrive, excluirLojaDrive, salvarGerenteDrive, excluirGerenteDrive, salvarConfiguracoesDrive, encerrarSessoesDrive, trocarChaveComprasDrive, salvarCampanhaDrive, excluirCampanhaDrive, salvarProdutoDrive, excluirProdutoDrive,
  definirEscalaDrive, copiarSemanaEscalaDrive, lancarDiariaDrive, desfazerLancamentoDrive, iniciarExpediente, encerrarExpediente,
  salvarContaDrive, pagarContaDrive, reabrirContaDrive, excluirContaDrive, anexarComprovanteDrive, verComprovanteDrive,
  enviarPedidoCompras, marcarPedidoDrive, excluirPedidoDrive, sugerirProdutoCompras, dispensarSugestaoDrive
};

// Rota usada só durante a migração. Protegida por IMPORT_TOKEN (segredo do Worker).
function iguais(a, b) {
  a = String(a || ""); b = String(b || "");
  if (a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}

const CAMINHO_VALIDO = /^(funcionarios|lojas|gerentes|produtos|campanhas|escala|ponto|contas|pedidos|pedidos_historico|config|auditoria|meta)\/[A-Za-z0-9_-]+$/;

async function rotaImportar(banco, env, corpo, token) {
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

// Entrada do Worker: recebe POST {fn, args} do site (mesmo contrato do Apps Script) e responde JSON.



function cabecalhos(env) {
  return {
    "Access-Control-Allow-Origin": env.ORIGEM_PERMITIDA || "*",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, X-Import-Token",
    "Access-Control-Max-Age": "86400",
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store"
  };
}
const resposta = (env, obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: cabecalhos(env) });

export default {
  async fetch(req, env, execCtx) {
    if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cabecalhos(env) });
    if (req.method !== "POST") return resposta(env, { __erro: "Use POST." }, 405);
    try {
      const url = new URL(req.url);
      const corpo = JSON.parse((await req.text()) || "{}");
      const banco = new Banco(env);
      if (url.pathname === "/importar") {
        return resposta(env, await rotaImportar(banco, env, corpo, req.headers.get("X-Import-Token")));
      }
      const nome = String(corpo.fn || "");
      if (!Object.prototype.hasOwnProperty.call(FUNCOES, nome)) return resposta(env, { __erro: "Função não permitida." });
      const esperar = execCtx && execCtx.waitUntil ? (p) => execCtx.waitUntil(p) : null;
      const r = await FUNCOES[nome]({ env, banco, esperar }, ...(Array.isArray(corpo.args) ? corpo.args : []));
      return resposta(env, { r: r === undefined ? null : r });
    } catch (e) {
      if (e instanceof Recusa) return resposta(env, { r: e.resposta });
      console.error("Worker: " + (e && e.message));
      return resposta(env, { __erro: "Erro interno no servidor." });
    }
  }
};
