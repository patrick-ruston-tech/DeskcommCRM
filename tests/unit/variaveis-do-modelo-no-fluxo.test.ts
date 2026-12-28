/**
 * AS VARIÁVEIS DE UM MODELO APROVADO, QUANDO QUEM ENVIA É UM FLUXO.
 *
 * O passo "modelo de mensagem" só mandava modelo sem variável — uma loja com
 * dez produtos precisava de dez modelos e dez ramos. Agora o passo guarda DE
 * ONDE sai cada `{{n}}` (nome do contato, campo do negócio) e o envio resolve na
 * hora (`lib/channels/meta/variaveis-do-fluxo.ts`).
 *
 * Este arquivo prende as três pontas que não são o envio em si (esse está em
 * `fluxo-envia-modelo-aprovado.test.ts`):
 *   1. a resolução pura: o que vira valor e o que recusa o passo;
 *   2. o grafo aceita o mapa e recusa mapa mal formado;
 *   3. o motor leva o mapa do nó até o pedido de envio.
 */
import { describe, expect, it, vi } from "vitest";

import {
  midiaDoCabecalhoParaEnvio,
  midiaSalvaDoCabecalho,
  nomeDoArquivoDoLink,
  renovarLinksDoNossoStorage,
} from "@/lib/channels/meta/midia-salva-do-cabecalho";
import type { TemplateContract } from "@/lib/channels/meta/template-contract";
import {
  midiaDoCabecalhoDoModelo,
  resolverVariaveisDoModelo,
  type DadosParaVariaveis,
} from "@/lib/channels/meta/variaveis-do-fluxo";
import { avancarEnrollmentAtivo, type AdminClient, type TickDeps } from "@/lib/followup/engine";
import { actionConfigSchema, type FlowGraph } from "@/lib/followup/graph-schema";
import type { EnrollmentRow } from "@/lib/followup/node-handlers";

function contrato(slots: TemplateContract["slots"]): TemplateContract {
  return { name: "pedido_web", language: "es", parameterFormat: "POSITIONAL", slots };
}
const corpo = (key: string) => ({
  address: { kind: "body" as const },
  key,
  expects: "text" as const,
  contextBefore: "",
  contextAfter: "",
});
const DADOS: DadosParaVariaveis = {
  nomeDoContato: "Maria José Pereira",
  camposDoNegocio: { produto_nome: "Cafeteira Elétrica", precio: 18990, vacio: "   " },
};

