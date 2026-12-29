/*
 * Bolha do chat no site (spec 36, F2).
 *
 * O operador cola uma linha no site do cliente:
 *   <script src="https://<crm>/webchat.js?k=wck_..." async></script>
 * O script cria uma bolha no canto da tela e um iframe com a janela do chat
 * (`/chat/<chave>`, ver lib/channels/webchat/janela-html.ts). A origem do CRM sai do
 * próprio `src` do script, nunca de parâmetro. Não grava nada no site: sem cookie, sem
 * localStorage, sem <style> global. Sem avaliação de texto como código e sem HTML montado por
 * string.
 *
 * Rede: UMA requisição, e só ela. Um GET sem credencial a `/api/v1/webchat/bolha/<chave>`, na
 * origem do CRM, que devolve a aparência da bolha (frase, imagem e cor). O código colado no site
 * só leva a chave, o formato e a posição, e é assim que a bolha conhece o tema sem ninguém
 * trocar o código já colado. O script não põe nada da página no pedido: sem caminho, sem
 * referrer, sem cookie e sem dado do visitante. O que o NAVEGADOR manda por conta própria, como
 * em todo pedido entre origens, é o cabeçalho `Origin` (esquema e host do site, sem caminho) e
 * o endereço IP de quem visita. Se o pedido falhar, ou se a conexão não tiver tema, a bolha
 * fica como sempre foi: cinza, com "Chat".
 *
 * O que sai da PÁGINA para a janela do chat (o iframe, na origem do CRM, por `postMessage` com
 * destino fixo nessa origem): o endereço da página só com origem, caminho e os `utm_*` (sem
 * fragmento, sem userinfo e sem nenhum outro parâmetro), o referrer reduzido a origem + caminho,
 * os `utm_*`, os identificadores de clique de anúncio da URL (`gclid`, `gbraid`, `wbraid`,
 * `fbclid` e `msclkid`, inteiros ou nada, num campo separado e NUNCA dentro do endereço) e os
 * atributos que a própria página entregou por `window.__webchat.atributos` (ou
 * `window.__webchatAtributos`). Token, e-mail, cookie e demais parâmetros da URL não saem daqui.
 * A janela só usa isso na primeira mensagem do visitante.
 *
 * API da página (`window.__webchat`): `abrir()`, `fechar()`, `alternar()`, `atributos(obj)` e
 * `remover()`. Na primeira mensagem do visitante a bolha avisa a página: `dataLayer.push` com o
 * evento de `data-webchat-evento` (padrão `webchat_conversa_iniciada`) e o evento
 * `webchat:conversa-iniciada` em `window`.
 *
 * Escrito em JavaScript simples, sem módulo e sem build, porque é servido como arquivo
 * estático de public/ (como public/notify-sw.js e public/rastreio/v1.js).
 */
