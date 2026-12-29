/**
 * API da página no script da bolha (`public/webchat.js`, spec 36, F5): abrir e fechar por JS,
 * atributos da página, identificadores de clique de anúncio e o evento de conversão.
 *
 * Mesmo molde de `webchat-bolha.test.ts`: o arquivo é JavaScript de navegador, sem módulo,
 * carregado por `createRequire` no jsdom; as funções puras saem do `module.exports` de teste.
 */
import { createRequire } from "node:module";
import { resolve } from "node:path";

import { fireEvent } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

interface Contexto {
  href: string;
  referrer: string;
  utm: Record<string, string>;
  cliques: Record<string, string>;
}

interface ModuloDaBolha {
  montarContexto: (loc: { href: string }, doc: { referrer: string }) => Contexto;
  mesclarAtributos: (atuais: unknown, novos: unknown) => Record<string, string>;
  nomeDoEvento: (bruto: unknown) => string;
}

interface ApiDaPagina {
  abrir: () => void;
  fechar: () => void;
  alternar: () => void;
  atributos: (obj: unknown) => void;
  remover: () => void;
}

// import.meta.url não é um file: dentro do jsdom; a raiz do repositório é o cwd do vitest.
const CAMINHO = resolve(process.cwd(), "public/webchat.js");
const requerer = createRequire(CAMINHO);
const modulo = requerer(CAMINHO) as ModuloDaBolha;

const SRC_CRM = "https://crm.exemplo.com.br/webchat.js";
const ORIGEM_CRM = "https://crm.exemplo.com.br";
const PADRAO = "webchat_conversa_iniciada";

type JanelaDeTeste = Window & {
  __webchat?: ApiDaPagina;
  __webchatMontado?: boolean;
  __webchatAtributos?: unknown;
  dataLayer?: unknown[];
};
const w = window as JanelaDeTeste;

describe("montarContexto · identificadores de clique", () => {
  it("lê os cinco ids de clique, separados, e nenhum entra no href", () => {
    const contexto = modulo.montarContexto(
      {
        href:
          "https://loja.exemplo.com/lp?utm_source=g&gclid=Cj0KCQ-abc_1&gbraid=0AAA&wbraid=1BBB" +
          "&fbclid=IwAR0.x~y&msclkid=a1b2c3&ttclid=nao&token=segredo",
      },
      { referrer: "" },
    );

    expect(contexto.cliques).toEqual({
      gclid: "Cj0KCQ-abc_1",
      gbraid: "0AAA",
      wbraid: "1BBB",
      fbclid: "IwAR0.x~y",
      msclkid: "a1b2c3",
    });
    expect(contexto.href).toBe("https://loja.exemplo.com/lp?utm_source=g");
    for (const nome of ["gclid", "gbraid", "wbraid", "fbclid", "msclkid", "ttclid", "token"]) {
      expect(contexto.href).not.toContain(nome);
    }
  });

  it("apara o valor e mantém inteiro um id de até 512 caracteres", () => {
    const longo = "A".repeat(512);
    const contexto = modulo.montarContexto(
      { href: `https://loja.exemplo.com/?fbclid=${longo}&gclid=%20%20abc%20` },
      { referrer: "" },
    );

    expect(contexto.cliques.fbclid).toBe(longo);
    expect(contexto.cliques.gclid).toBe("abc");
  });

  it("id acima de 512, vazio ou com caractere fora do alfabeto de URL é descartado, nunca cortado", () => {
    const contexto = modulo.montarContexto(
      {
        href: `https://loja.exemplo.com/?fbclid=${"A".repeat(513)}&gclid=&msclkid=a%20b&gbraid=a%3Cb`,
      },
      { referrer: "" },
    );

    expect(contexto.cliques).toEqual({});
  });
});

