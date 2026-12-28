import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";

import { nomeDoArquivoDoLink } from "@/lib/channels/meta/build-components";
import { sendTemplate } from "@/lib/channels/meta/send-template";
import type { TemplateBinding } from "@/lib/channels/meta/template-binding";

const FIXTURE = JSON.parse(
  readFileSync("tests/fixtures/meta/message-templates.json", "utf8"),
) as { data: { name: string; language: string; components?: unknown[] }[] };

const PEDIDO = FIXTURE.data.find((t) => t.name === "jaspers_market_order_confirmation_v1")!;

const BINDING: TemplateBinding = {
  name: PEDIDO.name,
  language: PEDIDO.language,
  contractHash: "hash-vigente",
  values: { "1": "Rafael", "2": "DESK-001", "3": "30/07" },
};

const CURRENT = {
  name: PEDIDO.name,
  language: PEDIDO.language,
  contractHash: "hash-vigente",
  status: "APPROVED",
  components: PEDIDO.components,
};

const BASE = {
  phoneNumberId: "1103328999528818",
  token: "tok",
  graphVersion: "v22.0",
  to: "5531999998888",
};

function stubFetch(resposta: unknown, ok = true) {
  const spy = vi.fn().mockResolvedValue({
    ok,
    status: ok ? 200 : 400,
    json: async () => resposta,
  });
  vi.stubGlobal("fetch", spy);
  return spy;
}

afterEach(() => vi.unstubAllGlobals());