describe("1. resolução das variáveis", () => {
  it("⭐ primeiro nome, nome completo, campo de texto e campo numérico", () => {
    const r = resolverVariaveisDoModelo(
      contrato([corpo("1"), corpo("2"), corpo("3"), corpo("4")]),
      {
        "1": { kind: "contact_first_name" },
        "2": { kind: "contact_name" },
        "3": { kind: "lead_custom", key: "produto_nome" },
        "4": { kind: "lead_custom", key: "precio" },
      },
      DADOS,
    );
    expect(r).toEqual({
      ok: true,
      values: {
        "1": "Maria",
        "2": "Maria José Pereira",
        "3": "Cafeteira Elétrica",
        "4": "18990",
      },
    });
  });

  it("modelo sem variável: valores vazios, como sempre foi", () => {
    expect(resolverVariaveisDoModelo(contrato([]), undefined, DADOS)).toEqual({
      ok: true,
      values: {},
    });
  });

  it("variável sem origem, origem vazia e campo inexistente: recusa, nomeando cada uma", () => {
    const r = resolverVariaveisDoModelo(
      contrato([corpo("1"), corpo("2"), corpo("3")]),
      { "2": { kind: "lead_custom", key: "vacio" }, "3": { kind: "lead_custom", key: "ciudad" } },
      DADOS,
    );
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.problemas).toEqual([
      "{{1}} sem origem escolhida no passo",
      '{{2}} vazio neste contato (campo "vacio" do negócio)',
      '{{3}} vazio neste contato (campo "ciudad" do negócio)',
    ]);
  });

  const imagem = {
    address: { kind: "header" as const },
    key: "1",
    expects: "image" as const,
    contextBefore: "",
    contextAfter: "",
  };

  it("cabeçalho de imagem sem a mídia do modelo recusa: contato e negócio não têm imagem", () => {
    const r = resolverVariaveisDoModelo(contrato([imagem]), { "header:1": { kind: "contact_name" } }, DADOS);
    expect(r).toEqual({ ok: false, problemas: ["o cabeçalho é mídia e o modelo não tem mídia de exemplo"] });
  });

  it("cabeçalho de imagem com a mídia do modelo: sai o link, junto das variáveis do corpo", () => {
    const r = resolverVariaveisDoModelo(
      contrato([imagem, corpo("1")]),
      { "1": { kind: "lead_custom", key: "produto_nome" } },
      DADOS,
      { link: "https://cdn.exemplo/foto.jpg" },
    );
    expect(r).toEqual({ ok: true, values: { "header:1": "https://cdn.exemplo/foto.jpg", "1": "Cafeteira Elétrica" } });
  });

  it("mídia do modelo indisponível: o motivo dela é o problema", () => {
    const r = resolverVariaveisDoModelo(contrato([imagem]), undefined, DADOS, { motivo: "o link venceu", renovavel: true });
    expect(r).toEqual({ ok: false, problemas: ["o link venceu"] });
  });

  it("nome que é só telefone não vira saudação", () => {
    const r = resolverVariaveisDoModelo(
      contrato([corpo("1")]),
      { "1": { kind: "contact_first_name" } },
      {
        nomeDoContato: "+55 11 98765-4321",
        camposDoNegocio: {},
      },
    );
    expect(r.ok).toBe(false);
  });
});

describe("2. o grafo guarda o mapa", () => {
  it("aceita o passo de modelo com o mapa de variáveis", () => {
    const r = actionConfigSchema.safeParse({
      mode: "template",
      template_id: "22222222-2222-4222-8222-222222222222",
      template_values: {
        "1": { kind: "contact_first_name" },
        "2": { kind: "lead_custom", key: "produto_nome" },
      },
    });
    expect(r.success).toBe(true);
  });

  it("recusa chave de campo inválida e origem desconhecida", () => {
    const base = { mode: "template", template_id: "22222222-2222-4222-8222-222222222222" };
    expect(
      actionConfigSchema.safeParse({
        ...base,
        template_values: { "1": { kind: "lead_custom", key: "1x; drop" } },
      }).success,
    ).toBe(false);
    expect(
      actionConfigSchema.safeParse({ ...base, template_values: { "1": { kind: "telefone" } } })
        .success,
    ).toBe(false);
  });

  it("o mapa só existe no modo modelo: nos outros modos a chave é recusada", () => {
    expect(
      actionConfigSchema.safeParse({
        mode: "text",
        body: "oi",
        template_values: { "1": { kind: "contact_name" } },
      }).success,
    ).toBe(false);
  });
});

