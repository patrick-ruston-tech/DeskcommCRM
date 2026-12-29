import { describe, expect, it } from "vitest";

import { atributosValidos, cliquesValidos, LIMITE_DE_ATRIBUTOS } from "./contexto-da-pagina";

describe("cliquesValidos", () => {
  it("guarda só os cinco ids conhecidos, aparados e inteiros", () => {
    expect(
      cliquesValidos({
        gclid: " Cj0KCQ-abc ",
        gbraid: "0AAA",
        wbraid: "1BBB",
        fbclid: "F".repeat(512),
        msclkid: "a1b2",
        ttclid: "fora-da-lista",
      }),
    ).toEqual({ gclid: "Cj0KCQ-abc", gbraid: "0AAA", wbraid: "1BBB", fbclid: "F".repeat(512), msclkid: "a1b2" });
  });

  it("descarta, sem cortar, id acima de 512, vazio, fora do alfabeto de URL ou que não é texto", () => {
    expect(
      cliquesValidos({ fbclid: "F".repeat(513), gclid: "", msclkid: "a b", gbraid: "<x>", wbraid: 5 }),
    ).toEqual({});
  });

  it("entrada que não é objeto vira objeto vazio", () => {
    expect(cliquesValidos(null)).toEqual({});
    expect(cliquesValidos("gclid=1")).toEqual({});
    expect(cliquesValidos(["gclid"])).toEqual({});
  });
});

describe("atributosValidos", () => {
  it("guarda chave no formato com valor de texto limpo, aparado e cortado em 200", () => {
    expect(
      atributosValidos({
        campanha_interna: " lp ",
        longo: "x".repeat(250),
        controle: "a\u0000b\u2066c",
        Ruim: "x",
        "1ruim": "x",
        numero: 3,
        vazio: "  ",
      }),
    ).toEqual({ campanha_interna: "lp", longo: "x".repeat(200), controle: "abc" });
  });

  it(`no máximo ${LIMITE_DE_ATRIBUTOS} atributos`, () => {
    const vinte = Object.fromEntries(Array.from({ length: 20 }, (_v, i) => [`k${i}`, "v"]));
    expect(Object.keys(atributosValidos(vinte))).toHaveLength(LIMITE_DE_ATRIBUTOS);
  });

  it("entrada que não é objeto vira objeto vazio", () => {
    expect(atributosValidos(undefined)).toEqual({});
    expect(atributosValidos([["a", "b"]])).toEqual({});
  });
});
