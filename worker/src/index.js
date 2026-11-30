// Entrada do Worker: recebe POST {fn, args} do site (mesmo contrato do Apps Script) e responde JSON.
import { Banco, Recusa } from "./firestore.js";
import { FUNCOES } from "./api.js";
import { rotaImportar } from "./rotaImportar.js";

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
