// Ponte entre as telas e o Apps Script: imita google.script.run usando fetch.
// As telas continuam chamando google.script.run.withSuccessHandler(...).funcao(...) como antes.
(function () {
  var API = (window.MM_CONFIG && window.MM_CONFIG.API_URL) || "";
  var TEMPO_LIMITE_MS = 90000;

  // Endereço da pasta do site (usado para montar os links de login e de contagem)
  window.URL_SITE = location.origin + "/";

  function chamar(fn, args) {
    if (!API) return Promise.reject(new Error("O endereço da API ainda não foi configurado (arquivo config.js)."));
    var controle = typeof AbortController !== "undefined" ? new AbortController() : null;
    var relogio = controle ? setTimeout(function () { controle.abort(); }, TEMPO_LIMITE_MS) : null;
    // text/plain evita a verificação prévia (preflight) que o Apps Script não responde
    return fetch(API, {
      method: "POST",
      headers: { "Content-Type": "text/plain;charset=utf-8" },
      body: JSON.stringify({ fn: fn, args: args }),
      redirect: "follow",
      signal: controle ? controle.signal : undefined
    }).then(function (resp) {
      return resp.text();
    }).then(function (texto) {
      if (relogio) clearTimeout(relogio);
      var json;
      try { json = JSON.parse(texto); } catch (e) { throw new Error("Resposta inválida do servidor. Tente de novo."); }
      if (json && json.__erro) throw new Error(json.__erro);
      return json ? json.r : null;
    }, function (erro) {
      if (relogio) clearTimeout(relogio);
      throw new Error(erro && erro.name === "AbortError" ? "O servidor demorou demais para responder." : "Sem conexão com o servidor.");
    });
  }

  function criar(aoSucesso, aoFalhar) {
    return new Proxy({}, {
      get: function (_, nome) {
        if (nome === "withSuccessHandler") return function (f) { return criar(f, aoFalhar); };
        if (nome === "withFailureHandler") return function (f) { return criar(aoSucesso, f); };
        if (typeof nome !== "string") return undefined;
        return function () {
          var args = Array.prototype.slice.call(arguments);
          chamar(nome, args).then(function (r) {
            if (aoSucesso) aoSucesso(r);
          }, function (erro) {
            if (aoFalhar) aoFalhar(erro); else console.error(erro);
          });
        };
      }
    });
  }

  window.google = { script: { run: criar(null, null) } };

  // Service worker: deixa o app instalável e abrir mais rápido
  if ("serviceWorker" in navigator) {
    window.addEventListener("load", function () {
      navigator.serviceWorker.register("/sw.js").catch(function () {});
    });
  }
})();