describe("sendTemplate", () => {
  it("bind ok monta o payload por buildComponents e envia", async () => {
    const spy = stubFetch({ messages: [{ id: "wamid.ABC" }] });
    const r = await sendTemplate({ ...BASE, binding: BINDING, current: CURRENT });

    expect(r).toEqual({ sent: true, externalId: "wamid.ABC" });

    const corpo = JSON.parse(spy.mock.calls[0]![1].body as string) as {
      template: { name: string; components: { type: string; parameters: unknown[] }[] };
    };
    expect(corpo.template.name).toBe(PEDIDO.name);
    expect(corpo.template.components).toEqual([
      {
        type: "body",
        parameters: [
          { type: "text", text: "Rafael" },
          { type: "text", text: "DESK-001" },
          { type: "text", text: "30/07" },
        ],
      },
    ]);
  });

  it("bind STALE não envia — e diz o motivo, não um false mudo", async () => {
    const spy = stubFetch({});
    const r = await sendTemplate({
      ...BASE,
      binding: BINDING,
      current: { ...CURRENT, contractHash: "outro" },
    });
    expect(r).toEqual({ sent: false, reason: "stale" });
    expect(spy).not.toHaveBeenCalled(); // não gasta chamada nem dinheiro
  });

  it("template sumiu da Meta não envia", async () => {
    const spy = stubFetch({});
    const r = await sendTemplate({ ...BASE, binding: BINDING, current: null });
    expect(r).toEqual({ sent: false, reason: "missing" });
    expect(spy).not.toHaveBeenCalled();
  });

  it("template não aprovado não envia", async () => {
    const spy = stubFetch({});
    const r = await sendTemplate({
      ...BASE,
      binding: BINDING,
      current: { ...CURRENT, status: "PENDING" },
    });
    expect(r).toEqual({ sent: false, reason: "not_approved" });
    expect(spy).not.toHaveBeenCalled();
  });

  it("valor faltando NÃO vira 132000 — é barrado antes da chamada", async () => {
    // É o defeito que a fase inteira persegue, interceptado no último ponto onde
    // ainda é barato: antes de sair.
    const spy = stubFetch({});
    const r = await sendTemplate({
      ...BASE,
      binding: { ...BINDING, values: { "1": "Rafael" } },
      current: CURRENT,
    });
    expect(r).toEqual({ sent: false, reason: "missing_values", missing: ["2", "3"] });
    expect(spy).not.toHaveBeenCalled();
  });

  it("valor só com espaços conta como ausente", async () => {
    const spy = stubFetch({});
    const r = await sendTemplate({
      ...BASE,
      binding: { ...BINDING, values: { "1": "Rafael", "2": "   ", "3": "30/07" } },
      current: CURRENT,
    });
    expect(r).toMatchObject({ sent: false, reason: "missing_values", missing: ["2"] });
    expect(spy).not.toHaveBeenCalled();
  });

  it("erro da Meta carrega o `details`, que é quem diz QUAL parâmetro divergiu", async () => {
    stubFetch(
      {
        error: {
          code: 132000,
          message: "(#132000) Number of parameters does not match",
          error_data: { details: "body: number of localizable_params (2) does not match (3)" },
        },
      },
      false,
    );
    const r = await sendTemplate({ ...BASE, binding: BINDING, current: CURRENT });
    expect(r).toMatchObject({ sent: false, reason: "api_error", code: 132000 });
    if (r.sent || r.reason !== "api_error") throw new Error("inalcançável");
    expect(r.message).toContain("localizable_params");
  });

  // ─── NAMED (#2659): o formato vem do espelho e muda o payload de envio ───
  // O Meta devolve `meta_100: Parameter name is missing or empty` quando um
  // template `parameter_format = NAMED` sai como posicional: cada parâmetro
  // textual precisa carregar `parameter_name` com o nome aprovado na Meta.
  const NAMED_COMPONENTS = [
    { type: "HEADER", format: "TEXT", text: "Olá {{primeiro_nome}}" },
    { type: "BODY", text: "Seu pedido {{pedido_id}} saiu." },
  ];
  const NAMED_CURRENT = {
    name: "pedido_saiu",
    language: "pt_BR",
    contractHash: "h-named",
    status: "APPROVED",
    parameter_format: "NAMED",
    components: NAMED_COMPONENTS,
  };
  const NAMED_VALUES = { "header:primeiro_nome": "João", pedido_id: "DESK-001" };

  it("template NAMED envia parameter_name em cada parâmetro textual (header e body)", async () => {
    const spy = stubFetch({ messages: [{ id: "wamid.N" }] });
    const r = await sendTemplate({
      ...BASE,
      binding: {
        name: NAMED_CURRENT.name,
        language: NAMED_CURRENT.language,
        contractHash: NAMED_CURRENT.contractHash,
        values: NAMED_VALUES,
      },
      current: NAMED_CURRENT,
    });
    expect(r).toEqual({ sent: true, externalId: "wamid.N" });

    // Duplo espelho: o payload que SAI para o provedor tem de carregar o nome
    // de cada parâmetro — é ele que a Meta cobra no meta_100.
    const corpo = JSON.parse(spy.mock.calls[0]![1].body as string) as {
      template: { components: { type: string; parameters: unknown[] }[] };
    };
    expect(corpo.template.components).toEqual([
      {
        type: "header",
        parameters: [{ type: "text", parameter_name: "primeiro_nome", text: "João" }],
      },
      {
        type: "body",
        parameters: [{ type: "text", parameter_name: "pedido_id", text: "DESK-001" }],
      },
    ]);
  });

  it("template NAMED com HEADER de imagem: mídia sem parameter_name, body com", async () => {
    const spy = stubFetch({ messages: [{ id: "wamid.M" }] });
    await sendTemplate({
      ...BASE,
      binding: {
        name: "pedido_foto",
        language: "pt_BR",
        contractHash: "h",
        values: { "header:1": "https://exemplo.test/foto.jpg", pedido_id: "DESK-002" },
      },
      current: {
        ...NAMED_CURRENT,
        name: "pedido_foto",
        contractHash: "h",
        parameter_format: "NAMED",
        components: [
          { type: "HEADER", format: "IMAGE" },
          { type: "BODY", text: "Seu pedido {{pedido_id}} saiu." },
        ],
      },
    });
    const corpo = JSON.parse(spy.mock.calls[0]![1].body as string) as {
      template: { components: { type: string; parameters: unknown[] }[] };
    };
    expect(corpo.template.components).toEqual([
      {
        type: "header",
        parameters: [{ type: "image", image: { link: "https://exemplo.test/foto.jpg" } }],
      },
      {
        type: "body",
        parameters: [{ type: "text", parameter_name: "pedido_id", text: "DESK-002" }],
      },
    ]);
  });

  it("template POSITIONAL segue sem parameter_name — o formato legado não muda", async () => {
    // Controle: o fix do NAMED não pode envenenar o posicional. Os parâmetros
    // saem na ORDEM, sem nome — é o contrato de todo template {{1}} {{2}}.
    const spy = stubFetch({ messages: [{ id: "wamid.P" }] });
    await sendTemplate({
      ...BASE,
      binding: {
        name: "pedido_saiu",
        language: "pt_BR",
        contractHash: "h-pos",
        values: { "header:primeiro_nome": "João", pedido_id: "DESK-003" },
      },
      current: {
        ...NAMED_CURRENT,
        contractHash: "h-pos",
        parameter_format: "POSITIONAL",
      },
    });
    const corpo = JSON.parse(spy.mock.calls[0]![1].body as string) as {
      template: { components: { type: string; parameters: unknown[] }[] };
    };
    expect(corpo.template.components).toEqual([
      { type: "header", parameters: [{ type: "text", text: "João" }] },
      { type: "body", parameters: [{ type: "text", text: "DESK-003" }] },
    ]);
  });

  it("template SEM parâmetro não manda `components` vazio — a Meta recusa", async () => {
    const hello = FIXTURE.data.find((t) => t.name === "hello_world")!;
    const spy = stubFetch({ messages: [{ id: "wamid.X" }] });
    await sendTemplate({
      ...BASE,
      binding: { name: hello.name, language: hello.language, contractHash: "h", values: {} },
      current: {
        name: hello.name,
        language: hello.language,
        contractHash: "h",
        status: "APPROVED",
        components: hello.components,
      },
    });
    const corpo = JSON.parse(spy.mock.calls[0]![1].body as string) as {
      template: Record<string, unknown>;
    };
    expect(corpo.template).not.toHaveProperty("components");
  });
});