describe("mesclarAtributos", () => {
  it("aceita texto, número e booleano, convertidos, aparados e cortados em 200", () => {
    expect(
      modulo.mesclarAtributos(
        {},
        { campanha_interna: " produto-x ", quantidade: 3, ativo: true, longo: "x".repeat(250) },
      ),
    ).toEqual({ campanha_interna: "produto-x", quantidade: "3", ativo: "true", longo: "x".repeat(200) });
  });

  it("ignora em silêncio chave fora do formato e valor que não serve", () => {
    expect(
      modulo.mesclarAtributos(
        {},
        {
          Origem: "a",
          "1x": "a",
          "com-hifen": "a",
          ["a".repeat(41)]: "a",
          nulo: null,
          indefinido: undefined,
          objeto: { a: 1 },
          lista: [1],
          infinito: Number.POSITIVE_INFINITY,
          nan: Number.NaN,
          ok: "sim",
        },
      ),
    ).toEqual({ ok: "sim" });
  });

  it("valor vazio (ou só espaço) remove a chave; os outros ficam", () => {
    expect(modulo.mesclarAtributos({ a: "1", b: "2" }, { a: "   " })).toEqual({ b: "2" });
  });

  it("tira caractere de controle e de direção do valor", () => {
    expect(modulo.mesclarAtributos({}, { nome: "a\u0007b\u202Ec" })).toEqual({ nome: "abc" });
  });

  it("no máximo 15 chaves: a 16ª nova é ignorada, mas trocar uma existente vale", () => {
    const quinze = Object.fromEntries(Array.from({ length: 15 }, (_v, i) => [`k${i}`, "v"]));
    const cheio = modulo.mesclarAtributos({}, quinze);
    expect(Object.keys(cheio)).toHaveLength(15);

    const depois = modulo.mesclarAtributos(cheio, { nova: "x", k0: "trocado" });
    expect(depois).not.toHaveProperty("nova");
    expect(depois.k0).toBe("trocado");
    expect(Object.keys(depois)).toHaveLength(15);
  });

  it("não muda o objeto de entrada e ignora entrada que não é objeto", () => {
    const atuais = { a: "1" };
    expect(modulo.mesclarAtributos(atuais, "texto")).toEqual({ a: "1" });
    expect(modulo.mesclarAtributos(atuais, [["b", "2"]])).toEqual({ a: "1" });
    modulo.mesclarAtributos(atuais, { b: "2" });
    expect(atuais).toEqual({ a: "1" });
  });
});

describe("nomeDoEvento", () => {
  it("aceita letras, números e _ . : - até 60 caracteres", () => {
    expect(modulo.nomeDoEvento("loja_chat.conversa:inicio-1")).toBe("loja_chat.conversa:inicio-1");
    expect(modulo.nomeDoEvento("a".repeat(60))).toBe("a".repeat(60));
  });

  it.each([
    ["vazio", ""],
    ["com espaço", "a b"],
    ["com aspas", 'a"b'],
    ["61 caracteres", "a".repeat(61)],
    ["não texto", 5],
    ["ausente", null],
  ])("nome %s cai no padrão", (_nome, bruto) => {
    expect(modulo.nomeDoEvento(bruto)).toBe(PADRAO);
  });
});

