// Fecha, uma vez por dia, os pontos que ficaram abertos em dias anteriores (23:59, "Fechado automático").
import { registrarLog } from "./sessao.js";
import { hojeTexto, listaMeses, itensDe } from "./tempo.js";

export const STATUS_FECHADO_AUTOMATICO = "Fechado automático";
let fechadoAte = "";   // memória deste servidor: evita reler a cada chamada

export async function fecharPontosVencidos(ctx) {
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
