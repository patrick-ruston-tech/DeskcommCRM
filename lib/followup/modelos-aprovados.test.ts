import { describe, expect, it } from "vitest";

import { modelosQueOFluxoEnvia, type LinhaDeModeloDoCanal } from "./modelos-aprovados";

function linha(id: string, status: string, texto: string): LinhaDeModeloDoCanal {
  return {
    id,
    name: `modelo_${id}`,
    language: "es",
    status,
    parameter_format: "POSITIONAL",
    components: [
      { type: "BODY", text: texto },
      { type: "BUTTONS", buttons: [{ type: "QUICK_REPLY", text: "Sí" }] },
    ],
  };
}

describe("modelos que um passo de fluxo consegue mandar sozinho", () => {
  it("⭐ só aprovado — o que o turno do fluxo depois pula não é oferecido", () => {
    const lista = modelosQueOFluxoEnvia([
      linha("a", "APPROVED", "Sai por R$ 169,90. ¿Te lo reservamos?"),
      linha("b", "PENDING", "ainda em análise"),
      linha("c", "APPROVED", "Hola {{1}}, ¿seguís interesado?"),
      linha("d", "REJECTED", "recusado"),
    ]);
    expect(lista.map((m) => m.id)).toEqual(["a", "c"]);
  });

  it("devolve o texto que o cliente lê, para escolher pelo conteúdo", () => {
    const [m] = modelosQueOFluxoEnvia([linha("a", "APPROVED", "Sai por R$ 169,90.")]);
    expect(m).toEqual({ id: "a", name: "modelo_a", language: "es", texto: "Sai por R$ 169,90.", variaveis: [] });
  });

  it("modelo com variável de texto entra, com as variáveis e o texto em volta de cada uma", () => {
    const [m] = modelosQueOFluxoEnvia([
      linha("c", "APPROVED", "Olá {{1}}! Recebemos seu pedido de {{2}} por {{3}}."),
    ]);
    expect(m?.variaveis.map((v) => [v.chave, v.marcador, v.noCabecalho])).toEqual([
      ["1", "{{1}}", false],
      ["2", "{{2}}", false],
      ["3", "{{3}}", false],
    ]);
    expect(m?.variaveis[0]?.antes).toContain("Olá");
  });

  it("cabeçalho de imagem ENTRA: sai com a mídia do próprio modelo, e não vira variável a escolher", () => {
    const lista = modelosQueOFluxoEnvia([
      {
        ...linha("e", "APPROVED", "Mirá la foto del {{1}}"),
        components: [
          { type: "HEADER", format: "IMAGE", example: { header_handle: ["https://x/y.jpg"] } },
          { type: "BODY", text: "Mirá la foto del {{1}}" },
        ],
      },
    ]);
    expect(lista).toHaveLength(1);
    expect(lista[0]?.variaveis.map((v) => v.chave)).toEqual(["1"]);
  });

  it("sufixo de link de botão segue de fora: o fluxo não tem de onde tirá-lo", () => {
    const lista = modelosQueOFluxoEnvia([
      {
        ...linha("f", "APPROVED", "Veja o pedido"),
        components: [
          { type: "BODY", text: "Veja o pedido" },
          { type: "BUTTONS", buttons: [{ type: "URL", text: "Abrir", url: "https://loja.exemplo/p/{{1}}" }] },
        ],
      },
    ]);
    expect(lista).toEqual([]);
  });
});

describe("o cabeçalho de mídia do modelo, para o editor oferecer o link fixo", () => {
  it("modelo com imagem no cabeçalho declara a chave e o tipo; sem mídia, nada", () => {
    const comFoto: LinhaDeModeloDoCanal = {
      ...linha("f", "APPROVED", "Separei imagens do {{1}}."),
      components: [{ type: "HEADER", format: "IMAGE" }, { type: "BODY", text: "Separei imagens do {{1}}." }],
    };
    const [m, semMidia] = modelosQueOFluxoEnvia([comFoto, linha("a", "APPROVED", "Sai por R$ 169,90.")]);
    expect(m?.midiaDoCabecalho).toEqual({ chave: "header:1", tipo: "image" });
    expect(m?.variaveis.map((v) => v.chave)).toEqual(["1"]);
    expect(semMidia).not.toHaveProperty("midiaDoCabecalho");
  });
});
