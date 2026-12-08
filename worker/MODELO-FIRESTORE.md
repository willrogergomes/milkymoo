# Modelo de dados do Firestore (Milky Moo)

## Ideia central
O plano gratuito do Firestore conta **leituras por documento** (cerca de 50 mil por dia). Uma linha de planilha = um documento seria caro, porque o painel lê tudo a cada abertura. Por isso os dados ficam **agrupados em poucos documentos**, e cada documento tem uma lista `itens`. Um carregamento completo do painel lê cerca de 15 documentos. Se nada mudou, lê só 1.

## Documentos
| Caminho | Conteúdo | Origem (aba) |
|---|---|---|
| `meta/versao` | contador `n` que sobe a cada gravação (o painel pergunta "mudou algo?") | novo |
| `config/painel` | WebUrl, LogoUrl, FundoUrl, chave do link de contagem | Config + propriedades |
| `funcionarios/todos` | `itens`: id, nome, cpfHash, telefone, loja, diaria, pix, status, vinculo | Funcionarios |
| `lojas/todas` | `itens`: id, nome, cnpj (só números, pode ser vazio), telefone, endereco | Lojas |
| `gerentes/todos` | `itens`: id, nome, usuario, pinHash, status, nivel | Gerentes |
| `produtos/todos` | `itens` (inclui minimos por loja) | Produtos |
| `campanhas/todas` | `itens`: id, nome, inicio, fim | Campanhas |
| `escala/AAAA-MM` | `itens`: data, empId, loja, tipo | Escala |
| `ponto/AAAA-MM` | `itens`: id, empId, nome, loja, data, entrada, saida, status, tipo | Ponto + Ponto Historico |
| `contas/AAAA` | `itens`: contas a pagar do ano (vencimento) | Contas |
| `comprovantes/<id da conta>` | foto do comprovante de pagamento (JPEG reduzido no celular, até ~500 KB em base64), quem enviou e quando. A conta guarda só a marca `comprovante` (data). Lido só ao abrir o comprovante | novo |
| `pedidos/recentes` | os 100 envios de contagem mais recentes (inclui o último de cada loja) | Pedidos |
| `pedidos_historico/AAAA-MM` | envios antigos | Pedidos Historico |
| `sugestoes/abertas` | `itens`: id, dataHora, loja, nome, obs. Itens que a loja avisou pelo link de contagem que ainda não estão no cadastro. Saem quando o gerente cadastra o produto (`salvarProdutoDrive` com `sugestaoId`) ou dispensa o aviso. Até 100 abertos; 30 avisos/10 min | novo |
| `auditoria/AAAA-MM-DD` | `itens`: quando, quem, ação, detalhe | Auditoria |
| `limites/<código>` | contadores de tentativas de login (com validade) | cache atual |
| `sessoes/versoes` | mapa gerente -> número de versão da sessão (subir derruba as sessões) | propriedades do script |

## Regras
- Datas ficam como texto `aaaa-mm-dd` e horas como `HH:mm`, como o sistema já lê hoje.
- Um documento pode ter até 1 MiB. As estimativas ficam bem abaixo: ponto de um mês de 10 pessoas ≈ 80 KB.
- Cada gravação confere a versão do documento lido e repete se outra pessoa gravou ao mesmo tempo (substitui o `LockService`). O contador `meta/versao` sobe na mesma operação.
- Acesso só pelo servidor (Worker) com a conta de serviço. As regras do Firestore ficam fechadas ao público.
- Os segredos `SEGREDO_HASH`, `SEGREDO_SESSAO` e `CHAVE_COMPRAS` do Apps Script são copiados para o Worker, para os hashes de CPF e PIN continuarem batendo.

## Fases
1. **(feita)** Modelo, exportador da planilha e cliente Firestore testado.
2. Importador: lê o JSON exportado e cria os documentos; relatório de conferência (contagens por aba).
3. API no Worker, módulo a módulo, com o mesmo contrato do site (`{fn, args}`): login e sessão, funcionários e lojas, escala e ponto, financeiro e contas, estoque e compras.
4. Rodar o site novo contra o Firestore em paralelo ao Apps Script e comparar.
5. Virada: nova exportação do dia, importar e trocar o `API_URL`. O Apps Script original fica de reserva.

## Gravações (fase 3b)
- **contas/AAAA**: janela de leitura ano-1..ano+1 mais `contas/sem-data`. Editar o vencimento move a conta para o documento do novo ano. Conta recorrente gera o mês seguinte ao ser paga (dia 31 vira o último dia do mês). Pagar duas vezes não duplica.
- **comprovantes/<id>**: pagar pode levar uma foto junto (`pagarContaDrive(token, id, imagem)`); `anexarComprovanteDrive` anexa ou troca a foto de uma conta já paga; `verComprovanteDrive` devolve a foto. Reabrir a conta mantém o comprovante (histórico); excluir a conta apaga o comprovante.
- **pedidos/recentes**: até 100 pedidos (sempre o último de cada loja). O excesso vai para `pedidos_historico/AAAA-MM`. Reenvio do mesmo id não duplica. Limites: 200 envios/10 min no total e 20/10 min por loja.
- A versão (`meta/versao`) só sobe quando algo realmente muda; o fechamento diário de pontos esquecidos só sobe a versão se fechar algum.
