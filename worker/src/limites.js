// Contadores de tentativas (substituem o CacheService). Cada contador é um documento com prazo de validade.
// Não mexem na versão geral dos dados: gravar aqui não invalida o cache dos painéis.
import { sha256Hex } from "./seguranca.js";

const chaveDoc = async (chave) => "limites/" + (await sha256Hex(chave)).slice(0, 32);

export async function contarLimite(banco, chave, agora = Date.now()) {
  const d = await banco.ler(await chaveDoc(chave));
  return d && d.dados.ate > agora ? d.dados.n : 0;
}
export async function somarLimite(banco, chave, segundos, agora = Date.now()) {
  const caminho = await chaveDoc(chave);
  let n = 0;
  await banco.atualizar(caminho, (atual) => {
    n = atual && atual.ate > agora ? atual.n + 1 : 1;
    return { n, ate: atual && atual.ate > agora ? atual.ate : agora + segundos * 1000 };
  }, { contador: null });
  return n;
}
export async function zerarLimite(banco, chave) {
  await banco.gravar([{ caminho: await chaveDoc(chave), apagar: true }]);
}