/**
 * A MÍDIA REAL do cabeçalho (21/12/2026): link do nosso storage é assinado de
 * novo na hora de mandar, e o documento leva `filename` quando o link o traz —
 * sem ele o celular mostrava um arquivo genérico, sem nome.
 */
describe("sendTemplate — cabeçalho de documento", () => {
  const DOC_CURRENT = {
    name: "confirmacao",
    language: "pt_BR",
    contractHash: "h",
    status: "APPROVED",
    parameter_format: "POSITIONAL",
    components: [
      { type: "HEADER", format: "DOCUMENT" },
      { type: "BODY", text: "Oi, {{1}}! Segue o material." },
    ],
  } as never;

  it("⭐ link do nosso storage sai assinado de novo, com o nome do arquivo", async () => {
    const spy = stubFetch({ messages: [{ id: "wamid.D" }] });
    const assinar = vi.fn(async (caminho: string, download?: string) => `https://x.supabase.co/storage/v1/object/sign/whatsapp-media/${caminho}?token=novo&download=${encodeURIComponent(download ?? "")}`);
    await sendTemplate({
      ...BASE,
      organizationId: "org",
      assinar,
      binding: {
        name: "confirmacao",
        language: "pt_BR",
        contractHash: "h",
        values: {
          "header:1": "https://x.supabase.co/storage/v1/object/sign/whatsapp-media/org/templates/ab12.pdf?token=velho&download=Book%20Tabatinga.pdf",
          "1": "Camila",
        },
      },
      current: DOC_CURRENT,
    });
    expect(assinar).toHaveBeenCalledWith("org/templates/ab12.pdf", "Book Tabatinga.pdf");
    const corpo = JSON.parse(spy.mock.calls[0]![1].body as string) as { template: { components: unknown[] } };
    expect(corpo.template.components[0]).toEqual({
      type: "header",
      parameters: [{
        type: "document",
        document: {
          link: "https://x.supabase.co/storage/v1/object/sign/whatsapp-media/org/templates/ab12.pdf?token=novo&download=Book%20Tabatinga.pdf",
          filename: "Book Tabatinga.pdf",
        },
      }],
    });
  });

  it("link de fora passa intocado; sem nome no link, sem filename (como sempre foi)", async () => {
    const spy = stubFetch({ messages: [{ id: "wamid.E" }] });
    const assinar = vi.fn(async () => "https://nunca");
    await sendTemplate({
      ...BASE,
      assinar,
      binding: { name: "confirmacao", language: "pt_BR", contractHash: "h", values: { "header:1": "https://drive.google.com/uc?export=download&id=abc", "1": "Paulo" } },
      current: DOC_CURRENT,
    });
    expect(assinar).not.toHaveBeenCalled();
    const corpo = JSON.parse(spy.mock.calls[0]![1].body as string) as { template: { components: unknown[] } };
    expect(corpo.template.components[0]).toEqual({
      type: "header",
      parameters: [{ type: "document", document: { link: "https://drive.google.com/uc?export=download&id=abc" } }],
    });
  });

  it.each([
    ["de OUTRA organização", "outra-org", "org/templates/ab12.pdf"],
    ["sem organização conhecida", undefined, "org/templates/ab12.pdf"],
    ["da CONVERSA (mídia recebida do cliente), mesmo da própria org", "org", "org/0b6f1c2e/msg-9.pdf"],
  ])("⭐ link do nosso storage %s NÃO é assinado de novo (a service role não reabre arquivo alheio)", async (_rotulo, organizationId, caminho) => {
    const spy = stubFetch({ messages: [{ id: "wamid.F" }] });
    const assinar = vi.fn(async () => "https://x.supabase.co/storage/v1/object/sign/whatsapp-media/reaberto.pdf?token=novo");
    const velho = `https://x.supabase.co/storage/v1/object/sign/whatsapp-media/${caminho}?token=velho`;
    await sendTemplate({
      ...BASE,
      ...(organizationId ? { organizationId } : {}),
      assinar,
      binding: { name: "confirmacao", language: "pt_BR", contractHash: "h", values: { "header:1": velho, "1": "Ana" } },
      current: DOC_CURRENT,
    });
    expect(assinar).not.toHaveBeenCalled();
    const corpo = JSON.parse(spy.mock.calls[0]![1].body as string) as { template: { components: Array<{ parameters: Array<{ document: { link: string } }> }> } };
    expect(corpo.template.components[0]!.parameters[0]!.document.link).toBe(velho);
  });
});

describe("nomeDoArquivoDoLink — o nome que o cliente vê no documento", () => {
  it.each([
    ["download= do link assinado", "https://x.supabase.co/storage/v1/object/sign/whatsapp-media/org/followups/1449d665-b6b6-4bc8-adb9-e4b774b7dc8b.pdf?token=t&download=Book%20Tabatinga.pdf", "Book Tabatinga.pdf"],
    ["caminho com nome de verdade", "https://cdn.exemplo/materiais/Panfleto%20Altus.pdf", "Panfleto Altus.pdf"],
    ["o {uuid}.ext do upload, sem download=: sem filename", "https://x.supabase.co/storage/v1/object/sign/whatsapp-media/org/templates/3f9c2e1a-1b2c-4d5e-8f90-abcdef123456.pdf?token=t", null],
    ["link do Drive, sem extensão", "https://drive.google.com/uc?export=download&id=abc", null],
  ])("%s", (_rotulo, link, esperado) => {
    expect(nomeDoArquivoDoLink(link)).toBe(esperado);
  });
});
