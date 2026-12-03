# Milky Moo – contexto do projeto (leia antes de mexer)

Idioma: português (BR). Usuário não é programador; explique em passos curtos e diga exatamente onde clicar.

## O que é
Sistema de gestão de loja: taxeiros/diaristas, escala, ponto, financeiro, estoque/compras (contagem das lojas), contas a pagar.
Era um Google Apps Script + planilha (continua como reserva, NÃO alterar nem apagar). Foi migrado para:
- **Site (PWA)** em `site/`: Worker do Cloudflare com arquivos estáticos. Três apps instaláveis, cada um em pasta própria para não se sobreporem: `/gestao/`, `/ponto/`, `/compras/` (a raiz `/` só redireciona). `index.html` de gestão e compras vêm da mesma tela original (`Index.html`) por `ferramentas/construir_site.py` (fora deste repo; se precisar alterar a tela, edite os `site/gestao/index.html` e `site/compras/index.html` de forma equivalente ou recrie o script).
- **API** em `worker/`: Worker `milkymoo-api` (JavaScript) + banco **Firestore** via REST. Arquivo publicado: `worker/dist/worker.js`, gerado por `python3 worker/construir.py` a partir de `worker/src/*.js` (a ordem dos módulos está no `construir.py`; nomes de funções não podem colidir; `import` em uma linha só).
- O front chama a API com o mesmo contrato do Apps Script (`google.script.run` imitado por `site/api.js`; POST `{fn, args}` → `{r}` ou `{__erro}`). `site/config.js` guarda `API_URL` do Worker.

## Dados (Firestore)
Veja `worker/MODELO-FIRESTORE.md`. Documentos com arrays `itens`; versão global em `meta/versao` (cliente envia `versaoCliente` e recebe `semMudanca`). Concorrência otimista (sem LockService).

## Segredos (NUNCA no repositório nem no chat)
Ficam só no painel do Cloudflare (Worker `milkymoo-api`): `FIREBASE_CONTA` (chave da conta de serviço), `IMPORT_TOKEN`, `SEGREDO_HASH`, `SEGREDO_SESSAO`, `CHAVE_COMPRAS`. Nunca peça nem imprima esses valores.

## Testes
`cd worker && for t in firestore importacao worker acesso cadastros escalaPonto contas-pedidos; do node test/$t.test.mjs; done` (simulador de Firestore em memória). Rode tudo antes de mexer no `dist/worker.js`.

## Deploy
Cloudflare conectado ao GitHub (Workers Builds): pasta raiz `site` para o site e `worker` para a API (`wrangler.jsonc` em cada uma). O Root directory precisa estar assim nas abas Production e Previews Base (com `/` o build falha). Os ramos de PR rodam `npx wrangler versions upload` (prévia sem publicar); o `"previews": {}` no `wrangler.jsonc` fica para o caso de voltar a usar `npx wrangler preview`. Commit em `main` publica. Se alterar `worker/src`, regenere e comite o `dist/worker.js`. Suba `sw.js` (variável VERSAO) quando mudar o site para forçar atualização nos celulares.

## Estado atual
- Migração concluída até: leitura, todas as gravações, importação dos dados reais (feita em 29/11/2026), apps separados, ajustes (sem botão "copiar semana anterior", categoria padrão Insumos, lista de produtos recolhida).
- Falta: período de teste em paralelo (roteiro em Docs "Milky Moo – Roteiro de teste em paralelo"), nova exportação/importação no dia da troca (`exportarDadosMigracao` no Apps Script + página `importar.html`), apagar JSON de exportação do Drive, trocar `IMPORT_TOKEN`.
- Limites conhecidos: contas em janela de anos (ano-1..ano+1), escala dos últimos meses, plano gratuito do Cloudflare (CPU ~10 ms; atenção a erro 1102), revogação de sessão pode levar ~5 s.
