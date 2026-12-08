// Service worker do Milky Moo. Mude VERSAO para forçar todos os aparelhos a baixar tudo de novo.
var VERSAO = "mm-v11";
var CASCA = ["/gestao/", "/ponto/", "/compras/", "/estilos.css", "/config.js", "/api.js",
  "/manifest-gestao.webmanifest", "/manifest-ponto.webmanifest", "/manifest-compras.webmanifest", "/icons/icon-192.png", "/icons/icon-512.png"];
var CDNS = ["cdnjs.cloudflare.com", "cdn.jsdelivr.net"];

self.addEventListener("install", function (ev) {
  ev.waitUntil(caches.open(VERSAO).then(function (c) {
    return Promise.all(CASCA.map(function (u) { return c.add(u).catch(function () {}); }));
  }).then(function () { return self.skipWaiting(); }));
});

self.addEventListener("activate", function (ev) {
  ev.waitUntil(caches.keys().then(function (nomes) {
    return Promise.all(nomes.filter(function (n) { return n !== VERSAO; }).map(function (n) { return caches.delete(n); }));
  }).then(function () { return self.clients.claim(); }));
});

function guardar(req, resp) {
  if (resp && (resp.ok || resp.type === "opaque")) {
    var copia = resp.clone();
    caches.open(VERSAO).then(function (c) { c.put(req, copia); });
  }
  return resp;
}

self.addEventListener("fetch", function (ev) {
  var req = ev.request;
  if (req.method !== "GET") return;
  var url = new URL(req.url);

  // Ícones e bibliotecas de CDN: usa o guardado e atualiza por trás
  if (CDNS.indexOf(url.hostname) !== -1) {
    ev.respondWith(caches.match(req).then(function (guardado) {
      var rede = fetch(req).then(function (r) { return guardar(req, r); }).catch(function () { return guardado; });
      return guardado || rede;
    }));
    return;
  }

  if (url.origin !== self.location.origin) return;

  // Arquivos do próprio site: rede primeiro (sempre a versão nova); se a rede falhar ou demorar, o guardado
  ev.respondWith(new Promise(function (resolve) {
    var resolvido = false;
    var caminho = url.pathname;
    function doCache() {
      return caches.match(req, { ignoreSearch: true }).then(function (g) {
        if (g) return g;
        return caches.match(/^\/ponto/.test(caminho) ? "/ponto/" : /^\/compras/.test(caminho) ? "/compras/" : "/gestao/");
      });
    }
    var espera = setTimeout(function () {
      doCache().then(function (g) { if (g && !resolvido) { resolvido = true; resolve(g); } });
    }, 4000);
    fetch(req).then(function (r) {
      clearTimeout(espera);
      guardar(req, r);
      if (!resolvido) { resolvido = true; resolve(r); }
    }).catch(function () {
      clearTimeout(espera);
      doCache().then(function (g) { if (!resolvido) { resolvido = true; resolve(g || Response.error()); } });
    });
  }));
});
