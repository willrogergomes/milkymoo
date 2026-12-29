# Milky Moo: regras para agentes

Responda e escreva código, comentários e commits em português do Brasil.

## Projeto
- PWA de gestão de lojas. Site em `site/` (HTML e JavaScript puro). API em `worker/` (Cloudflare Worker + Firestore por REST).
- Sem framework, sem npm, sem etapa de build do site.
- Três apps: `site/gestao/`, `site/ponto/`, `site/compras/`.
- Leia também `CLAUDE.md` e `worker/MODELO-FIRESTORE.md`.

## Git
- Crie branches a partir da `main` atualizada. Nunca faça commit nem push na `main`: ela publica em produção.
- Pull requests têm destino `main`. Não faça merge.
- Nunca use `git push --force` nem `npx wrangler deploy`.

## Site
- `site/gestao/index.html` e `site/compras/index.html` são cópias. Faça toda mudança nos dois. As diferenças permitidas são títulos, manifesto, nome do app, redirecionamento de links antigos, `modoPublicoCompras` e `CHAVE_COMPRAS`.
- `site/estilos.css` é Tailwind já compilado. Use só classes que existem nele; o resto vai no bloco `<style>`.
- Todo dado em `innerHTML` passa por `escaparHtml()`.
- Chame a API por `servidor(...)` e mostre `res.error`.
- Mudou `site/`: aumente `VERSAO` em `site/sw.js`.
- Não altere `site/config.js`.

## API
- Edite `worker/src/`, nunca `worker/dist/`. Depois rode `python3 worker/construir.py` e inclua o `dist` no commit.
- `import` em uma linha só; nomes de topo únicos entre os módulos.
- Função de gerente começa com `exigirSessao`. Erro de regra usa `throw falha("mensagem")`.
- Grave com `banco.atualizarVarios`. A função de alteração pode rodar mais de uma vez.
- Função nova precisa entrar em `FUNCOES`, em `worker/src/api.js`.
- Rode todos os testes de `worker/test/`.

## Segurança
- O repositório é público. Nunca escreva segredos nem dados reais de pessoas.
- Não teste contra a API de produção. Não chame a rota `/importar`.
- CPF e PIN nunca vão para logs.