(function () {
  "use strict";

  var CHAVE = /^wck_[A-Za-z0-9_-]{1,64}$/;
  var NOMES_UTM = ["utm_source", "utm_medium", "utm_campaign", "utm_term", "utm_content"];
  var LIMITE_DO_VALOR = 200;
  var LIMITE_DO_BADGE = 99;
  var LARGURA_TELA_CHEIA = 480;
  var ROTA_DA_BOLHA = "/api/v1/webchat/bolha/";
  var COR_HEX = /^#[0-9a-fA-F]{6}$/;
  var LIMITE_DO_TEXTO_DA_BOLHA = 60;
  var LIMITE_DA_URL_DA_IMAGEM = 300;
  // O visual de sempre: é para ele que a bolha volta quando não há tema.
  var FUNDO_PADRAO = "#1f2937";
  var FRENTE_PADRAO = "#ffffff";
  // Janela com tema: o quadro do protótipo (396 por 660, cantos de 24) e tela cheia até 560 px.
  var LARGURA_TELA_CHEIA_DO_TEMA = 560;
  var SOMBRA_DO_QUADRO_COM_TEMA = "0 30px 70px -18px rgba(15, 23, 42, 0.55), 0 0 0 1px rgba(15, 23, 42, 0.06)";
  var SVG_NS = "http://www.w3.org/2000/svg";
  // O balão de conversa que o círculo da bolha mostra quando o tema não traz imagem.
  var ICONE_DE_CONVERSA = "M21 12a8 8 0 0 1-11.6 7.1L4 20l1-4.6A8 8 0 1 1 21 12z";
  // Identificadores de clique de anúncio lidos da URL. Identificador não é rótulo: passa INTEIRO
  // (até 512 caracteres, só o alfabeto seguro de URL) ou não passa. Cortado, ele continua
  // parecendo válido e não casa com clique nenhum (o mesmo teto de `fbclidInteiro`, no servidor).
  var NOMES_DE_CLIQUE = ["gclid", "gbraid", "wbraid", "fbclid", "msclkid"];
  var CLIQUE_VALIDO = /^[A-Za-z0-9._~-]{1,512}$/;
  // Atributos da página: chave curta em minúsculas, no máximo 15, valor de até 200 caracteres.
  var CHAVE_DE_ATRIBUTO = /^[a-z][a-z0-9_]{0,39}$/;
  var LIMITE_DE_ATRIBUTOS = 15;
  // Controles C0 (menos tab e quebra de linha), DEL, C1 e os de direção: saem do valor do atributo.
  var CARACTERES_PROIBIDOS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u202A-\u202E\u2066-\u2069]/g;
  // Nome do evento de conversão no dataLayer (`data-webchat-evento` no próprio script).
  var NOME_DE_EVENTO = /^[A-Za-z0-9_.:-]{1,60}$/;
  var EVENTO_PADRAO = "webchat_conversa_iniciada";
  var EVENTO_DA_JANELA = "webchat:conversa-iniciada";

  /** Origem (esquema + host + porta) do src do script. Só https, ou http em loopback. */
  function origemDoScript(src) {
    try {
      var url = new URL(src);
      var loopback = url.hostname === "localhost";
      if (url.protocol === "https:" || (url.protocol === "http:" && loopback)) return url.origin;
    } catch (erro) {
      // src que não é URL: não há origem
    }
    return null;
  }

  /** Chave do `?k=`, se bater o formato `wck_...`. Senão, null. */
  function chaveDoScript(src) {
    try {
      var chave = new URL(src).searchParams.get("k");
      return chave !== null && CHAVE.test(chave) ? chave : null;
    } catch (erro) {
      return null;
    }
  }

  /** Formato do `?f=`, se bater na lista fixa. Senão, null. */
  function formatoDoScript(src) {
    try {
      var f = new URL(src).searchParams.get("f");
      return f !== null && ["bolha", "painel", "embutido", "pagina"].indexOf(f) !== -1 ? f : null;
    } catch (erro) {
      return null;
    }
  }

  /** Função pura: devolve { autoAbrirSegundos, som } quando o dado é um `ajustes` válido. */
  function ajustesDaMensagem(dado) {
    if (!dado || typeof dado !== "object") return null;
    if (dado.tipo !== "ajustes") return null;
    var segundos = dado.autoAbrirSegundos;
    var som = dado.som;
    if (typeof segundos !== "number" || segundos % 1 !== 0 || segundos < 0 || segundos > 120) return null;
    if (typeof som !== "boolean") return null;
    return { autoAbrirSegundos: segundos, som: som };
  }

  /** URL de imagem aceita na bolha: texto de até 300 caracteres que é uma URL https. Senão, null. */
  function imagemHttps(valor) {
    if (typeof valor !== "string" || valor === "" || valor.length > LIMITE_DA_URL_DA_IMAGEM) return null;
    try {
      return new URL(valor).protocol === "https:" ? valor : null;
    } catch (erro) {
      return null;
    }
  }

  /**
   * Função pura: a aparência da bolha lida da resposta de `/api/v1/webchat/bolha/<chave>`.
   * Cada campo é conferido de novo aqui (o servidor já conferiu ao gravar): frase de 1 a 60
   * caracteres, imagem só https, cor só `#rrggbb`. Campo fora da régua é ignorado, sem derrubar
   * os outros. Sem nenhum campo válido, null: a bolha fica como está.
   */
  function aparenciaDaResposta(corpo) {
    var dados = corpo && typeof corpo === "object" ? corpo.data : null;
    if (!dados || typeof dados !== "object") return null;
    var texto = typeof dados.texto === "string" ? dados.texto.trim() : "";
    if (texto.length > LIMITE_DO_TEXTO_DA_BOLHA) texto = "";
    var imagem = imagemHttps(dados.imagem_url);
    var cor = typeof dados.cor === "string" && COR_HEX.test(dados.cor) ? dados.cor : null;
    var corTexto =
      cor !== null && typeof dados.cor_texto === "string" && COR_HEX.test(dados.cor_texto)
        ? dados.cor_texto
        : null;
    // A janela tem tema? Só o sim ou não: é o que deixa o quadro abrir já no tamanho do tema.
    var janelaComTema = dados.janela_com_tema === true;
    if (texto === "" && imagem === null && cor === null && !janelaComTema) return null;
    return {
      texto: texto === "" ? null : texto,
      imagem: imagem,
      cor: cor,
      corTexto: corTexto,
      janelaComTema: janelaComTema,
    };
  }

  /** Clareia uma cor `#rrggbb` na direção do branco: `quanto` 0 devolve a cor, 1 devolve branco. */
  function clarear(cor, quanto) {
    var saida = "#";
    for (var i = 0; i < 3; i++) {
      var canal = parseInt(cor.slice(1 + i * 2, 3 + i * 2), 16);
      var novo = Math.round(canal + (255 - canal) * quanto).toString(16);
      saida += novo.length < 2 ? "0" + novo : novo;
    }
    return saida;
  }

  /** O visitante pediu menos movimento? Sem `matchMedia`, não. */
  function movimentoReduzido() {
    try {
      return !!(window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches);
    } catch (erro) {
      return false;
    }
  }

  /** Posição do `?p=`, se bater na lista fixa. Senão, null. */
  function posicaoDoScript(src) {
    try {
      var p = new URL(src).searchParams.get("p");
      return p !== null && ["direita", "esquerda"].indexOf(p) !== -1 ? p : null;
    } catch (erro) {
      return null;
    }
  }

  /**
   * Referrer reduzido a origem + caminho: sem query e sem fragmento, cortado em 200 caracteres.
   * Não é URL http(s) válida: string vazia.
   */
  function referrerLimpo(ref) {
    if (typeof ref !== "string" || ref === "") return "";
    try {
      var url = new URL(ref);
      if (url.protocol !== "http:" && url.protocol !== "https:") return "";
      return (url.origin + url.pathname).slice(0, LIMITE_DO_VALOR);
    } catch (erro) {
      return "";
    }
  }

  /**
   * O que vai ao iframe: `href` sem fragmento e sem parâmetro que não seja utm_*,
   * `referrer` reduzido a origem + caminho, os `utm_*` (aparados e cortados em 200 caracteres) e,
   * separados em `cliques`, os identificadores de clique de anúncio (aparados, inteiros ou nada).
   * Os cliques NÃO entram no `href`. Token, e-mail e demais parâmetros do site não saem daqui.
   */
  function montarContexto(loc, doc) {
    var url = new URL(loc.href);
    var utm = {};
    NOMES_UTM.forEach(function (nome) {
      if (!url.searchParams.has(nome)) return;
      var valor = (url.searchParams.get(nome) || "").trim().slice(0, LIMITE_DO_VALOR);
      if (valor) utm[nome] = valor;
    });
    var cliques = {};
    NOMES_DE_CLIQUE.forEach(function (nome) {
      if (!url.searchParams.has(nome)) return;
      var valor = (url.searchParams.get(nome) || "").trim();
      if (CLIQUE_VALIDO.test(valor)) cliques[nome] = valor;
    });

    // Origem + caminho, sem userinfo (user:pass@) e sem fragmento; na query, só os utm_*.
    var base = url.protocol + "//" + url.host + url.pathname;
    var manter = new URLSearchParams();
    NOMES_UTM.forEach(function (nome) {
      if (Object.prototype.hasOwnProperty.call(utm, nome)) manter.set(nome, utm[nome]);
    });
    var consulta = manter.toString();

    return {
      href: consulta ? base + "?" + consulta : base,
      referrer: referrerLimpo(doc ? doc.referrer : ""),
      utm: utm,
      cliques: cliques,
    };
  }

  /**
   * Função pura: o valor de um atributo da página, pronto para ir ao iframe, ou null quando não
   * serve. Texto, número finito ou booleano, convertido para texto, sem caractere de controle,
   * aparado e cortado em 200 caracteres. Texto vazio devolve "" (é o pedido de remover a chave).
   */
  function valorDeAtributo(valor) {
    var texto;
    if (typeof valor === "string") texto = valor;
    else if (typeof valor === "number" && isFinite(valor)) texto = String(valor);
    else if (typeof valor === "boolean") texto = valor ? "true" : "false";
    else return null;
    return texto.replace(CARACTERES_PROIBIDOS, "").trim().slice(0, LIMITE_DO_VALOR);
  }

  /**
   * Função pura: os atributos de `atuais` com os de `novos` por cima, num objeto novo. Chave fora
   * de `^[a-z][a-z0-9_]{0,39}$` ou valor que não serve é ignorado em silêncio; valor vazio remove
   * a chave; chave nova além da 15ª é ignorada. `atuais` não muda.
   */
  function mesclarAtributos(atuais, novos) {
    var saida = {};
    var base = atuais && typeof atuais === "object" ? atuais : {};
    Object.keys(base).forEach(function (chave) {
      saida[chave] = base[chave];
    });
    if (!novos || typeof novos !== "object" || Array.isArray(novos)) return saida;
    Object.keys(novos).forEach(function (chave) {
      if (!CHAVE_DE_ATRIBUTO.test(chave)) return;
      var valor = valorDeAtributo(novos[chave]);
      if (valor === null) return;
      var existe = Object.prototype.hasOwnProperty.call(saida, chave);
      if (valor === "") {
        if (existe) delete saida[chave];
        return;
      }
      if (!existe && Object.keys(saida).length >= LIMITE_DE_ATRIBUTOS) return;
      saida[chave] = valor;
    });
    return saida;
  }

  /** Função pura: o nome do evento de conversão, se bater `^[A-Za-z0-9_.:-]{1,60}$`; senão, o padrão. */
  function nomeDoEvento(bruto) {
    return typeof bruto === "string" && NOME_DE_EVENTO.test(bruto) ? bruto : EVENTO_PADRAO;
  }

  /** Só aceita a mensagem que vem da origem do CRM E da janela do iframe desta bolha. */
  function aceitarMensagem(evento, origemDoCrm, iframe) {
    if (!evento || !iframe || !origemDoCrm || origemDoCrm === "null") return false;
    if (evento.origin !== origemDoCrm) return false;
    if (!iframe.contentWindow) return false;
    return evento.source === iframe.contentWindow;
  }

  function estilo(elemento, regras) {
    Object.keys(regras).forEach(function (nome) {
      elemento.style[nome] = regras[nome];
    });
  }

  /** `src` do script que está rodando: o `currentScript`, ou o último `<script>` com `/webchat.js`. */
  function srcDoProprioScript() {
    if (document.currentScript && document.currentScript.src) return document.currentScript.src;
    var scripts = document.querySelectorAll("script[src]");
    var achado = null;
    for (var i = 0; i < scripts.length; i++) {
      if (/\/webchat\.js(\?|$)/.test(scripts[i].src)) achado = scripts[i].src;
    }
    return achado;
  }

  /** Seletor do elemento alvo do formato `embutido`, lido de `data-webchat-alvo` no próprio script. */
  function alvoDoScript(src) {
    try {
      var scripts = document.querySelectorAll("script[src]");
      for (var i = 0; i < scripts.length; i++) {
        if (/\/webchat\.js(\?|$)/.test(scripts[i].src)) {
          var alvo = scripts[i].getAttribute("data-webchat-alvo");
          if (typeof alvo === "string" && alvo !== "") return alvo;
        }
      }
    } catch (erro) {
      // ignora
    }
    return null;
  }

  /** Nome do evento de conversão, lido de `data-webchat-evento` no próprio script (padrão quando falta ou é inválido). */
  function eventoDoScript() {
    try {
      var scripts = document.querySelectorAll("script[src]");
      for (var i = 0; i < scripts.length; i++) {
        if (/\/webchat\.js(\?|$)/.test(scripts[i].src)) {
          var evento = scripts[i].getAttribute("data-webchat-evento");
          if (typeof evento === "string" && evento !== "") return nomeDoEvento(evento);
        }
      }
    } catch (erro) {
      // ignora
    }
    return EVENTO_PADRAO;
  }

  /**
   * Avisa a página que a conversa começou: `dataLayer.push({ event })` (o Gerenciador de Tags lê
   * daí) e o evento `webchat:conversa-iniciada` em `window`. Cada um no seu `try`: um dataLayer
   * estranho da página não impede o outro aviso, e nada aqui lança.
   */
  function avisarConversaIniciada(nome) {
    try {
      window.dataLayer = window.dataLayer || [];
      window.dataLayer.push({ event: nome });
    } catch (erro) {
      // dataLayer da página sem push: segue para o evento
    }
    try {
      window.dispatchEvent(new CustomEvent(EVENTO_DA_JANELA));
    } catch (erro) {
      // navegador sem CustomEvent: nada a fazer
    }
  }

  // Widget vivo: o que `remover()` desmonta. null quando não há nada montado.
  var instancia = null;
  // Atributos que a página entregou. Vivem fora da montagem: `remover()` não os perde.
  var atributosDaPagina = {};
  // A conversão é avisada no máximo uma vez por carregamento do script, mesmo que a janela avise
  // de novo (a janela já avisa uma vez por carga, e o servidor só confirma a primeira mensagem).
  var conversaIniciadaAvisada = false;

  /** `window.__webchat.atributos(obj)`: acrescenta, troca ou (com valor vazio) remove atributos. */
  function definirAtributos(novos) {
    var antes = JSON.stringify(atributosDaPagina);
    atributosDaPagina = mesclarAtributos(atributosDaPagina, novos);
    if (instancia && JSON.stringify(atributosDaPagina) !== antes) instancia.enviarContexto();
  }

  /** `abrir()`, `fechar()` e `alternar()`: sem widget montado, não fazem nada e não lançam. */
  function abrir() {
    if (instancia) instancia.abrir();
  }
  function fechar() {
    if (instancia) instancia.fechar();
  }
  function alternar() {
    if (instancia) instancia.alternar();
  }

  /**
   * Desmonta o widget montado: tira o iframe e a bolha do DOM, remove os listeners de
   * `window` e de `document` que esta montagem instalou, cancela o auto-abrir e zera
   * `window.__webchatMontado`, para `montar()` poder rodar de novo.
   * Idempotente: chamar duas vezes, ou antes de montar, não lança e não deixa referência.
   */
  function remover() {
    var viva = instancia;
    if (!viva) return;
    instancia = null;
    viva.desmontar();
  }

  function montar() {
    if (typeof window === "undefined" || typeof document === "undefined") return;
    if (window.__webchatMontado) return;
    // Script no <head> sem defer: o corpo ainda não existe. Espera o DOM ficar pronto.
    if (!document.body && document.readyState === "loading") {
      document.addEventListener("DOMContentLoaded", montar, { once: true });
      return;
    }

    var src = srcDoProprioScript();
    if (!src) return;
    var origem = origemDoScript(src);
    var chave = chaveDoScript(src);
    var formato = formatoDoScript(src);
    var posicao = posicaoDoScript(src);
    var alvo = alvoDoScript(src);
    var eventoDeConversao = eventoDoScript();
    if (!origem || !chave) return;

    window.__webchatMontado = true;

    var aberto = false;
    var naoLidas = 0;
    var ajustesAgendado = false; // auto-abrir agendado no máximo uma vez
    var visitanteMexeu = false; // o visitante abriu ou fechou a bolha manualmente
    var visitanteInteragiu = false; // o visitante interagiu com a página (pointerdown/keydown)
    var contextoDoBip = null; // um AudioContext só por janela: o navegador limita quantos podem existir
    var somAtual = false; // valor de `som` do último `ajustes` válido
    var autoAbrirId = null; // timer do auto-abrir agendado, para poder cancelar na remoção
    var montada = true; // falso depois de desmontar: a aparência que chegar atrasada não é aplicada
    var fraseDaBolha = null; // a frase do tema, quando há: entra também no nome acessível do botão
    var janelaComTema = false; // a janela tem tema (dito pela rota da bolha ou pela própria janela)
    var lancador = null; // a bolha do tema: frase, círculo e o que troca ao abrir e fechar
    var flutuacao = null; // a animação de flutuar do círculo, para parar ao abrir e ao desmontar
    var aberturaId = null; // timer da abertura suave, para poder cancelar na remoção

    // Listeners de `window` e `document` desta montagem, para removê-los em `remover()`.
    var ouvintes = [];
    function ouvir(alvo, tipo, funcao) {
      alvo.addEventListener(tipo, funcao);
      ouvintes.push({ alvo: alvo, tipo: tipo, funcao: funcao });
    }
    function desouvir() {
      for (var i = 0; i < ouvintes.length; i++) {
        ouvintes[i].alvo.removeEventListener(ouvintes[i].tipo, ouvintes[i].funcao);
      }
      ouvintes.length = 0;
    }

    // Iframe: a janela do chat. Começa escondido e só ganha tamanho ao abrir.
    var iframe = document.createElement("iframe");
    iframe.title = "Chat de atendimento";
    iframe.setAttribute("data-webchat", "iframe");
    iframe.setAttribute("src", origem + "/chat/" + chave);
    iframe.setAttribute("allow", "");
    iframe.setAttribute("loading", "lazy");
    iframe.setAttribute("referrerpolicy", "strict-origin-when-cross-origin");
    iframe.setAttribute(
      "sandbox",
      "allow-scripts allow-same-origin allow-forms allow-popups allow-popups-to-escape-sandbox",
    );
    estilo(iframe, {
      position: "fixed",
      border: "0",
      borderRadius: "12px",
      boxShadow: "0 12px 40px rgba(0, 0, 0, 0.25)",
      background: "#ffffff",
      zIndex: "2147483001",
      display: "none",
    });

    // Bolha: o botão fixo no canto. Mantém o contorno de foco do navegador.
    var bolha = document.createElement("button");
    bolha.type = "button";
    bolha.setAttribute("data-webchat", "bolha");
    bolha.setAttribute("aria-label", "Abrir chat");
    bolha.setAttribute("aria-expanded", "false");
    bolha.textContent = "Chat";
    // O nó de texto do rótulo: é ele que o tema troca, sem refazer o botão.
    var rotulo = bolha.firstChild;
    estilo(bolha, {
      position: "fixed",
      [posicao === "esquerda" ? "left" : "right"]: "20px",
      bottom: "20px",
      zIndex: "2147483000",
      height: "48px",
      padding: "0 18px",
      border: "0",
      borderRadius: "24px",
      background: "#1f2937",
      color: "#ffffff",
      font: "600 14px system-ui, -apple-system, Segoe UI, sans-serif",
      cursor: "pointer",
      boxShadow: "0 6px 20px rgba(0, 0, 0, 0.25)",
    });
    bolha.addEventListener("focus", function () {
      bolha.style.outline = "3px solid #93c5fd";
      bolha.style.outlineOffset = "2px";
    });
    bolha.addEventListener("blur", function () {
      bolha.style.outline = "";
      bolha.style.outlineOffset = "";
    });

    // Contador de não lidas, mostrado só com a bolha fechada.
    var badge = document.createElement("span");
    badge.setAttribute("aria-hidden", "true");
    estilo(badge, {
      position: "absolute",
      top: "-6px",
      right: "-6px",
      minWidth: "20px",
      height: "20px",
      padding: "0 6px",
      borderRadius: "10px",
      background: "#dc2626",
      color: "#ffffff",
      font: "700 12px system-ui, -apple-system, Segoe UI, sans-serif",
      lineHeight: "20px",
      textAlign: "center",
      display: "none",
    });
    bolha.appendChild(badge);

    // Só o tamanho e a visibilidade do iframe mudam ao abrir e fechar.
    function aplicarTamanho() {
      // No formato embutido o iframe fica dentro do elemento alvo: nunca fixo, sem sombra.
      if (formato === "embutido") {
        estilo(iframe, {
          position: "static",
          top: "auto",
          left: "auto",
          right: "auto",
          bottom: "auto",
          width: "100%",
          height: "600px",
          maxHeight: "none",
          borderRadius: "12px",
          boxShadow: "none",
        });
        return;
      }

      var telaCheia = window.innerWidth <= (janelaComTema ? LARGURA_TELA_CHEIA_DO_TEMA : LARGURA_TELA_CHEIA);
      if (formato === "painel" && aberto) {
        if (telaCheia) {
          estilo(iframe, {
            top: "0",
            left: "0",
            right: "0",
            bottom: "0",
            width: "100%",
            height: "100%",
            maxHeight: "none",
            borderRadius: "0",
          });
        } else {
          estilo(iframe, {
            top: "0",
            bottom: "0",
            height: "100vh",
            width: "380px",
            maxHeight: "none",
            borderRadius: "0",
            left: posicao === "esquerda" ? "0" : "auto",
            right: posicao === "esquerda" ? "auto" : "0",
          });
        }
      } else if (telaCheia) {
        estilo(iframe, {
          top: "0",
          left: "0",
          right: "0",
          bottom: "0",
          width: "100%",
          height: "100%",
          maxHeight: "none",
          borderRadius: "0",
        });
      } else if (janelaComTema) {
        // O quadro do tema: mais largo e mais alto, cantos de 24 e sombra forte.
        estilo(iframe, {
          top: "auto",
          left: posicao === "esquerda" ? "22px" : "auto",
          right: posicao === "esquerda" ? "auto" : "22px",
          bottom: lancador ? "98px" : "88px",
          width: "396px",
          height: "660px",
          maxHeight: "calc(100vh - 120px)",
          borderRadius: "24px",
          boxShadow: SOMBRA_DO_QUADRO_COM_TEMA,
        });
      } else {
        estilo(iframe, {
          top: "auto",
          left: posicao === "esquerda" ? "20px" : "auto",
          right: posicao === "esquerda" ? "auto" : "20px",
          bottom: "88px",
          width: "380px",
          height: "600px",
          maxHeight: "calc(100vh - 110px)",
          borderRadius: "12px",
        });
      }
    }

    // Abertura suave do quadro, só quando a janela tem tema. Com "reduzir movimento", o quadro
    // aparece de uma vez, como sempre apareceu.
    function suavizarAbertura() {
      if (!janelaComTema || formato === "embutido" || movimentoReduzido()) return;
      // Cresce a partir do canto da bolha, com um leve passar do ponto no fim.
      estilo(iframe, {
        transition: "none",
        opacity: "0",
        transform: "translateY(18px) scale(0.94)",
        transformOrigin: posicao === "esquerda" ? "0 100%" : "100% 100%",
      });
      if (aberturaId !== null) clearTimeout(aberturaId);
      aberturaId = setTimeout(function () {
        aberturaId = null;
        estilo(iframe, {
          transition: "transform 0.28s cubic-bezier(0.2, 0.9, 0.3, 1.2), opacity 0.2s ease",
          opacity: "1",
          transform: "none",
        });
      }, 20);
    }

    function atualizar() {
      iframe.style.display = aberto || formato === "embutido" ? "block" : "none";
      bolha.setAttribute("aria-expanded", aberto ? "true" : "false");
      // Com frase visível, o nome acessível a inclui: quem usa leitor de tela ou comando de voz
      // encontra o botão pelo que está escrito nele.
      bolha.setAttribute(
        "aria-label",
        (aberto ? "Fechar chat" : "Abrir chat") + (fraseDaBolha ? ": " + fraseDaBolha : ""),
      );
      badge.textContent = String(naoLidas);
      badge.style.display = !aberto && formato !== "embutido" && naoLidas > 0 ? "block" : "none";
      aplicarTamanho();
      if (lancador) lancador.refletir();
    }

    // Entrada suave do que o tema acrescenta. Com "reduzir movimento", aparece de uma vez.
    function surgir(elemento) {
      if (movimentoReduzido()) return;
      elemento.style.opacity = "0";
      elemento.style.transition = "opacity 0.25s ease";
      setTimeout(function () {
        elemento.style.opacity = "1";
      }, 20);
    }

    function pararFlutuacao() {
      if (!flutuacao) return;
      try {
        flutuacao.cancel();
      } catch (erro) {
        // animação já encerrada: nada a parar
      }
      flutuacao = null;
    }

    /**
     * A bolha do tema: a frase numa pílula branca e, na ponta, um círculo com o gradiente da cor
     * da bolha e borda branca. Com imagem, ela fica ancorada embaixo e "sai" do círculo por cima
     * (pensado para mascote de fundo transparente); sem imagem, o círculo mostra um balão de
     * conversa. O contador de não lidas vai sobre o círculo. Aberta, a bolha vira um botão
     * redondo com "×" na cor da bolha, sem frase.
     *
     * Tudo por nó de DOM e estilo embutido (este script não põe <style> no site). A flutuação é
     * animação do script, e não entra para quem pediu menos movimento.
     */
    function montarLancador(a, imagem) {
      var cor = a.cor || FUNDO_PADRAO;
      var frente = a.cor ? a.corTexto || FRENTE_PADRAO : FRENTE_PADRAO;
      var aEsquerda = posicao === "esquerda";
      fraseDaBolha = a.texto;
      rotulo.nodeValue = "";
      estilo(bolha, {
        display: "flex",
        // O DOM é [frase][círculo]: à direita o círculo fica na ponta; à esquerda, inverte.
        flexDirection: aEsquerda ? "row-reverse" : "row",
        alignItems: "center",
        gap: "0",
        height: "auto",
        minHeight: "0",
        maxWidth: "none",
        padding: "0",
        border: "0",
        borderRadius: "0",
        background: "none",
        boxShadow: "none",
        color: frente,
        lineHeight: "1.3",
        whiteSpace: "normal",
        filter: "drop-shadow(0 12px 22px rgba(15, 23, 42, 0.32))",
        bottom: "22px",
      });
      bolha.style[aEsquerda ? "left" : "right"] = "22px";

      var frase = null;
      if (a.texto) {
        frase = document.createElement("span");
        frase.setAttribute("data-webchat", "frase");
        frase.textContent = a.texto;
        estilo(frase, {
          display: "block",
          maxWidth: "min(340px, calc(100vw - 110px))",
          // O lado que fica debaixo do círculo leva mais folga: a frase não some atrás dele.
          padding: aEsquerda ? "13px 19px 13px 42px" : "13px 42px 13px 19px",
          borderRadius: "26px",
          background: "#ffffff",
          color: "#15203b",
          font: "500 14.5px system-ui, -apple-system, Segoe UI, sans-serif",
          lineHeight: "1.3",
          textAlign: "left",
        });
        frase.style[aEsquerda ? "marginLeft" : "marginRight"] = "-32px";
        bolha.appendChild(frase);
        surgir(frase);
      }

      var circulo = document.createElement("span");
      circulo.setAttribute("data-webchat", "circulo");
      estilo(circulo, {
        position: "relative",
        display: "block",
        flex: "none",
        width: "76px",
        height: "76px",
        boxSizing: "border-box",
        border: "4px solid #ffffff",
        borderRadius: "50%",
        background: "linear-gradient(145deg, " + clarear(cor, 0.35) + ", " + cor + ")",
      });

      var icone = null;
      if (imagem) {
        estilo(imagem, {
          display: "block",
          position: "absolute",
          left: "-2px",
          bottom: "0",
          width: "calc(100% + 4px)",
          height: "calc(100% + 6px)",
          maxWidth: "none",
          objectFit: "contain",
          objectPosition: "center bottom",
          borderRadius: "0 0 40px 40px",
        });
        circulo.appendChild(imagem);
      } else {
        icone = document.createElementNS(SVG_NS, "svg");
        icone.setAttribute("viewBox", "0 0 24 24");
        icone.setAttribute("aria-hidden", "true");
        icone.setAttribute("focusable", "false");
        icone.setAttribute("fill", "none");
        icone.setAttribute("stroke", "currentColor");
        icone.setAttribute("stroke-width", "2");
        icone.setAttribute("stroke-linecap", "round");
        icone.setAttribute("stroke-linejoin", "round");
        var traco = document.createElementNS(SVG_NS, "path");
        traco.setAttribute("d", ICONE_DE_CONVERSA);
        icone.appendChild(traco);
        estilo(icone, { position: "absolute", left: "50%", top: "50%", width: "30px", height: "30px", margin: "-15px 0 0 -15px" });
        circulo.appendChild(icone);
      }

      // O "×" de quando a bolha está aberta. Decorativo: o nome do botão é o aria-label.
      var xis = document.createElement("span");
      xis.setAttribute("data-webchat", "fechar");
      xis.setAttribute("aria-hidden", "true");
      xis.textContent = "×";
      estilo(xis, {
        display: "none",
        position: "absolute",
        left: "0",
        top: "0",
        width: "100%",
        height: "100%",
        font: "400 32px/50px system-ui, -apple-system, Segoe UI, sans-serif",
        textAlign: "center",
        color: frente,
      });
      circulo.appendChild(xis);

      // O contador de não lidas passa para cima do círculo.
      badge.setAttribute("data-webchat", "contador");
      estilo(badge, {
        top: "-4px",
        right: "-4px",
        minWidth: "22px",
        height: "22px",
        padding: "0 5px",
        boxSizing: "border-box",
        border: "2px solid #ffffff",
        borderRadius: "11px",
        background: "#ff3b5c",
        font: "700 11.5px system-ui, -apple-system, Segoe UI, sans-serif",
        lineHeight: "18px",
      });
      circulo.appendChild(badge);
      bolha.appendChild(circulo);
      surgir(circulo);

      function flutuar() {
        if (flutuacao || movimentoReduzido() || typeof circulo.animate !== "function") return;
        flutuacao = circulo.animate(
          [{ transform: "translateY(0)" }, { transform: "translateY(-6px)" }, { transform: "translateY(0)" }],
          { duration: 3600, iterations: Infinity, easing: "ease-in-out" },
        );
      }

      lancador = {
        // Acompanha o abrir e fechar: fechada, frase e círculo grande; aberta, o "×" num círculo menor.
        refletir: function () {
          if (frase) frase.style.display = aberto ? "none" : "block";
          estilo(circulo, {
            width: aberto ? "60px" : "76px",
            height: aberto ? "60px" : "76px",
            background: aberto ? cor : "linear-gradient(145deg, " + clarear(cor, 0.35) + ", " + cor + ")",
          });
          if (imagem) imagem.style.display = aberto ? "none" : "block";
          if (icone) icone.style.display = aberto ? "none" : "block";
          xis.style.display = aberto ? "block" : "none";
          if (aberto) pararFlutuacao();
          else flutuar();
        },
      };
      atualizar();
    }

    // Aplica a aparência que a rota devolveu. A imagem vem de terceiro: entra como <img>, sem
    // referrer e decorativa (alt vazio; o nome do botão é o aria-label). Só troca a bolha depois
    // de a imagem carregar; se ela falhar, vale a bolha do tema sem imagem.
    function aplicarAparencia(a) {
      if (!a.imagem) {
        montarLancador(a, null);
        return;
      }
      var imagem = document.createElement("img");
      imagem.alt = "";
      imagem.setAttribute("data-webchat", "imagem");
      imagem.setAttribute("referrerpolicy", "no-referrer");
      imagem.setAttribute("decoding", "async");
      imagem.setAttribute("draggable", "false");
      estilo(imagem, { display: "none" });
      var decidido = false;
      imagem.addEventListener("load", function () {
        if (decidido || !montada) return;
        decidido = true;
        montarLancador(a, imagem);
      });
      imagem.addEventListener("error", function () {
        if (decidido || !montada) return;
        decidido = true;
        if (imagem.parentNode) imagem.parentNode.removeChild(imagem);
        montarLancador(a, null);
      });
      bolha.appendChild(imagem);
      imagem.setAttribute("src", a.imagem);
    }

    // A única requisição deste script: a aparência da bolha. GET sem credencial e sem referrer,
    // à origem do CRM. Qualquer falha (rede, 404, 429, resposta estranha) deixa a bolha como está.
    function pedirAparencia() {
      if (typeof window.fetch !== "function") return;
      var pedido;
      try {
        pedido = window.fetch(origem + ROTA_DA_BOLHA + chave, {
          method: "GET",
          mode: "cors",
          credentials: "omit",
          referrerPolicy: "no-referrer",
        });
      } catch (erro) {
        return;
      }
      if (!pedido || typeof pedido.then !== "function") return;
      pedido
        .then(function (resposta) {
          return resposta && resposta.ok === true ? resposta.json() : null;
        })
        .then(function (corpo) {
          if (!montada) return;
          var aparencia = aparenciaDaResposta(corpo);
          if (!aparencia) return;
          if (aparencia.janelaComTema) janelaComTema = true;
          if (aparencia.texto || aparencia.imagem || aparencia.cor) aplicarAparencia(aparencia);
          else aplicarTamanho();
        })
        .catch(function () {
          // Sem aparência: a bolha de sempre.
        });
    }

    // Contexto da página: enviado ao iframe quando ele carrega e quando ele pede.
    // O destino é a origem do CRM, nunca "*".
    function enviarContexto() {
      if (!iframe.contentWindow) return;
      var contexto = montarContexto(window.location, document);
      iframe.contentWindow.postMessage(
        {
          tipo: "contexto",
          href: contexto.href,
          referrer: contexto.referrer,
          utm: contexto.utm,
          cliques: contexto.cliques,
          atributos: mesclarAtributos(atributosDaPagina, null),
        },
        origem,
      );
    }

    // Abrir leva o foco ao iframe; fechar devolve o foco à bolha.
    function abrirOuFechar(abrir) {
      aberto = abrir;
      visitanteMexeu = true;
      if (abrir) naoLidas = 0;
      atualizar();
      if (abrir) suavizarAbertura();
      if (aberto) iframe.focus();
      else bolha.focus();
    }

    function abrirPagina() {
      window.open(origem + "/chat/" + chave, "_blank", "noopener,noreferrer");
    }

    bolha.addEventListener("click", function () {
      if (formato === "pagina") {
        abrirPagina();
        return;
      }
      abrirOuFechar(!aberto);
    });

    // Esc no documento do site fecha o painel quando ele está aberto (não no embutido, que é sempre visível).
    ouvir(document, "keydown", function (evento) {
      if (evento.key === "Escape" && aberto && formato !== "embutido") abrirOuFechar(false);
    });

    // O visitante interagiu com a página: necessário para o som tocar.
    ouvir(document, "pointerdown", function () {
      visitanteInteragiu = true;
    });
    ouvir(document, "keydown", function () {
      visitanteInteragiu = true;
    });

    iframe.addEventListener("load", enviarContexto);

    ouvir(window, "message", function (evento) {
      if (!aceitarMensagem(evento, origem, iframe)) return;
      var dado = evento.data;
      if (!dado || typeof dado !== "object") return;

      if (dado.tipo === "pronto") {
        enviarContexto();
      } else if (dado.tipo === "fechar") {
        // Em `embutido` o botão × / a mensagem `fechar` da janela é ignorada.
        if (formato === "embutido") return;
        if (aberto) abrirOuFechar(false);
      } else if (
        dado.tipo === "nao-lidas" &&
        typeof dado.n === "number" &&
        dado.n % 1 === 0 &&
        dado.n >= 0 &&
        dado.n <= LIMITE_DO_BADGE
      ) {
        naoLidas = dado.n;
        atualizar();
      } else if (dado.tipo === "ajustes") {
        var a = ajustesDaMensagem(dado);
        if (!a || ajustesAgendado) return;
        somAtual = a.som;
        ajustesAgendado = true;
        if (a.autoAbrirSegundos > 0 && (formato === "bolha" || formato === "painel")) {
          autoAbrirId = setTimeout(function () {
            autoAbrirId = null;
            if (!aberto && !visitanteMexeu) {
              aberto = true;
              naoLidas = 0;
              atualizar();
              suavizarAbertura();
            }
          }, a.autoAbrirSegundos * 1000);
        }
      } else if (dado.tipo === "conversa-iniciada") {
        // Primeira mensagem do visitante (a janela só avisa quando o servidor confirma que é a
        // primeira da conversa). Uma vez por carregamento da página, no máximo.
        if (conversaIniciadaAvisada) return;
        conversaIniciadaAvisada = true;
        avisarConversaIniciada(eventoDeConversao);
      } else if (dado.tipo === "tema") {
        // A janela tem tema (só o aviso importa; a mensagem não traz dado nenhum).
        janelaComTema = true;
        aplicarTamanho();
      } else if (dado.tipo === "resposta") {
        var visivel = aberto || formato === "embutido";
        if (!visivel) {
          naoLidas = Math.min(naoLidas + 1, LIMITE_DO_BADGE);
          atualizar();
        }
        if (formato !== "embutido" && somAtual && visitanteInteragiu) {
          contextoDoBip = tocarBip(contextoDoBip);
        }
      }
    });

    ouvir(window, "resize", aplicarTamanho);

    // Desmontagem: some com o que está na tela, com os listeners desta montagem e com o
    // auto-abrir agendado. Não mexe em nada que a página tenha posto no DOM.
    function desmontar() {
      montada = false;
      desouvir();
      if (autoAbrirId !== null) {
        clearTimeout(autoAbrirId);
        autoAbrirId = null;
      }
      if (aberturaId !== null) {
        clearTimeout(aberturaId);
        aberturaId = null;
      }
      pararFlutuacao();
      if (iframe.parentNode) iframe.parentNode.removeChild(iframe);
      if (bolha.parentNode) bolha.parentNode.removeChild(bolha);
      aberto = false;
      naoLidas = 0;
      window.__webchatMontado = false;
    }

    instancia = {
      desmontar: desmontar,
      enviarContexto: enviarContexto,
      // `pagina` abre a janela numa aba, como o clique na bolha; `embutido` está sempre à vista.
      abrir: function () {
        if (formato === "pagina") abrirPagina();
        else if (formato !== "embutido" && !aberto) abrirOuFechar(true);
      },
      fechar: function () {
        if (formato !== "pagina" && formato !== "embutido" && aberto) abrirOuFechar(false);
      },
      alternar: function () {
        if (formato === "pagina") abrirPagina();
        else if (formato !== "embutido") abrirOuFechar(!aberto);
      },
    };
    // Atributos que a página definiu ANTES de o script carregar (ele carrega `async`).
    atributosDaPagina = mesclarAtributos(atributosDaPagina, window.__webchatAtributos);
    // API pública: o site de página única desmonta ao navegar para onde o chat não aparece; os
    // botões da página abrem e fecham o chat; a página entrega atributos de origem do lead.
    if (typeof window.__webchat !== "object" || window.__webchat === null) window.__webchat = {};
    window.__webchat.remover = remover;
    window.__webchat.abrir = abrir;
    window.__webchat.fechar = fechar;
    window.__webchat.alternar = alternar;
    window.__webchat.atributos = definirAtributos;

    // Embutido: o iframe vive dentro do elemento alvo marcado no próprio script.
    // Sem alvo achado, seletor inválido ou elemento ausente: não cria nada e não lança.
    if (formato === "embutido") {
      var elementoAlvo = null;
      try {
        elementoAlvo = document.querySelector(alvo);
      } catch (erro) {
        // seletor inválido (ex: "[", "#[", etc.): não cria nada, sem erro
        return;
      }
      if (!elementoAlvo) return;
      elementoAlvo.appendChild(iframe);
      atualizar();
      return;
    }

    var raiz = document.body || document.documentElement;
    raiz.appendChild(iframe);
    raiz.appendChild(bolha);
    atualizar();
    pedirAparencia();
  }

  // Toca um bip curto (~0,15 s, 880 Hz) com Web Audio, sem arquivo de áudio nem rede.
  // Reaproveita o contexto recebido e devolve o que usou: criar um por resposta esgota o limite do navegador.
  function tocarBip(existente) {
    var contexto = existente || null;
    try {
      var AudioContext = window.AudioContext || window.webkitAudioContext;
      if (!AudioContext) return contexto;
      if (!contexto) contexto = new AudioContext();
      if (contexto.state === "suspended" && typeof contexto.resume === "function") contexto.resume();
      var oscilador = contexto.createOscillator();
      var ganho = contexto.createGain();
      oscilador.type = "sine";
      oscilador.frequency.setValueAtTime(880, contexto.currentTime);
      oscilador.connect(ganho);
      ganho.connect(contexto.destination);
      ganho.gain.setValueAtTime(0.1, contexto.currentTime);
      oscilador.start(contexto.currentTime);
      oscilador.stop(contexto.currentTime + 0.15);
    } catch (erro) {
      // sem áudio: não faz nada e não lança
    }
    return contexto;
  }

  // Exposição para o teste (Node/Vitest). Num navegador, `module` não existe e nada muda.
  if (typeof module !== "undefined" && module.exports) {
    module.exports = {
      origemDoScript: origemDoScript,
      chaveDoScript: chaveDoScript,
      formatoDoScript: formatoDoScript,
      posicaoDoScript: posicaoDoScript,
      alvoDoScript: alvoDoScript,
      montarContexto: montarContexto,
      aceitarMensagem: aceitarMensagem,
      ajustesDaMensagem: ajustesDaMensagem,
      aparenciaDaResposta: aparenciaDaResposta,
      mesclarAtributos: mesclarAtributos,
      nomeDoEvento: nomeDoEvento,
    };
  }

  montar();
})();
