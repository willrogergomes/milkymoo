// Hash, assinatura e comparação segura. Mesmos formatos do Apps Script, para os hashes já gravados continuarem valendo.
const codificador = new TextEncoder();
const paraHex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");

export async function sha256Hex(texto) {
  return paraHex(await crypto.subtle.digest("SHA-256", codificador.encode(String(texto))));
}
async function hmacBruto(texto, segredo) {
  const chave = await crypto.subtle.importKey("raw", codificador.encode(String(segredo)), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return crypto.subtle.sign("HMAC", chave, codificador.encode(String(texto)));
}
export async function hmacHex(texto, segredo) { return paraHex(await hmacBruto(texto, segredo)); }

// Igual ao Utilities.base64EncodeWebSafe do Apps Script (mantém o "=" do final)
export async function assinar(env, texto) {
  const bytes = new Uint8Array(await hmacBruto(texto, env.SEGREDO_SESSAO));
  let s = "";
  for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_");
}

export function compararSeguro(a, b) {
  a = String(a); b = String(b);
  if (a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}

export const chaveCurta = async (texto) => (await sha256Hex(texto)).slice(0, 20);
export const aparelhoValido = (a) => (/^[\w-]{8,64}$/.test(String(a || "")) ? String(a) : "sem");

// --- CPF ---
export function normalizarCpf(valor) {
  let d = String(valor || "").replace(/\D/g, "");
  if (!d) return "";
  while (d.length < 11) d = "0" + d;
  return d;
}
export const hashCpf = (env, cpf) => sha256Hex(env.SEGREDO_HASH + "|cpf|" + normalizarCpf(cpf));

// --- PIN ---
export const ePinHashV2 = (v) => /^v2:[0-9a-f]{32}:[0-9a-f]{64}$/.test(String(v || "").trim());
export const ePinHash = (v) => ePinHashV2(v) || /^[0-9a-f]{32}:[0-9a-f]{64}$/.test(String(v || "").trim());

export async function criarHashPin(env, pin) {
  const salt = crypto.randomUUID().replace(/-/g, "");
  return "v2:" + salt + ":" + (await hmacHex(salt + "|pin|" + String(pin), env.SEGREDO_HASH));
}
export async function conferirPin(env, guardado, pin) {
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
