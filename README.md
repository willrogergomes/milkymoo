# Milky Moo
- `site/`: o site (gestão, ponto e contagem de estoque). Publicado como Worker com arquivos estáticos.
- `worker/`: a API (Worker `milkymoo-api`) e seus testes. O arquivo publicado é `worker/dist/worker.js`, gerado por `python3 worker/construir.py`.

Segredos (FIREBASE_CONTA, SEGREDO_HASH, SEGREDO_SESSAO, CHAVE_COMPRAS, IMPORT_TOKEN) ficam só no painel do Cloudflare. Nunca coloque no repositório.
