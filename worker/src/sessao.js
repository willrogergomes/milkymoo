// Sessão dos gerentes (token assinado, 14 dias com renovação) e registro de auditoria.
import { assinar, compararSeguro } from "./seguranca.js";
import { hojeTexto } from "./tempo.js";
import { Recusa } from "./firestore.js";

export const NIVEL_GERAL = "Geral";
export const NIVEL_ADMIN = "Admin";
export const ID_MASTER = "MASTER";
export const DURACAO_SESSAO_MS = 14 * 24 * 60 * 60 * 1000;
export const RENOVAR_SESSAO_MS = 7 * 24 * 60 * 60 * 1000;
export const RESPOSTA_SESSAO_EXPIRADA = { success: false, sessaoExpirada: true };
export const RESPOSTA_SO_GERAL = { success: false, error: "Só o admin geral pode alterar admins." };

// Gerentes ativos, com a regra do nível Geral (nunca fica sem geral)
export function gerentesAtivos(itens) {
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
export function esquecerAutenticacao() { memoria = { ate: 0, valor: null }; }
export async function lerAutenticacao(banco, agora = Date.now()) {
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

export async function criarToken(env, auth, idGerente, agora = Date.now()) {
  const conteudo = idGerente + "." + (agora + DURACAO_SESSAO_MS) + "." + Number(auth.versoes[idGerente] || 0);
  return conteudo + "." + (await assinar(env, conteudo));
}

// Devolve { id, nivel, nome } se o token vale; senão null
export async function validarSessao(env, banco, token, agora = Date.now()) {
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
export async function registrarLog(ctx, quem, acao, detalhe) {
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
export async function exigirSessao(ctx, token, { geral = false } = {}) {
  const s = await validarSessao(ctx.env, ctx.banco, token);
  if (!s) throw new Recusa(RESPOSTA_SESSAO_EXPIRADA);
  if (geral && s.nivel !== NIVEL_GERAL) throw new Recusa(RESPOSTA_SO_GERAL);
  return s;
}
