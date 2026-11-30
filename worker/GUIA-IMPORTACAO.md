# Importar os dados da planilha para o Firestore

Você vai: (A) criar o Worker na Cloudflare, (B) configurar os segredos, (C) testar, (D) importar, (E) conferir.
Nada disso altera a planilha original nem o sistema que está em uso.

## A. Criar o Worker
1. Cloudflare > Workers & Pages > **Create** > **Create Worker**. Nome: `milkymoo-api`. Clique em **Deploy** (com o código de exemplo mesmo).
2. Na tela do Worker: **Edit code**. Apague todo o código e cole o conteúdo do arquivo `worker.js`. Clique em **Deploy**.
3. Anote o endereço do Worker (algo como `https://milkymoo-api.SEU-NOME.workers.dev`).

## B. Segredos do Worker
No Worker: **Settings > Variables and Secrets > Add**. Crie estes, como tipo **Secret**:
| Nome | Valor |
|---|---|
| `FIREBASE_CONTA` | o **conteúdo inteiro** do arquivo JSON da chave do Firebase (abra no Bloco de Notas, copie tudo e cole) |
| `IMPORT_TOKEN` | uma senha longa inventada por você (20+ caracteres). Você vai digitá-la na página de importação |

E, como tipo **Text** (opcional por enquanto): `ORIGEM_PERMITIDA` = o endereço do seu site (ex.: `https://withered-bush-0c5a.willrogergomes.workers.dev`). Em branco, qualquer site pode chamar o Worker, o que é aceitável só durante os testes.
Depois de salvar, faça **Deploy** de novo se a Cloudflare pedir.

Nunca coloque a chave do Firebase em arquivo do site nem me envie.

## C. Testar o Worker
Abra o endereço do Worker no navegador. Deve aparecer `{"__erro":"Use POST."}`. Isso é o certo (o Worker só responde a POST).

## D. Importar
1. No Apps Script **original**, em Configurações do projeto > Propriedades do script, copie o valor de `CHAVE_COMPRAS`.
2. Abra no seu computador o arquivo `importar.html` (duplo clique).
3. Preencha: endereço do Worker, token (o `IMPORT_TOKEN`), `CHAVE_COMPRAS` e escolha o arquivo `.json` da exportação (está no seu Drive).
4. Clique **1. Conferir sem enviar**. Aparece a tabela de conferência. Linhas "diferente" só são normais se os avisos explicarem (por exemplo, escala duplicada ou ponto repetido ignorados).
5. Clique **2. Importar**. O log mostra o andamento e termina com "Importação concluída".

Repetir a importação é bloqueado de propósito, para nunca apagar dados vivos. Só marque "Substituir" para refazer o teste.

## E. Conferir no Firebase
No console do Firebase > Firestore Database, devem aparecer as coleções `funcionarios`, `lojas`, `escala`, `ponto`, `contas` e as demais. Se quiser, abra `lojas/todas` e veja a lista.

## Se algo falhar
- **"Token de importação inválido"**: o token digitado é diferente do segredo `IMPORT_TOKEN`.
- **Erro de autenticação no Firebase**: a `FIREBASE_CONTA` foi colada incompleta, ou o Firestore ainda não foi criado.
- **Erro 1102 / "exceeded CPU"**: me diga, é um limite do plano gratuito que eu ajusto.
- Me mande a tabela de conferência e o log que apareceram.
