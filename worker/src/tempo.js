const FUSO_PADRAO = "America/Sao_Paulo";
export function hojeTexto(env, agora = Date.now()) {
  return new Intl.DateTimeFormat("en-CA", { timeZone: (env && env.FUSO) || FUSO_PADRAO, year: "numeric", month: "2-digit", day: "2-digit" }).format(agora);
}
// "2026-11" deslocado em n meses
export function deslocarMes(mes, n) {
  const [a, m] = mes.split("-").map(Number);
  const t = a * 12 + (m - 1) + n;
  return `${Math.floor(t / 12)}-${String((t % 12) + 1).padStart(2, "0")}`;
}
export function listaMeses(hoje, de, ate) {
  const base = hoje.slice(0, 7), saida = [];
  for (let n = de; n <= ate; n++) saida.push(deslocarMes(base, n));
  return saida;
}

// Lista "itens" de um documento lido do Firestore (ou vazia)
export const itensDe = (doc) => (doc && doc.dados && doc.dados.itens) || [];
