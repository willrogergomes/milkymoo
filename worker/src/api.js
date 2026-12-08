// Funções chamadas pelo site (mesmos nomes do Apps Script). Cada uma recebe (ctx, ...args),
// onde ctx = { env, banco, esperar }. As próximas fases vão preenchendo esta lista.
import { loginGerente, loginTaxeiro, getSituacaoPonto } from "./acesso.js";
import { salvarFuncionarioDrive, excluirFuncionarioDrive, salvarLojaDrive, excluirLojaDrive, salvarGerenteDrive, excluirGerenteDrive, salvarConfiguracoesDrive, encerrarSessoesDrive, trocarChaveComprasDrive, salvarCampanhaDrive, excluirCampanhaDrive, salvarProdutoDrive, excluirProdutoDrive } from "./cadastros.js";
import { definirEscalaDrive, copiarSemanaEscalaDrive, lancarDiariaDrive, desfazerLancamentoDrive, iniciarExpediente, encerrarExpediente } from "./escalaPonto.js";
import { salvarContaDrive, pagarContaDrive, reabrirContaDrive, excluirContaDrive, anexarComprovanteDrive, verComprovanteDrive } from "./contas.js";
import { enviarPedidoCompras, marcarPedidoDrive, excluirPedidoDrive, sugerirProdutoCompras, dispensarSugestaoDrive } from "./pedidos.js";
import { getDadosCompletos, getDadosPublicosCompras, getContagemLoja } from "./leitura.js";

export const FUNCOES = {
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
