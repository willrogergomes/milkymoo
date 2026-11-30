#!/usr/bin/env python3
"""Gera dist/worker.js (arquivo único para colar na Cloudflare) e dist/importar.html (página local da importação)."""
import os, re
RAIZ = os.path.dirname(os.path.abspath(__file__))
DIST = os.path.join(RAIZ, "dist"); os.makedirs(DIST, exist_ok=True)
def ler(c): return open(os.path.join(RAIZ, c), encoding="utf-8").read()
def sem_modulos(texto):
    texto = re.sub(r"^import .*?;\s*$", "", texto, flags=re.M)
    texto = re.sub(r"^export (?!default)", "", texto, flags=re.M)
    return texto
partes = [sem_modulos(ler("src/" + n)) for n in ["firestore.js", "seguranca.js", "tempo.js", "limites.js", "sessao.js", "util.js", "manutencao.js", "leitura.js", "cadastros.js", "acesso.js", "escalaPonto.js", "contas.js", "pedidos.js", "api.js", "rotaImportar.js", "index.js"]]
worker = "// Milky Moo - Worker (arquivo único gerado por construir.py). Não edite à mão.\n" + "\n".join(partes)
assert "import " not in re.sub(r"//.*", "", worker).replace("important", ""), "sobrou import"
open(os.path.join(DIST, "worker.js"), "w", encoding="utf-8").write(worker)

conversor = sem_modulos(ler("src/importacao.js"))
# a parte que grava direto no Firestore só existe no servidor de testes; a página usa o conversor puro
conversor = conversor[:conversor.index("// Grava os documentos no Firestore.")]
pagina = '''<!DOCTYPE html>
<html lang="pt-BR"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Importar dados - Milky Moo</title>
<style>
 body{font-family:system-ui,sans-serif;max-width:760px;margin:2rem auto;padding:0 1rem;color:#222}
 label{display:block;margin:.8rem 0 .2rem;font-weight:600} input[type=text],input[type=password]{width:100%;padding:.5rem;box-sizing:border-box}
 button{padding:.6rem 1.1rem;margin:.8rem .5rem 0 0;font-size:1rem;cursor:pointer} table{border-collapse:collapse;margin-top:1rem;width:100%}
 td,th{border:1px solid #ccc;padding:.3rem .5rem;text-align:left} .ok{color:#0a7d33} .ruim{color:#b00020;font-weight:700}
 pre{background:#f4f4f4;padding:.8rem;white-space:pre-wrap} .aviso{background:#fff4e5;border:1px solid #f0c27b;padding:.6rem;margin:.6rem 0}
</style></head><body>
<h1>Importar dados para o Firestore</h1>
<p class="aviso">O arquivo de exportação tem dados pessoais. Use esta página só no seu computador e apague o arquivo depois de importar.</p>
<label>Endereço do Worker (termina em .workers.dev)</label><input type="text" id="url" placeholder="https://nome.conta.workers.dev">
<label>Token de importação (o IMPORT_TOKEN do Worker)</label><input type="password" id="token">
<label>CHAVE_COMPRAS (propriedade do script original; mantém o link de contagem das lojas)</label><input type="text" id="chave">
<label>SEGREDO_HASH (propriedade do script original; só usado aqui no seu computador para proteger CPFs que ainda estejam em texto puro, nunca é enviado)</label><input type="password" id="segredo">
<label>Arquivo de exportação (.json)</label><input type="file" id="arquivo" accept=".json,application/json">
<label><input type="checkbox" id="forcar"> Substituir dados já importados (use só se tiver certeza)</label>
<button id="conferir">1. Conferir sem enviar</button><button id="importar">2. Importar</button>
<div id="saida"></div><pre id="log"></pre>
<script>
''' + conversor + '''
function log(t){document.getElementById('log').textContent += t + "\\n";}
async function carregar(){
  const f = document.getElementById('arquivo').files[0];
  if(!f) throw new Error("Escolha o arquivo de exportação.");
  const exp = JSON.parse(await f.text());
  return converterExportacao(exp, { chaveCompras: document.getElementById('chave').value.trim(), segredoHash: document.getElementById('segredo').value.trim() });
}
function mostrar(rel){
  let h = '<table><tr><th>Grupo</th><th>Planilha</th><th>Firestore</th><th></th></tr>';
  rel.conferencia.forEach(c => { h += '<tr><td>'+c.grupo+'</td><td>'+c.planilha+'</td><td>'+c.firestore+'</td><td class="'+(c.confere?'ok':'ruim')+'">'+(c.confere?'confere':'diferente')+'</td></tr>'; });
  h += '</table><p>Documentos a criar: '+rel.documentos+'</p>';
  if(rel.avisos.length) h += '<div class="aviso"><b>Avisos</b><ul>'+rel.avisos.map(a=>'<li>'+a.replace(/</g,'&lt;')+'</li>').join('')+'</ul></div>';
  document.getElementById('saida').innerHTML = h;
}
async function api(corpo){
  let base = document.getElementById('url').value.trim().replace(/\\/$/,''); if(!/^https?:\\/\\//.test(base)) base = 'https://' + base;
  const r = await fetch(base + '/importar', {
    method:'POST', headers:{'Content-Type':'text/plain;charset=utf-8','X-Import-Token':document.getElementById('token').value}, body: JSON.stringify(corpo)});
  const j = await r.json(); if(j.__erro) throw new Error(j.__erro); return j.r;
}
document.getElementById('conferir').onclick = async () => { try{ document.getElementById('log').textContent=''; const {relatorio}=await carregar(); mostrar(relatorio); log('Conferência feita. Nada foi enviado.'); }catch(e){log('ERRO: '+e.message);} };
document.getElementById('importar').onclick = async () => { try{
  document.getElementById('log').textContent='';
  const {docs, relatorio} = await carregar(); mostrar(relatorio);
  if(!document.getElementById('url').value || !document.getElementById('token').value) throw new Error("Preencha o endereço do Worker e o token.");
  const forcar = document.getElementById('forcar').checked;
  await api({acao:'iniciar', forcar}); log('Iniciado.');
  const caminhos = Object.keys(docs);
  for(let i=0;i<caminhos.length;i+=20){
    const lote = {}; caminhos.slice(i,i+20).forEach(c => lote[c]=docs[c]);
    await api({acao:'lote', docs:lote}); log('Enviados '+Math.min(i+20,caminhos.length)+' de '+caminhos.length+' documentos');
  }
  await api({acao:'concluir', documentos:caminhos.length, todosConferem: relatorio.conferencia.every(c=>c.confere)});
  log('Importação concluída.');
}catch(e){log('ERRO: '+e.message);} };
</script></body></html>'''
open(os.path.join(DIST, "importar.html"), "w", encoding="utf-8").write(pagina)
print("dist/ gerado")