describe("API da página no DOM", () => {
  afterEach(() => {
    document.querySelectorAll("script[src], iframe, button").forEach((el) => el.remove());
    delete w.__webchatMontado;
    delete w.__webchat;
    delete w.__webchatAtributos;
    delete w.dataLayer;
    delete requerer.cache[requerer.resolve(CAMINHO)];
    vi.restoreAllMocks();
  });

  function montarComSrc(src: string, atributos: Record<string, string> = {}): void {
    const script = document.createElement("script");
    script.src = src;
    for (const [nome, valor] of Object.entries(atributos)) script.setAttribute(nome, valor);
    document.head.appendChild(script);
    delete requerer.cache[requerer.resolve(CAMINHO)];
    requerer(CAMINHO);
  }

  function montarNoDom(
    query = "",
    atributosDoScript: Record<string, string> = {},
  ): {
    bolha: HTMLButtonElement;
    iframe: HTMLIFrameElement;
    janela: { postMessage: ReturnType<typeof vi.fn> };
    api: ApiDaPagina;
  } {
    montarComSrc(`${SRC_CRM}?k=wck_abc${query}`, atributosDoScript);
    const iframe = document.querySelector("iframe") as HTMLIFrameElement;
    const bolha = document.querySelector("button") as HTMLButtonElement;
    const janela = { postMessage: vi.fn() };
    Object.defineProperty(iframe, "contentWindow", { value: janela, configurable: true });
    return { bolha, iframe, janela, api: w.__webchat as ApiDaPagina };
  }

  function dispararMensagem(data: unknown, origin: string, source: unknown): void {
    const evento = new Event("message");
    Object.defineProperty(evento, "data", { value: data });
    Object.defineProperty(evento, "origin", { value: origin });
    Object.defineProperty(evento, "source", { value: source });
    window.dispatchEvent(evento);
  }

  function ultimoContexto(janela: { postMessage: ReturnType<typeof vi.fn> }): Record<string, unknown> {
    const chamadas = janela.postMessage.mock.calls.filter(
      (c) => (c[0] as { tipo?: string }).tipo === "contexto",
    );
    return chamadas[chamadas.length - 1]![0] as Record<string, unknown>;
  }

  // ---------- abrir, fechar e alternar ----------

  it("abrir, fechar e alternar mexem na janela como o clique na bolha", () => {
    const { bolha, iframe, api } = montarNoDom();

    api.abrir();
    expect(iframe.style.display).toBe("block");
    expect(bolha.getAttribute("aria-expanded")).toBe("true");
    api.abrir();
    expect(iframe.style.display).toBe("block");

    api.fechar();
    expect(iframe.style.display).toBe("none");
    api.fechar();
    expect(iframe.style.display).toBe("none");

    api.alternar();
    expect(iframe.style.display).toBe("block");
    api.alternar();
    expect(iframe.style.display).toBe("none");
  });

  it("no formato página, abrir e alternar fazem o mesmo que o clique (abrem a janela numa aba)", () => {
    const abrirAba = vi.spyOn(window, "open").mockImplementation(() => null);
    const { bolha, api } = montarNoDom("&f=pagina");

    fireEvent.click(bolha);
    api.abrir();
    api.alternar();
    api.fechar();

    expect(abrirAba).toHaveBeenCalledTimes(3);
    for (const chamada of abrirAba.mock.calls) {
      expect(chamada).toEqual([`${ORIGEM_CRM}/chat/wck_abc`, "_blank", "noopener,noreferrer"]);
    }
  });

  it("no formato embutido, abrir, fechar e alternar não fazem nada", () => {
    const alvo = document.createElement("div");
    alvo.id = "chat-aqui";
    document.body.appendChild(alvo);
    try {
      const { iframe, api } = montarNoDom("&f=embutido", { "data-webchat-alvo": "#chat-aqui" });
      expect(iframe.style.display).toBe("block");

      api.fechar();
      api.alternar();
      api.abrir();

      expect(iframe.style.display).toBe("block");
      expect(iframe.parentElement).toBe(alvo);
    } finally {
      alvo.remove();
    }
  });

  it("depois de remover(), abrir, fechar, alternar e atributos não lançam nem recriam nada", () => {
    const { api } = montarNoDom();
    api.remover();

    expect(() => {
      api.abrir();
      api.fechar();
      api.alternar();
      api.atributos({ campanha_interna: "x" });
    }).not.toThrow();
    expect(document.querySelector("iframe")).toBeNull();
    expect(document.querySelector("button")).toBeNull();
  });

  it("sem montar (chave inválida), a API não é criada e nada lança", () => {
    montarComSrc(`${SRC_CRM}?k=invalida`);
    expect(w.__webchat).toBeUndefined();
  });

  // ---------- atributos e cliques no contexto ----------

  it("o contexto leva cliques da URL e os atributos; mudar atributo reenvia o contexto", () => {
    window.history.replaceState(null, "", "/lp?utm_source=g&gclid=Cj0KCQ-abc&fbclid=IwAR0");
    try {
      const { janela, api } = montarNoDom();
      dispararMensagem({ tipo: "pronto" }, ORIGEM_CRM, janela);
      expect(ultimoContexto(janela)).toMatchObject({
        cliques: { gclid: "Cj0KCQ-abc", fbclid: "IwAR0" },
        atributos: {},
      });
      expect(String(ultimoContexto(janela).href)).not.toContain("gclid");

      const antes = janela.postMessage.mock.calls.length;
      api.atributos({ campanha_interna: "produto-x", secao_da_pagina: "topo", Ruim: "x" });
      expect(janela.postMessage.mock.calls.length).toBe(antes + 1);
      expect(ultimoContexto(janela).atributos).toEqual({ campanha_interna: "produto-x", secao_da_pagina: "topo" });
      expect(janela.postMessage.mock.calls.at(-1)![1]).toBe(ORIGEM_CRM);

      // Nada mudou: não reenvia.
      api.atributos({ campanha_interna: "produto-x", Ruim: "y" });
      expect(janela.postMessage.mock.calls.length).toBe(antes + 1);

      api.atributos({ secao_da_pagina: "" });
      expect(ultimoContexto(janela).atributos).toEqual({ campanha_interna: "produto-x" });
    } finally {
      window.history.replaceState(null, "", "/");
    }
  });

  it("lê window.__webchatAtributos definido antes de o script montar", () => {
    w.__webchatAtributos = { produto_interesse: "produto-x", Invalida: "x" };
    const { janela } = montarNoDom();
    dispararMensagem({ tipo: "pronto" }, ORIGEM_CRM, janela);

    expect(ultimoContexto(janela).atributos).toEqual({ produto_interesse: "produto-x" });
  });

  // ---------- evento de conversão ----------

  it("conversa-iniciada faz dataLayer.push com o evento padrão e dispara o evento em window, uma vez só", () => {
    const ouvinte = vi.fn();
    window.addEventListener("webchat:conversa-iniciada", ouvinte);
    try {
      const { janela } = montarNoDom();
      dispararMensagem({ tipo: "conversa-iniciada" }, ORIGEM_CRM, janela);
      dispararMensagem({ tipo: "conversa-iniciada" }, ORIGEM_CRM, janela);

      expect(w.dataLayer).toEqual([{ event: PADRAO }]);
      expect(ouvinte).toHaveBeenCalledTimes(1);
    } finally {
      window.removeEventListener("webchat:conversa-iniciada", ouvinte);
    }
  });

  it("usa o nome de data-webchat-evento e mantém o que o dataLayer da página já tinha", () => {
    w.dataLayer = [{ event: "gtm.js" }];
    const { janela } = montarNoDom("", { "data-webchat-evento": "loja_chat_conversa" });
    dispararMensagem({ tipo: "conversa-iniciada" }, ORIGEM_CRM, janela);

    expect(w.dataLayer).toEqual([{ event: "gtm.js" }, { event: "loja_chat_conversa" }]);
  });

  it("nome inválido em data-webchat-evento cai no padrão", () => {
    const { janela } = montarNoDom("", { "data-webchat-evento": "nome com espaço" });
    dispararMensagem({ tipo: "conversa-iniciada" }, ORIGEM_CRM, janela);

    expect(w.dataLayer).toEqual([{ event: PADRAO }]);
  });

  it("conversa-iniciada com origem ou janela forjada não dispara nada", () => {
    const { janela } = montarNoDom();
    dispararMensagem({ tipo: "conversa-iniciada" }, "https://atacante.exemplo.com", janela);
    dispararMensagem({ tipo: "conversa-iniciada" }, ORIGEM_CRM, {});

    expect(w.dataLayer).toBeUndefined();

    // A legítima, depois, ainda conta (as forjadas não gastaram o "uma vez").
    dispararMensagem({ tipo: "conversa-iniciada" }, ORIGEM_CRM, janela);
    expect(w.dataLayer).toEqual([{ event: PADRAO }]);
  });

  it("dataLayer da página sem push não impede o evento em window e não lança", () => {
    (w as unknown as Record<string, unknown>).dataLayer = { naoEhLista: true };
    const ouvinte = vi.fn();
    window.addEventListener("webchat:conversa-iniciada", ouvinte);
    try {
      const { janela } = montarNoDom();
      expect(() => dispararMensagem({ tipo: "conversa-iniciada" }, ORIGEM_CRM, janela)).not.toThrow();
      expect(ouvinte).toHaveBeenCalledTimes(1);
    } finally {
      window.removeEventListener("webchat:conversa-iniciada", ouvinte);
    }
  });
});