describe("3. o motor leva o mapa do nó até o pedido de envio", () => {
  const NOW = new Date("2026-10-02T12:00:00.000Z");
  const MAPA = {
    "1": { kind: "contact_first_name" },
    "2": { kind: "lead_custom", key: "produto_nome" },
  } as const;

  const enrollment: EnrollmentRow = {
    id: "enr-1",
    organization_id: "org-1",
    pointer_id: "ptr-1",
    version_id: "ver-1",
    contact_id: "contact-1",
    conversation_id: null,
    current_node_id: "conf",
    status: "active",
    next_eval_at: NOW.toISOString(),
    claimed_until: null,
    attempts: 0,
    max_attempts: 5,
    last_error: null,
    steps_taken: 1,
    outcome: null,
    cancel_reason: null,
    started_at: NOW.toISOString(),
    completed_at: null,
    updated_at: NOW.toISOString(),
  };

  it("⭐ o passo de modelo com mapa pede o envio levando o mapa", async () => {
    const grafo = {
      nodes: [
        {
          id: "conf",
          type: "action",
          config: {
            mode: "template",
            template_id: "22222222-2222-4222-8222-222222222222",
            template_values: MAPA,
          },
        },
        { id: "fim", type: "end", config: { outcome: "exhausted" } },
      ],
      edges: [
        { id: "e1", source: "conf", target: "fim", priority: 0, condition: { type: "always" } },
      ],
    } as unknown as FlowGraph;
    const base = {
      loadFlowGraph: vi.fn(async () => grafo),
      loadLeadFacts: vi.fn(async () => ({ lead_stage: null, tags: [] })),
      loadEnrollmentEvents: vi.fn(async () => []),
      insertEnrollmentEvent: vi.fn(async () => ({ inserted: true })),
    } as Record<string, unknown>;
    const db = new Proxy(base, {
      get: (alvo, chave) => alvo[chave as string] ?? (async () => null),
    }) as unknown as AdminClient;
    const enqueueJob = vi.fn(async (_req: unknown) => {});
    const deps = { db, clock: () => NOW, enqueueJob } as unknown as TickDeps;

    await avancarEnrollmentAtivo(deps, enrollment);

    expect(enqueueJob).toHaveBeenCalledTimes(1);
    const pedido = enqueueJob.mock.calls[0]![0] as { payload: Record<string, unknown> };
    expect(pedido.payload.template_id).toBe("22222222-2222-4222-8222-222222222222");
    expect(pedido.payload.template_values).toEqual(MAPA);
  });
});

describe("4. a mídia de exemplo do cabeçalho do modelo", () => {
  const AGORA = new Date("2026-12-18T20:00:00Z");
  const oe = (d: Date) => Math.floor(d.getTime() / 1000).toString(16);
  const comImagem = (handle: unknown) => [
    { type: "HEADER", format: "IMAGE", example: { header_handle: handle } },
    { type: "BODY", text: "Separei imagens do {{1}}." },
  ];

  it("⭐ link https dentro do prazo: é ele que vai", () => {
    const link = `https://scontent.whatsapp.net/v/foto.jpg?oh=x&oe=${oe(new Date("2027-01-17T16:05:56Z"))}`;
    expect(midiaDoCabecalhoDoModelo(comImagem([link]), AGORA)).toEqual({ link });
  });

  it("link vencido (ou a 15 min de vencer) recusa com a data", () => {
    const quase = `https://scontent.whatsapp.net/v/foto.jpg?oe=${oe(new Date(AGORA.getTime() + 5 * 60_000))}`;
    expect(midiaDoCabecalhoDoModelo(comImagem([quase]), AGORA)).toMatchObject({
      motivo: expect.stringContaining("venceu"),
      renovavel: true,
    });
  });

  it("o link sai como o espelho guarda, sem reserializar a query assinada", () => {
    const link = `https://scontent.whatsapp.net/v/foto.jpg?_nc_ht=a%2Eb&oh=x&oe=${oe(new Date("2027-01-17T16:05:56Z"))}`;
    expect(midiaDoCabecalhoDoModelo(comImagem([link]), AGORA)).toEqual({ link });
  });

  it("link assinado do storage (JWT no `token`): vale até o `exp`, depois recusa sem renovação", () => {
    const jwt = (exp: number) =>
      `h.${btoa(JSON.stringify({ exp })).replace(/=+$/, "").replace(/\+/g, "-").replace(/\//g, "_")}.s`;
    const link = (exp: Date) =>
      `https://x.supabase.co/storage/v1/object/sign/m/foto.jpg?token=${jwt(Math.floor(exp.getTime() / 1000))}`;
    const valido = link(new Date("2027-01-01T00:00:00Z"));
    expect(midiaDoCabecalhoDoModelo(comImagem([valido]), AGORA)).toEqual({ link: valido });
    expect(midiaDoCabecalhoDoModelo(comImagem([link(new Date("2026-12-10T00:00:00Z"))]), AGORA)).toEqual({
      motivo: expect.stringContaining("2026-12-10"),
      renovavel: false,
    });
  });

  it("sem `oe` vale como está (link que não expira)", () => {
    expect(midiaDoCabecalhoDoModelo(comImagem(["https://cdn.exemplo/foto.jpg"]), AGORA)).toEqual({
      link: "https://cdn.exemplo/foto.jpg",
    });
  });

  it("handle da Meta (não é link) ou http recusa", () => {
    expect(midiaDoCabecalhoDoModelo(comImagem(["4::aW1hZ2U="]), AGORA)).toMatchObject({
      motivo: expect.any(String),
      renovavel: true,
    });
    expect(midiaDoCabecalhoDoModelo(comImagem(["http://cdn.exemplo/foto.jpg"]), AGORA)).toMatchObject({
      motivo: expect.stringContaining("https"),
      renovavel: false,
    });
  });

  it("modelo sem cabeçalho de mídia: null", () => {
    expect(midiaDoCabecalhoDoModelo([{ type: "BODY", text: "Olá" }], AGORA)).toBeNull();
    expect(midiaDoCabecalhoDoModelo([{ type: "HEADER", format: "TEXT", text: "Oi" }], AGORA)).toBeNull();
  });
});

/**
 * A MÍDIA REAL do cabeçalho (medido em produção em 21/12/2026): a Meta recusa o
 * link de exemplo do espelho na entrega (131053). O link fixo do passo vence o
 * link salvo no modelo, que vence a mídia de exemplo — e o link do nosso storage
 * é assinado de novo na hora de mandar.
 *
 * Sabotagem prevista: voltar `midiaDoCabecalhoDoModelo` no lugar de
 * `midiaDoCabecalhoParaEnvio` em `resolveModeloAprovado` deixa vermelho o caso
 * do link salvo em `fluxo-envia-modelo-aprovado.test.ts`; tirar o ramo `fixed` de
 * `resolverVariaveisDoModelo` deixa vermelho o primeiro caso abaixo.
 */
describe("5. valor fixo e a mídia real do cabeçalho", () => {
  const AGORA = new Date("2026-12-22T12:00:00Z");
  const EXEMPLO = "https://scontent.whatsapp.net/v/foto.jpg?oh=x&oe=6B4CF65F";
  const SALVO = "https://x.supabase.co/storage/v1/object/sign/whatsapp-media/org/templates/book.pdf?token=t";
  const comImagem = [
    { type: "HEADER", format: "IMAGE", example: { header_handle: [EXEMPLO] } },
    { type: "BODY", text: "Separei imagens do {{1}}." },
  ];
  const imagem = { address: { kind: "header" as const }, key: "1", expects: "image" as const, contextBefore: "", contextAfter: "" };
  const documento = { ...imagem, expects: "document" as const };

  it("⭐ valor fixo no corpo: sai igual para todo contato, mesmo sem campo no negócio", () => {
    const r = resolverVariaveisDoModelo(
      contrato([corpo("1"), corpo("2")]),
      { "1": { kind: "contact_first_name" }, "2": { kind: "fixed", value: "Reserva Costa Verde" } },
      { nomeDoContato: "Camila Souza", camposDoNegocio: {} },
    );
    expect(r).toEqual({ ok: true, values: { "1": "Camila", "2": "Reserva Costa Verde" } });
  });

  it("⭐ link fixo no cabeçalho vence a mídia do modelo", () => {
    const r = resolverVariaveisDoModelo(
      contrato([documento]),
      { "header:1": { kind: "fixed", value: "https://cdn.exemplo/book-tabatinga.pdf" } },
      DADOS,
      { link: EXEMPLO },
    );
    expect(r).toEqual({ ok: true, values: { "header:1": "https://cdn.exemplo/book-tabatinga.pdf" } });
  });

  it("link fixo que não é https recusa o passo nomeando o cabeçalho", () => {
    const r = resolverVariaveisDoModelo(contrato([documento]), { "header:1": { kind: "fixed", value: "ftp://x/y.pdf" } }, DADOS, { link: EXEMPLO });
    expect(r).toEqual({ ok: false, problemas: ["{{1}} do cabeçalho tem um link fixo que não é https"] });
  });

  it("o grafo aceita a origem fixa e recusa valor vazio", () => {
    const base = { mode: "template", template_id: "22222222-2222-4222-8222-222222222222" };
    expect(actionConfigSchema.safeParse({ ...base, template_values: { "1": { kind: "fixed", value: "Altus América" } } }).success).toBe(true);
    expect(actionConfigSchema.safeParse({ ...base, template_values: { "1": { kind: "fixed", value: "  " } } }).success).toBe(false);
    expect(actionConfigSchema.safeParse({ ...base, fallback_template_id: "33333333-3333-4333-8333-333333333333", fallback_template_values: { "header:1": { kind: "fixed", value: "https://cdn.exemplo/a.pdf" } } }).success).toBe(true);
  });

  it("⭐ link salvo no modelo vence a mídia de exemplo; sem salvo, vale o exemplo; sem cabeçalho de mídia, null", () => {
    expect(midiaDoCabecalhoParaEnvio(comImagem, { "header:1": SALVO }, AGORA)).toEqual({ link: SALVO });
    expect(midiaDoCabecalhoParaEnvio(comImagem, {}, AGORA)).toEqual({ link: EXEMPLO });
    expect(midiaDoCabecalhoParaEnvio(comImagem, null, AGORA)).toEqual({ link: EXEMPLO });
    expect(midiaDoCabecalhoParaEnvio([{ type: "BODY", text: "Olá" }], { "header:1": SALVO }, AGORA)).toBeNull();
  });

  it("link salvo que não é https é ignorado (vale o exemplo)", () => {
    expect(midiaSalvaDoCabecalho({ "header:1": "http://x/y.jpg" })).toBeNull();
    expect(midiaSalvaDoCabecalho({ "header:1": "4::aW1hZ2U=" })).toBeNull();
    expect(midiaSalvaDoCabecalho(["https://x/y.jpg"])).toBeNull();
  });

  it("o nome do documento: o download= do nosso link, senão o trecho final com extensão, senão nada", () => {
    expect(nomeDoArquivoDoLink("https://x.supabase.co/storage/v1/object/sign/whatsapp-media/o/templates/ab12.pdf?token=t&download=Book%20Reserva%20Costa%20Verde.pdf")).toBe("Book Reserva Costa Verde.pdf");
    expect(nomeDoArquivoDoLink("https://cdn.exemplo/materiais/Panfleto%20Altus.pdf")).toBe("Panfleto Altus.pdf");
    expect(nomeDoArquivoDoLink("https://drive.google.com/uc?export=download&id=1UCALi")).toBeNull();
    expect(nomeDoArquivoDoLink("não é link")).toBeNull();
  });

  it("⭐ link do nosso storage é assinado de novo antes de sair; link de fora passa intocado", async () => {
    const assinar = vi.fn(async (caminho: string, download?: string) => `https://novo/${caminho}${download ? "?download=" + download : ""}`);
    const valores = await renovarLinksDoNossoStorage(
      contrato([documento, corpo("1")]),
      { "header:1": SALVO + "&download=Book.pdf", "1": "Camila" },
      assinar,
      "org",
    );
    expect(assinar).toHaveBeenCalledWith("org/templates/book.pdf", "Book.pdf");
    expect(valores).toEqual({ "header:1": "https://novo/org/templates/book.pdf?download=Book.pdf", "1": "Camila" });

    const fora = await renovarLinksDoNossoStorage(contrato([documento]), { "header:1": "https://cdn.exemplo/a.pdf" }, assinar, "org");
    expect(fora).toEqual({ "header:1": "https://cdn.exemplo/a.pdf" });
    expect(assinar).toHaveBeenCalledTimes(1);
  });

  it("assinatura que falha (ou lança) deixa o link como está (a plataforma dirá o motivo)", async () => {
    const valores = await renovarLinksDoNossoStorage(contrato([imagem]), { "header:1": SALVO }, async () => null, "org");
    expect(valores).toEqual({ "header:1": SALVO });
    const lancou = await renovarLinksDoNossoStorage(contrato([imagem]), { "header:1": SALVO }, async () => {
      throw new Error("sem service role");
    }, "org");
    expect(lancou).toEqual({ "header:1": SALVO });
  });
});
