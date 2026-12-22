/**
 * O PASSO DE FLUXO MANDA O MODELO APROVADO DO CANAL.
 *
 * ## O defeito
 *
 * O modo `template` do passo de ação só lia `message_templates` — os textos
 * prontos de Ajustes → Modelos. Texto livre é exatamente o que o canal oficial
 * recusa quando a janela de 24 h fechou, e é aí que um fluxo de reengajamento
 * fala. Um fluxo apontado para um modelo APROVADO (`meta_templates`) passava na
 * validação, era publicado, e morria no primeiro disparo com "o template_id do
 * passo não existe nesta organização". Medido numa instalação real: o passo
 * "Última oportunidade (plantilla)" de um remarketing nunca teria saído.
 *
 * O irmão do defeito: `fallback_template_id` da mensagem por IA ("se a IA não
 * conseguir escrever, mandar este modelo") era gravado, validado no publish e
 * nunca lido por ninguém em runtime.
 *
 * ## O que este arquivo prende
 *
 * - modelo aprovado sai COMO MODELO: a cadeia recebe `isTemplate` (só o gate da
 *   janela o deixa passar) e o canal recebe nome e idioma;
 * - modelo que não pode sair (pendente, variável sem origem ou vazia) pula o
 *   passo com o motivo, sem tocar na cadeia — em vez de a fila re-tentar até
 *   matar a inscrição;
 * - modelo com variável e o mapa do passo: cada `{{n}}` sai com o nome do
 *   contato ou o campo do negócio, lidos na hora, no corpo E no que o canal recebe;
 * - o plano B da IA sai com a janela FECHADA e só com ela: aberta, a IA escreve;
 * - controle: texto pronto continua saindo como texto.
 *
 * ## O que NÃO prova
 *
 * Nada com Postgres real nem com a plataforma: que o canal aceita o modelo é do
 * adapter (`sendTemplate`), não deste turno.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import type { JobRow } from "@/lib/agent-engine/queue/queue";

const runBeforeSend = vi.fn(async (args: Record<string, unknown>) => {
  await (args.send as (b: string) => Promise<unknown>)(args.body as string);
  return { status: "sent", outcome: { kind: "sent" }, trace: [] };
});
vi.mock("@/lib/agent-engine/guardrails/before-send", () => ({ runBeforeSend }));

vi.mock("@/lib/agent-engine/agent/human-handoff", () => ({ isLeadInHandoff: vi.fn(async () => false) }));

vi.mock("@/lib/agent-engine/edge/crm/get-lead-context", () => ({
  getLeadContext: vi.fn(async () => ({
    ok: true,
    context: { contact: { is_blocked: false } },
    lgpd: { isAnonymized: false, isProspecting: false, legalBasis: {} },
  })),
}));

const runAgentTurn = vi.fn(async () => undefined);
vi.mock("@/lib/agent-engine/agent/inbound-turn", async (original) => ({
  ...(await original<typeof import("@/lib/agent-engine/agent/inbound-turn")>()),
  runAgentTurn,
}));
// O passo recusado abre TAREFA para a equipe (7444): o módulo de tarefas é
// carregado na hora pelo worker; aqui ele é o espião.
const criarTarefaDeAlerta = vi.fn(async (_db: unknown, _pedido: Record<string, unknown>) => ({
  ok: true as const,
  tarefa_id: "t-1",
  assigned_to: null,
}));
vi.mock("@/lib/tarefas/tarefa-de-alerta", () => ({ criarTarefaDeAlerta }));
vi.mock("@/lib/db", () => ({ criarPorta: (pool: unknown) => pool }));
vi.mock("@/lib/agent-engine/edge/crm/send-ledger", () => ({
  resultadoDoEnvioDoFollowup: vi.fn(async () => ({ kind: "sent" })),
}));

const ORG = "org-1";
const LEAD = "lead-1";
const CONVERSA = "conversa-1";
const CANAL = "canal-1";
const MODELO_ID = "22222222-2222-4222-8222-222222222222";
const HORA = 3_600_000;

const boundary = { organization_id: ORG, contact_id: LEAD, conversation_id: CONVERSA, service_revision: 1, demanda_id: null, demanda_revision: null };

function job(payload: Record<string, unknown>): JobRow {
  return {
    id: "job-1",
    organization_id: ORG,
    contact_id: LEAD,
    kind: "followup_turn",
    source_event_id: null,
    payload: {
      followup_enrollment_id: "11111111-1111-4111-8111-111111111111",
      node_id: "passo",
      purpose: "send_message",
      ...payload,
      service_boundary: boundary,
    },
    status: "running",
    priority: 0,
    run_after: new Date(),
    attempts: 1,
    max_attempts: 3,
    last_error: null,
    locked_by: "w1",
    locked_at: new Date(),
    created_at: new Date(),
  } as JobRow;
}

const CORPO = "Olá! Ainda pensando na cafeteira? Sai por R$ 169,90. Quer que a gente reserve?";
const CABECALHO = "Oferta da semana";

interface Cenario {
  /** corpo em `message_templates` (texto pronto) */
  texto?: string;
  /** a linha do modelo do canal, ou ausente */
  modelo?: {
    status: string;
    texto?: string;
    botoes?: string[];
    /** #4835 — `meta_templates.category`; ausente = coluna nula */
    categoria?: string;
    /** #4835 — HEADER do modelo: TEXT entra no texto; LOCATION, não */
    cabecalho?: "TEXT" | "LOCATION" | "IMAGE";
    /** O `example.header_handle` do cabeçalho IMAGE (o link que o espelho guarda). */
    midia?: string;
    /** O link que o espelho passa a guardar DEPOIS da renovação (`renovarEspelhoDosModelos`). */
    midiaRenovada?: string;
    /** `meta_templates.saved_values["header:1"]` — o link REAL salvo na aba Modelos. */
    midiaSalva?: string;
    /** #4835 — texto do FOOTER, se houver */
    rodape?: string;
  };
  /** último inbound da conversa, em horas atrás (`null` = nunca escreveu) */
  ultimoInboundHa?: number | null;
  /** o contato, para as variáveis de nome */
  contato?: { name: string | null; display_name?: string | null };
  /** `custom_fields` do negócio mais recente */
  negocio?: Record<string, unknown>;
  /** #4835 — a conversa nunca teve saída: este passo seria o PRIMEIRO contato */
  primeiroContato?: boolean;
  /** #5835 — a leitura da janela não acha a conversa (turno sem conversa resolvida) */
  semConversa?: boolean;
}

function fakePool(c: Cenario) {
  let leiturasDoModelo = 0;
  const query = vi.fn(async (sql: string): Promise<{ rows: Array<Record<string, unknown>> }> => {
    if (sql.includes("d.fechada_em::text")) return { rows: [{ ...boundary, status: "open", demanda_fechada_em: null }] };
    // A ordem importa: a definição da conexão e a janela citam outras tabelas no corpo.
    if (/from meta_templates t/.test(sql)) {
      if (!c.modelo) return { rows: [] };
      const componentes: Array<Record<string, unknown>> = [];
      if (c.modelo.cabecalho === "TEXT") componentes.push({ type: "HEADER", format: "TEXT", text: CABECALHO });
      if (c.modelo.cabecalho === "LOCATION") componentes.push({ type: "HEADER", format: "LOCATION" });
      leiturasDoModelo += 1;
      const midia = leiturasDoModelo > 1 && c.modelo.midiaRenovada !== undefined ? c.modelo.midiaRenovada : c.modelo.midia;
      if (c.modelo.cabecalho === "IMAGE") {
        componentes.push({ type: "HEADER", format: "IMAGE", ...(midia ? { example: { header_handle: [midia] } } : {}) });
      }
      componentes.push({ type: "BODY", text: c.modelo.texto ?? CORPO });
      if (c.modelo.rodape !== undefined) componentes.push({ type: "FOOTER", text: c.modelo.rodape });
      // #4835 — modelo com botão: o corpo sozinho perderia o que o cliente toca.
      if ((c.modelo.botoes ?? []).length > 0) {
        componentes.push({ type: "BUTTONS", buttons: (c.modelo.botoes ?? []).map((text) => ({ type: "QUICK_REPLY", text })) });
      }
      return {
        rows: [{
          components: componentes,
          parameter_format: "POSITIONAL",
          status: c.modelo.status,
          category: c.modelo.categoria ?? null,
          saved_values: c.modelo.midiaSalva ? { "header:1": c.modelo.midiaSalva } : {},
        }],
      };
    }
    if (/select name, language from meta_templates/.test(sql)) {
      return c.modelo ? { rows: [{ name: "lembrete_cafeteira", language: "es" }] } : { rows: [] };
    }
    if (/from message_templates/.test(sql)) return { rows: c.texto ? [{ body: c.texto }] : [] };
    // A reconferência da janela antes do modelo pago (#4835) lê a conexão e os
    // DOIS lados da janela na mesma linha, a partir da conversa. Vem antes do
    // ramo genérico de `conversations` porque o texto traz as duas tabelas.
    if (/select s\.provider, c\.last_inbound_at, c\.last_outbound_at/.test(sql)) {
      if (c.semConversa === true) return { rows: [] };
      const ha = c.ultimoInboundHa;
      return {
        rows: [
          {
            provider: "zernio",
            last_inbound_at: ha === null || ha === undefined ? null : new Date(Date.now() - ha * HORA),
            // Um passo de retorno só existe porque já houve saída nesta conversa:
            // não é o primeiro contato, e a carência não se aplica.
            last_outbound_at: c.primeiroContato === true ? null : new Date(Date.now() - HORA),
          },
        ],
      };
    }
    if (/from channel_sessions s/.test(sql)) {
      const ha = c.ultimoInboundHa;
      return {
        rows: [{ provider: "zernio", last_inbound_at: ha === null || ha === undefined ? null : new Date(Date.now() - ha * HORA) }],
      };
    }
    if (/update job_queue/.test(sql)) return { rows: [{ id: "job-1" }] };
    if (/from conversations/.test(sql)) return { rows: [{ id: CONVERSA, channel_session_id: CANAL, archived_at: null }] };
    if (/select name, display_name from contacts/.test(sql)) {
      return { rows: c.contato ? [{ display_name: null, ...c.contato }] : [] };
    }
    if (/select custom_fields from crm_leads/.test(sql)) return { rows: c.negocio ? [{ custom_fields: c.negocio }] : [] };
    // A inscrição viva que o handler consulta ANTES do envio (guard da #1913).
    if (sql.includes("select current_node_id, status from followup_enrollments")) {
      return { rows: [{ current_node_id: "passo", status: "active" }] };
    }
    return { rows: [] };
  });
  return { query } as never;
}

/**
 * `assinador` é o seam do Storage (#5277): em produção o default assina com a
 * service role; aqui o arquivo vira uma URL previsível, sem tocar em ambiente.
 */
function deps(assinador?: (caminho: string) => Promise<string | null>, renovou = false) {
  const send = vi.fn(async (_input: Record<string, unknown>) => ({ ok: true }));
  const renovarEspelhoDosModelos = vi.fn(async (_alvo: { organizationId: string; channelSessionId: string }) => renovou);
  const completeFollowupTurn = vi.fn(async () => undefined);
  const d = {
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    crmCfg: {},
    llmCfg: {},
    knobs: {},
    channel: () => ({ send }),
    completeFollowupTurn,
    renovarEspelhoDosModelos,
    ...(assinador ? { assinadorDeMidiaDaResposta: assinador } : {}),
  } as never;
  return { d, send, completeFollowupTurn, renovarEspelhoDosModelos };
}

function resultado(completeFollowupTurn: ReturnType<typeof vi.fn>): { kind: string; reason?: string } {
  const entrada = (completeFollowupTurn.mock.calls[0] as unknown[] | undefined)?.[1] as { result: { kind: string; reason?: string } } | undefined;
  return entrada?.result ?? { kind: "(não chamou)" };
}

let criarHandler: typeof import("@/lib/agent-engine/agent/followup-turn").createFollowupTurnHandler;

beforeAll(async () => {
  ({ createFollowupTurnHandler: criarHandler } = await import("@/lib/agent-engine/agent/followup-turn"));
}, 60_000);

// Relógio fixo DENTRO da janela anti-ban de disparo: desde a #3108 o passo de IA
// lê essa janela antes do turno, e com o relógio real os casos de "a IA
// escreve" viravam adiamento depois das 22h. Só o `Date` é falso, para a
// janela de 24 h (medida contra `Date.now()`) andar junto.
beforeAll(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-10-20T15:00:00.000Z")); // terça, 12h em São Paulo
});
afterAll(() => {
  vi.useRealTimers();
});

beforeEach(() => {
  runBeforeSend.mockClear();
  runAgentTurn.mockClear();
});

describe("passo `template` apontado para um modelo aprovado do canal", () => {
  it("⭐ sai como MODELO: a cadeia sabe que é modelo e o canal recebe nome e idioma", async () => {
    const { d, send, completeFollowupTurn } = deps();
    await criarHandler(d)(job({ template_id: MODELO_ID }), fakePool({ modelo: { status: "APPROVED" }, ultimoInboundHa: 72 }), { workerId: "w1" });

    expect(runBeforeSend).toHaveBeenCalledTimes(1);
    const cadeia = runBeforeSend.mock.calls[0]![0];
    expect(cadeia.isTemplate).toBe(true);
    expect(cadeia.body).toBe(CORPO);
    expect(send.mock.calls[0]![0].template).toEqual({ name: "lembrete_cafeteira", language: "es", values: {} });
    expect(resultado(completeFollowupTurn).kind).toBe("sent");
  });

  it("modelo ainda em análise: o passo é pulado com o motivo, sem tocar na cadeia", async () => {
    const { d, completeFollowupTurn } = deps();
    await criarHandler(d)(job({ template_id: MODELO_ID }), fakePool({ modelo: { status: "PENDING" } }), { workerId: "w1" });

    expect(runBeforeSend).not.toHaveBeenCalled();
    const r = resultado(completeFollowupTurn);
    expect(r.kind).toBe("skipped");
    expect(r.reason).toContain("PENDING");
  });

  it("modelo com variável e SEM origem escolhida no passo: pulado, e o motivo diz qual", async () => {
    const { d, completeFollowupTurn } = deps();
    await criarHandler(d)(
      job({ template_id: MODELO_ID }),
      fakePool({ modelo: { status: "APPROVED", texto: "Hola {{1}}, ¿seguís interesado?" } }),
      { workerId: "w1" },
    );

    expect(runBeforeSend).not.toHaveBeenCalled();
    const r = resultado(completeFollowupTurn);
    expect(r.kind).toBe("skipped");
    expect(r.reason).toContain("{{1}} sem origem");
  });

  it("controle: texto pronto de Ajustes → Modelos continua saindo como TEXTO", async () => {
    const { d, send } = deps();
    await criarHandler(d)(job({ template_id: MODELO_ID }), fakePool({ texto: "oi, tudo bem?" }), { workerId: "w1" });

    expect(runBeforeSend).toHaveBeenCalledTimes(1);
    expect(runBeforeSend.mock.calls[0]![0].isTemplate).toBeUndefined();
    expect(send.mock.calls[0]![0].template).toBeUndefined();
  });
});

/**
 * O D3 da régua tem FOTO no cabeçalho, e o passo recusava: "não é texto". A foto
 * que vai é a do próprio modelo aprovado (o link de exemplo que o espelho da
 * conexão guarda), com o prazo do link conferido antes de sair.
 *
 * Sabotagem prevista: tirar o 4º argumento de `resolverVariaveisDoModelo` em
 * `resolveModeloAprovado` deixa vermelho o primeiro caso (o passo volta a ser pulado).
 */
describe("passo `template` com cabeçalho de IMAGEM", () => {
  const oeDaqui = (deslocamentoMs: number) => Math.floor((Date.now() + deslocamentoMs) / 1000).toString(16);
  const FOTO = (oe: string) => `https://scontent.whatsapp.net/v/t61/foto.jpg?ccb=1-7&oh=abc&oe=${oe}`;

  it("⭐ sai como modelo, com a imagem do próprio modelo no cabeçalho", async () => {
    const { d, send, completeFollowupTurn } = deps();
    const link = FOTO(oeDaqui(10 * 86_400_000));
    await criarHandler(d)(
      job({ template_id: MODELO_ID }),
      fakePool({ modelo: { status: "APPROVED", categoria: "MARKETING", cabecalho: "IMAGE", midia: link }, ultimoInboundHa: 72 }),
      { workerId: "w1" },
    );

    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0]![0].template).toEqual({
      name: "lembrete_cafeteira",
      language: "es",
      values: { "header:1": link },
    });
    expect(resultado(completeFollowupTurn).kind).toBe("sent");
  });

  it("janela aberta, marketing com IMAGEM: continua modelo, porque o texto não leva a foto", async () => {
    const { d, send } = deps();
    const link = FOTO(oeDaqui(10 * 86_400_000));
    await criarHandler(d)(
      job({ template_id: MODELO_ID }),
      fakePool({ modelo: { status: "APPROVED", categoria: "MARKETING", cabecalho: "IMAGE", midia: link }, ultimoInboundHa: 2, primeiroContato: true }),
      { workerId: "w1" },
    );

    expect(send.mock.calls[0]![0].template).toMatchObject({ values: { "header:1": link } });
  });

  it("⭐ link da foto vencido: renova o espelho e sai com o link NOVO", async () => {
    const { d, send, completeFollowupTurn, renovarEspelhoDosModelos } = deps(undefined, true);
    const novo = FOTO(oeDaqui(30 * 86_400_000));
    await criarHandler(d)(
      job({ template_id: MODELO_ID }),
      fakePool({
        modelo: { status: "APPROVED", cabecalho: "IMAGE", midia: FOTO(oeDaqui(-60_000)), midiaRenovada: novo },
        ultimoInboundHa: 72,
      }),
      { workerId: "w1" },
    );

    expect(renovarEspelhoDosModelos).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0]![0].template).toMatchObject({ values: { "header:1": novo } });
    expect(resultado(completeFollowupTurn).kind).toBe("sent");
  });

  it("link da foto vencido e a renovação não trouxe link novo: pulado com o motivo, sem chamar o canal", async () => {
    const { d, completeFollowupTurn, renovarEspelhoDosModelos } = deps(undefined, false);
    await criarHandler(d)(
      job({ template_id: MODELO_ID }),
      fakePool({ modelo: { status: "APPROVED", cabecalho: "IMAGE", midia: FOTO(oeDaqui(-60_000)) }, ultimoInboundHa: 72 }),
      { workerId: "w1" },
    );

    expect(renovarEspelhoDosModelos).toHaveBeenCalledTimes(1);
    expect(runBeforeSend).not.toHaveBeenCalled();
    const r = resultado(completeFollowupTurn);
    expect(r.kind).toBe("skipped");
    expect(r.reason).toContain("venceu");
    expect(r.reason).toContain("Sincronizar com a Meta");
  });

  it("link dentro do prazo: não pede renovação nenhuma", async () => {
    const { d, renovarEspelhoDosModelos } = deps(undefined, true);
    await criarHandler(d)(
      job({ template_id: MODELO_ID }),
      fakePool({ modelo: { status: "APPROVED", cabecalho: "IMAGE", midia: FOTO(oeDaqui(10 * 86_400_000)) }, ultimoInboundHa: 72 }),
      { workerId: "w1" },
    );

    expect(renovarEspelhoDosModelos).not.toHaveBeenCalled();
  });

  it("modelo sem a mídia de exemplo no espelho: pulado com o motivo", async () => {
    const { d, completeFollowupTurn } = deps();
    await criarHandler(d)(
      job({ template_id: MODELO_ID }),
      fakePool({ modelo: { status: "APPROVED", cabecalho: "IMAGE" }, ultimoInboundHa: 72 }),
      { workerId: "w1" },
    );

    expect(runBeforeSend).not.toHaveBeenCalled();
    expect(resultado(completeFollowupTurn).reason).toContain("mídia de exemplo");
  });
});

/**
 * A MÍDIA REAL (21/12/2026): a Meta recusa o link de exemplo do espelho na
 * entrega (131053). O link salvo no modelo (aba Modelos) vence o exemplo; o
 * link fixo do passo vence os dois. O exemplo fica como último recurso.
 */
describe("passo `template` com cabeçalho de mídia: o link real vence o de exemplo", () => {
  const oeDaqui = (deslocamentoMs: number) => Math.floor((Date.now() + deslocamentoMs) / 1000).toString(16);
  const EXEMPLO = `https://scontent.whatsapp.net/v/t61/foto.jpg?ccb=1-7&oh=abc&oe=${oeDaqui(10 * 86_400_000)}`;
  const SALVO = "https://x.supabase.co/storage/v1/object/sign/whatsapp-media/org/templates/foto.jpg?token=t";

  it("⭐ com link salvo no modelo, é ele que vai — o link da CDN de exemplo não sai", async () => {
    const { d, send, completeFollowupTurn } = deps();
    await criarHandler(d)(
      job({ template_id: MODELO_ID }),
      fakePool({ modelo: { status: "APPROVED", categoria: "MARKETING", cabecalho: "IMAGE", midia: EXEMPLO, midiaSalva: SALVO }, ultimoInboundHa: 72 }),
      { workerId: "w1" },
    );
    expect(resultado(completeFollowupTurn).kind).toBe("sent");
    expect((send.mock.calls[0]![0].template as { values: Record<string, string> }).values).toEqual({ "header:1": SALVO });
  });

  it("⭐ link fixo no passo vence o salvo e o exemplo", async () => {
    const { d, send } = deps();
    await criarHandler(d)(
      job({ template_id: MODELO_ID, template_values: { "header:1": { kind: "fixed", value: "https://cdn.exemplo/book-altus.pdf" } } }),
      fakePool({ modelo: { status: "APPROVED", categoria: "MARKETING", cabecalho: "IMAGE", midia: EXEMPLO, midiaSalva: SALVO }, ultimoInboundHa: 72 }),
      { workerId: "w1" },
    );
    expect((send.mock.calls[0]![0].template as { values: Record<string, string> }).values).toEqual({ "header:1": "https://cdn.exemplo/book-altus.pdf" });
  });

  it("link salvo vencido NÃO é motivo de recusa nem de renovação do espelho: o envio assina de novo", async () => {
    const { d, send, renovarEspelhoDosModelos } = deps();
    const vencido = SALVO.replace("token=t", `token=h.${btoa(JSON.stringify({ exp: 1 })).replace(/=+$/, "")}.s`);
    await criarHandler(d)(
      job({ template_id: MODELO_ID }),
      fakePool({ modelo: { status: "APPROVED", cabecalho: "IMAGE", midia: EXEMPLO, midiaSalva: vencido }, ultimoInboundHa: 72 }),
      { workerId: "w1" },
    );
    expect(renovarEspelhoDosModelos).not.toHaveBeenCalled();
    expect((send.mock.calls[0]![0].template as { values: Record<string, string> }).values).toEqual({ "header:1": vencido });
  });

  it("⭐ o turno já sai com o link do NOSSO storage assinado de novo (a conexão de parceiro não passa pelo sendTemplate da Meta)", async () => {
    const { d, send } = deps();
    const doTenant = `https://x.supabase.co/storage/v1/object/sign/whatsapp-media/${ORG}/templates/foto.jpg?token=velho`;
    const assinarMidiaDoNossoStorage = vi.fn(async (caminho: string) => `https://x.supabase.co/storage/v1/object/sign/whatsapp-media/${caminho}?token=novo`);
    await criarHandler({ ...(d as object), assinarMidiaDoNossoStorage } as never)(
      job({ template_id: MODELO_ID }),
      fakePool({ modelo: { status: "APPROVED", cabecalho: "IMAGE", midia: EXEMPLO, midiaSalva: doTenant }, ultimoInboundHa: 72 }),
      { workerId: "w1" },
    );
    expect(assinarMidiaDoNossoStorage).toHaveBeenCalledWith(`${ORG}/templates/foto.jpg`, undefined);
    expect((send.mock.calls[0]![0].template as { values: Record<string, string> }).values).toEqual({
      "header:1": `https://x.supabase.co/storage/v1/object/sign/whatsapp-media/${ORG}/templates/foto.jpg?token=novo`,
    });
  });

  it("valor fixo no corpo sai igual para todo contato, sem depender do negócio", async () => {
    const { d, send } = deps();
    await criarHandler(d)(
      job({ template_id: MODELO_ID, template_values: { "1": { kind: "fixed", value: "Reserva Costa Verde" } } }),
      fakePool({ modelo: { status: "APPROVED", texto: "Recebemos seu cadastro sobre o {{1}}." }, ultimoInboundHa: 72 }),
      { workerId: "w1" },
    );
    expect((send.mock.calls[0]![0].template as { values: Record<string, string> }).values).toEqual({ "1": "Reserva Costa Verde" });
  });
});

describe("plano B da mensagem por IA (`fallback_template_id`)", () => {
  const PASSO_IA = { prompt_hint: "Retomá la charla", fallback_template_id: MODELO_ID };

  it("⭐ janela de 24 h FECHADA: sai o modelo aprovado e a IA não é chamada", async () => {
    const { d, send, completeFollowupTurn } = deps();
    await criarHandler(d)(job(PASSO_IA), fakePool({ modelo: { status: "APPROVED" }, ultimoInboundHa: 30 }), { workerId: "w1" });

    expect(runAgentTurn).not.toHaveBeenCalled();
    expect(runBeforeSend.mock.calls[0]![0].isTemplate).toBe(true);
    expect(send.mock.calls[0]![0].template).toEqual({ name: "lembrete_cafeteira", language: "es", values: {} });
    expect(resultado(completeFollowupTurn).kind).toBe("sent");
  });

  it("⭐ janela ABERTA: a IA escreve, como sempre — o plano B não passa na frente", async () => {
    const { d } = deps();
    await criarHandler(d)(job(PASSO_IA), fakePool({ modelo: { status: "APPROVED" }, ultimoInboundHa: 2 }), { workerId: "w1" });

    expect(runAgentTurn).toHaveBeenCalledTimes(1);
    expect(runBeforeSend).not.toHaveBeenCalled();
  });

  it("plano B apontado para texto pronto (legado): segue para a IA, que é o que sempre fez", async () => {
    // Texto livre seria recusado pela mesma janela fechada — trocá-lo pela IA
    // não perderia nada, e pular a IA por ele seria regressão.
    const { d } = deps();
    await criarHandler(d)(job(PASSO_IA), fakePool({ texto: "oi", ultimoInboundHa: 30 }), { workerId: "w1" });

    expect(runAgentTurn).toHaveBeenCalledTimes(1);
  });
});

describe("passo `template` com variáveis, preenchidas pelo contato e pelo negócio", () => {
  const PEDIDO = "Olá {{1}}! Recebemos seu pedido: {{2}} por {{3}}.";
  const MAPA = {
    "1": { kind: "contact_first_name" },
    "2": { kind: "lead_custom", key: "produto_nome" },
    "3": { kind: "lead_custom", key: "preco_texto" },
  };
  const NEGOCIO = { produto_nome: "Cafeteira Elétrica", preco_texto: "R$ 189,90", produto: "cafeteira-eletrica" };

  it("⭐ cada {{n}} sai com o dado do contato e do negócio — no corpo e no que o canal recebe", async () => {
    const { d, send, completeFollowupTurn } = deps();
    await criarHandler(d)(
      job({ template_id: MODELO_ID, template_values: MAPA }),
      fakePool({ modelo: { status: "APPROVED", texto: PEDIDO }, contato: { name: "Maria José Pereira" }, negocio: NEGOCIO }),
      { workerId: "w1" },
    );

    expect(runBeforeSend).toHaveBeenCalledTimes(1);
    const cadeia = runBeforeSend.mock.calls[0]![0];
    expect(cadeia.isTemplate).toBe(true);
    // Os gates de conteúdo avaliam o texto que o cliente lê, não o marcador.
    expect(cadeia.body).toBe("Olá Maria! Recebemos seu pedido: Cafeteira Elétrica por R$ 189,90.");
    expect(send.mock.calls[0]![0].template).toEqual({
      name: "lembrete_cafeteira",
      language: "es",
      values: { "1": "Maria", "2": "Cafeteira Elétrica", "3": "R$ 189,90" },
    });
    expect(resultado(completeFollowupTurn).kind).toBe("sent");
  });

  it("campo vazio no negócio deste contato: pulado, sem parâmetro em branco, e o motivo nomeia o campo", async () => {
    const { d, completeFollowupTurn } = deps();
    await criarHandler(d)(
      job({ template_id: MODELO_ID, template_values: MAPA }),
      fakePool({
        modelo: { status: "APPROVED", texto: PEDIDO },
        contato: { name: "Maria" },
        negocio: { preco_texto: "R$ 189,90" },
      }),
      { workerId: "w1" },
    );

    expect(runBeforeSend).not.toHaveBeenCalled();
    const r = resultado(completeFollowupTurn);
    expect(r.kind).toBe("skipped");
    expect(r.reason).toContain('campo "produto_nome" do negócio');
  });

  it("⭐ campo vazio (o {{1}} da Macro): além de encerrar, abre UMA tarefa para a equipe ANTES de concluir o passo", async () => {
    criarTarefaDeAlerta.mockClear();
    const { d, completeFollowupTurn } = deps();
    const pool = fakePool({
      modelo: { status: "APPROVED", texto: PEDIDO },
      contato: { name: "Maria" },
      negocio: { preco_texto: "R$ 189,90" },
    }) as unknown as { query: ReturnType<typeof vi.fn> };
    await criarHandler(d)(job({ template_id: MODELO_ID, template_values: MAPA }), pool as never, { workerId: "w1" });

    expect(runBeforeSend).not.toHaveBeenCalled();
    expect(criarTarefaDeAlerta).toHaveBeenCalledTimes(1);
    const pedido = criarTarefaDeAlerta.mock.calls[0]![1];
    expect(pedido).toMatchObject({
      organizationId: ORG,
      contactId: LEAD,
      followupEnrollmentId: "11111111-1111-4111-8111-111111111111",
      followupNodeId: "passo_recusado",
      sourceKind: "followup",
      titulo: "Follow-up de {{contact.name}} parado: a mensagem não pôde sair",
    });
    expect(String(pedido.descricao)).toContain('campo "produto_nome" do negócio');
    // A busca da tarefa já aberta (sem empilhar no job reprocessado) roda antes.
    const sqls = pool.query.mock.calls.map((c) => String(c[0]));
    expect(sqls.some((s) => /from crm_tasks/.test(s))).toBe(true);
    // A tarefa nasce ANTES do desfecho do passo: o `complete` não pode pular o aviso.
    expect(criarTarefaDeAlerta.mock.invocationCallOrder[0]!).toBeLessThan(completeFollowupTurn.mock.invocationCallOrder[0]!);
    expect(resultado(completeFollowupTurn).kind).toBe("skipped");
  });

  it("controle: passo que SAI não abre tarefa nenhuma", async () => {
    criarTarefaDeAlerta.mockClear();
    const { d, completeFollowupTurn } = deps();
    await criarHandler(d)(job({ template_id: MODELO_ID }), fakePool({ modelo: { status: "APPROVED" }, ultimoInboundHa: 72 }), { workerId: "w1" });
    expect(resultado(completeFollowupTurn).kind).toBe("sent");
    expect(criarTarefaDeAlerta).not.toHaveBeenCalled();
  });

  it("contato sem nome de gente (só o número): o {{1}} do nome não sai em branco", async () => {
    const { d, completeFollowupTurn } = deps();
    await criarHandler(d)(
      job({ template_id: MODELO_ID, template_values: MAPA }),
      fakePool({ modelo: { status: "APPROVED", texto: PEDIDO }, contato: { name: "+5511987654321" }, negocio: NEGOCIO }),
      { workerId: "w1" },
    );

    expect(runBeforeSend).not.toHaveBeenCalled();
    expect(resultado(completeFollowupTurn).reason).toContain("primeiro nome do contato");
  });

  it("valor com quebra de linha vira uma linha só — a plataforma recusa parâmetro com \\n", async () => {
    const { d, send } = deps();
    await criarHandler(d)(
      job({ template_id: MODELO_ID, template_values: MAPA }),
      fakePool({
        modelo: { status: "APPROVED", texto: PEDIDO },
        contato: { name: "Ana" },
        negocio: { ...NEGOCIO, produto_nome: "Cafeteira\n   elétrica   inox" },
      }),
      { workerId: "w1" },
    );

    const enviado = send.mock.calls[0]![0].template as { values: Record<string, string> };
    expect(enviado.values["2"]).toBe("Cafeteira elétrica inox");
  });

  it("o plano B da IA não tem mapa: modelo com variável segue recusado ali", async () => {
    const { d, completeFollowupTurn } = deps();
    await criarHandler(d)(
      job({ prompt_hint: "Retomá la charla", fallback_template_id: MODELO_ID }),
      fakePool({ modelo: { status: "APPROVED", texto: PEDIDO }, ultimoInboundHa: 30, contato: { name: "Ana" }, negocio: NEGOCIO }),
      { workerId: "w1" },
    );

    expect(runBeforeSend).not.toHaveBeenCalled();
    expect(resultado(completeFollowupTurn).kind).toBe("skipped");
  });
});

/**
 * #2734 — passo de texto fixo com MÍDIA, no caminho do worker (`runFlowDrivenTurn`).
 * O outro caminho, o atalho inline, está em `lib/followup/enviar-texto-fixo.test.ts`.
 *
 * Sabotagem prevista: apagar o bloco `passo.midia !== undefined && janelaFechada(...)`
 * de `followup-turn.ts` deixa vermelho o caso da janela fechada — a mídia sai pela
 * cadeia e o canal é chamado.
 */
describe("passo de texto fixo com mídia (#2734)", () => {
  const URL_DA_MIDIA = "https://cdn.exemplo.com/oferta.png";

  it("⭐ janela de 24 h FECHADA: o passo é pulado com o motivo e o canal não é chamado — nem com o texto", async () => {
    const { d, send, completeFollowupTurn } = deps();
    await criarHandler(d)(
      job({ fixed_body: "Olha a oferta", fixed_media_url: URL_DA_MIDIA }),
      fakePool({ ultimoInboundHa: 30 }),
      { workerId: "w1" },
    );

    expect(send).not.toHaveBeenCalled();
    expect(runBeforeSend).not.toHaveBeenCalled();
    const r = resultado(completeFollowupTurn);
    expect(r.kind).toBe("skipped");
    expect(r.reason).toContain("janela de 24 horas");
  });

  it("URL de tipo não identificável: o passo é RECUSADO com o motivo, sem tocar na cadeia", async () => {
    const { d, send, completeFollowupTurn } = deps();
    await criarHandler(d)(
      job({ fixed_body: "Segue o contrato", fixed_media_url: "https://cdn.exemplo.com/contrato-sem-tipo" }),
      fakePool({ ultimoInboundHa: 2 }),
      { workerId: "w1" },
    );

    expect(send).not.toHaveBeenCalled();
    expect(runBeforeSend).not.toHaveBeenCalled();
    const r = resultado(completeFollowupTurn);
    expect(r.kind).toBe("skipped");
    expect(r.reason).toContain("imagem");
  });

  it("#2972 — o `.docx` deixou de ser recusa: sai como mídia, com o texto de legenda", async () => {
    const { d, send, completeFollowupTurn } = deps();
    await criarHandler(d)(
      job({ fixed_body: "Segue o contrato", fixed_media_url: "https://cdn.exemplo.com/contrato.docx" }),
      fakePool({ ultimoInboundHa: 2 }),
      { workerId: "w1" },
    );

    expect(send).toHaveBeenCalledTimes(1);
    expect(runBeforeSend).toHaveBeenCalled();
    const r = resultado(completeFollowupTurn);
    expect(r.kind).toBe("sent");
  });

  it("controle: janela ABERTA — sai como mídia, com o texto de legenda", async () => {
    const { d, send, completeFollowupTurn } = deps();
    await criarHandler(d)(
      job({ fixed_body: "Olha a oferta", fixed_media_url: URL_DA_MIDIA }),
      fakePool({ ultimoInboundHa: 2 }),
      { workerId: "w1" },
    );

    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0]![0]).toMatchObject({ body: "Olha a oferta", media: { url: URL_DA_MIDIA, mime: "image/png", type: "image" } });
    expect(resultado(completeFollowupTurn).kind).toBe("sent");
  });
});

/**
 * #5277 (item 1) — o ARQUIVO SUBIDO PELA TELA no passo do follow-up.
 *
 * O passo já mandava mídia por URL (#2734). Agora a tela também sobe arquivo, e
 * o grafo guarda o CAMINHO do bucket privado (`media_storage_path`): quem
 * assina é o ENVIO, na hora do disparo — uma URL assinada gravada no passo
 * morreria durante a espera de dias. Estes casos provam o caminho inteiro pelo
 * HANDLER: o caminho vira mídia assinada na bolha, com o texto de legenda, e o
 * arquivo que sumiu do Storage recusa o passo em vez de mandar texto solto.
 *
 * Sabotagem prevista: apagar a assinatura do caminho em
 * `lib/followup/midia-do-passo.ts` deixa vermelho o caso do envio; apagar a
 * conferência de posse deixa vermelho o caso da outra organização.
 */
describe("passo de texto fixo com ARQUIVO subido na tela (#5277)", () => {
  const UUID = "33333333-3333-4333-8333-333333333333";
  const CAMINHO_MP4 = `${ORG}/followups/${UUID}.mp4`;
  const CAMINHO_PNG = `${ORG}/followups/${UUID}.png`;
  const URL_ASSINADA = (caminho: string) => `https://storage.exemplo/${caminho}?assinado=1`;

  function assinador(noStorage: readonly string[]) {
    return vi.fn(async (caminho: string) =>
      noStorage.includes(caminho) ? URL_ASSINADA(caminho) : null,
    );
  }

  it("⭐ vídeo subido: sai como `video`, com a URL ASSINADA no envio e o texto de legenda", async () => {
    const assinar = assinador([CAMINHO_MP4]);
    const { d, send, completeFollowupTurn } = deps(assinar);

    await criarHandler(d)(
      job({ fixed_body: "Olha a oferta", fixed_media_storage_path: CAMINHO_MP4 }),
      fakePool({ ultimoInboundHa: 2 }),
      { workerId: "w1" },
    );

    expect(assinar).toHaveBeenCalledWith(CAMINHO_MP4);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0]![0]).toMatchObject({
      body: "Olha a oferta",
      media: { url: URL_ASSINADA(CAMINHO_MP4), mime: "video/mp4", type: "video" },
    });
    expect(resultado(completeFollowupTurn).kind).toBe("sent");
  });

  it("arquivo que SUMIU do Storage: o passo é recusado com o motivo, sem tocar na cadeia", async () => {
    const { d, send, completeFollowupTurn } = deps(assinador([]));

    await criarHandler(d)(
      job({ fixed_body: "Olha a oferta", fixed_media_storage_path: CAMINHO_PNG }),
      fakePool({ ultimoInboundHa: 2 }),
      { workerId: "w1" },
    );

    expect(send).not.toHaveBeenCalled();
    expect(runBeforeSend).not.toHaveBeenCalled();
    const r = resultado(completeFollowupTurn);
    expect(r.kind).toBe("skipped");
    expect(r.reason).toContain("não está mais no Storage");
  });

  it("caminho de outra organização: recusado ANTES de assinar (grafo forjado não entrega arquivo alheio)", async () => {
    const assinar = assinador([`outra-org/followups/${UUID}.png`]);
    const { d, send, completeFollowupTurn } = deps(assinar);

    await criarHandler(d)(
      job({ fixed_body: "Olha", fixed_media_storage_path: `outra-org/followups/${UUID}.png` }),
      fakePool({ ultimoInboundHa: 2 }),
      { workerId: "w1" },
    );

    expect(assinar).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
    const r = resultado(completeFollowupTurn);
    expect(r.kind).toBe("skipped");
    expect(r.reason).toContain("não pertence a esta empresa");
  });
});

/**
 * #4835 — a carência antes do modelo pago, no HANDLER (não na função pura).
 * Sabotagens previstas: apagar o `throw JobSettledError` da espera; apagar o
 * insert de `modelo_pago_dispensado`.
 */
describe("carência antes do modelo pago (#4835), pelo handler", () => {
  const PASSO_IA = { prompt_hint: "Retomá la charla", fallback_template_id: MODELO_ID };
  const VOLTA = { carencia_do_modelo: { esperou_em: "2026-10-20T14:59:50.000Z", espera_ms: 10_000 } };
  const eventos = (pool: { query: ReturnType<typeof vi.fn> }) =>
    pool.query.mock.calls.filter((c) => /modelo_pago_dispensado/.test(String(c[0])));
  const reagendou = (pool: { query: ReturnType<typeof vi.fn> }) =>
    pool.query.mock.calls.filter((c) => /update job_queue/.test(String(c[0])));

  it("1ª passada, modelo puro, janela fechada, primeiro contato: devolve o job e NÃO envia", async () => {
    const { d, send, completeFollowupTurn } = deps();
    const pool = fakePool({ modelo: { status: "APPROVED" }, ultimoInboundHa: null, primeiroContato: true }) as never as { query: ReturnType<typeof vi.fn> };
    await expect(criarHandler(d)(job({ template_id: MODELO_ID }), pool as never, { workerId: "w1" })).rejects.toThrow(/carência/);
    expect(send).not.toHaveBeenCalled();
    expect(runBeforeSend).not.toHaveBeenCalled();
    expect(completeFollowupTurn).not.toHaveBeenCalled();
    expect(reagendou(pool)).toHaveLength(1);
  });

  it("1ª passada, plano B da IA, janela fechada, primeiro contato: devolve o job e NÃO envia", async () => {
    const { d, send } = deps();
    const pool = fakePool({ modelo: { status: "APPROVED" }, ultimoInboundHa: null, primeiroContato: true }) as never as { query: ReturnType<typeof vi.fn> };
    await expect(criarHandler(d)(job(PASSO_IA), pool as never, { workerId: "w1" })).rejects.toThrow(/carência/);
    expect(send).not.toHaveBeenCalled();
    expect(runAgentTurn).not.toHaveBeenCalled();
    expect(reagendou(pool)).toHaveLength(1);
  });

  it("volta, modelo puro, o cliente escreveu: passo pulado, modelo não sai, e o evento é gravado", async () => {
    const { d, send, completeFollowupTurn } = deps();
    const pool = fakePool({ modelo: { status: "APPROVED" }, ultimoInboundHa: 0.001, primeiroContato: true }) as never as { query: ReturnType<typeof vi.fn> };
    await criarHandler(d)(job({ template_id: MODELO_ID, ...VOLTA }), pool as never, { workerId: "w1" });
    expect(send).not.toHaveBeenCalled();
    expect(resultado(completeFollowupTurn).kind).toBe("skipped");
    expect(eventos(pool)).toHaveLength(1);
  });

  it("volta, plano B da IA, o cliente escreveu: a IA escreve, nenhum modelo, e o evento é gravado", async () => {
    const { d, send } = deps();
    const pool = fakePool({ modelo: { status: "APPROVED" }, ultimoInboundHa: 0.001, primeiroContato: true }) as never as { query: ReturnType<typeof vi.fn> };
    await criarHandler(d)(job({ ...PASSO_IA, ...VOLTA }), pool as never, { workerId: "w1" });
    expect(send).not.toHaveBeenCalled();
    expect(runAgentTurn).toHaveBeenCalledTimes(1);
    expect(eventos(pool)).toHaveLength(1);
  });

  it("volta, janela continua fechada: o modelo sai, uma vez, sem novo reagendamento", async () => {
    const { d, send, completeFollowupTurn } = deps();
    const pool = fakePool({ modelo: { status: "APPROVED" }, ultimoInboundHa: null, primeiroContato: true }) as never as { query: ReturnType<typeof vi.fn> };
    await criarHandler(d)(job({ template_id: MODELO_ID, ...VOLTA }), pool as never, { workerId: "w1" });
    expect(send).toHaveBeenCalledTimes(1);
    expect(reagendou(pool)).toHaveLength(0);
    expect(resultado(completeFollowupTurn).kind).toBe("sent");
  });
});

/**
 * #4835, item 4 da issue — a janela JÁ ABERTA no turno.
 *
 * Aqui não há espera: o cliente escreveu antes, a janela está aberta, e modelo
 * aprovado é dinheiro jogado fora para dizer o que o texto livre diz. O passo
 * não pode ser pulado (o cliente ficaria sem a mensagem), então ele sai como
 * TEXTO — UM envio só, sem `template` na chamada do canal.
 *
 * Só modelo de MARKETING ou de UTILIDADE troca de via (#5835), e só sem botão,
 * carrossel, mídia no cabeçalho ou rodapé.
 *
 * Sabotagens previstas: devolver `enviar` sempre no ramo da janela aberta de
 * `decidirAntesDoModeloPago` deixa o primeiro caso vermelho (o canal recebe
 * `template`); voltar `modeloPodeVirarTexto` a aceitar só MARKETING deixa
 * vermelho o caso da utilidade; tirar a condição de categoria deixa vermelho o
 * caso sem categoria; tirar o `HEADER`/`FOOTER` de `modeloPerdeAlgoComoTexto`
 * deixa vermelhos os de localização e de rodapé.
 */
describe("janela de 24 h já aberta: o modelo pago não é cobrado (#4835)", () => {
  const eventos = (pool: { query: ReturnType<typeof vi.fn> }) =>
    pool.query.mock.calls.filter((c) => /modelo_pago_dispensado/.test(String(c[0])));

  it("⭐ janela aberta, modelo de MARKETING só com corpo: sai como TEXTO LIVRE, uma vez, e nenhum template", async () => {
    const { d, send, completeFollowupTurn } = deps();
    const pool = fakePool({ modelo: { status: "APPROVED", categoria: "MARKETING" }, ultimoInboundHa: 2, primeiroContato: true }) as never as {
      query: ReturnType<typeof vi.fn>;
    };
    await criarHandler(d)(job({ template_id: MODELO_ID }), pool as never, { workerId: "w1" });

    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0]![0].template).toBeUndefined();
    expect(send.mock.calls[0]![0].body).toBe(CORPO);
    expect(runBeforeSend.mock.calls[0]![0].isTemplate).toBeFalsy();
    expect(resultado(completeFollowupTurn).kind).toBe("sent");
    expect(eventos(pool)).toHaveLength(1);
    expect(eventos(pool)[0]![1]![3]).toMatchObject({ motivo: "janela_aberta" });
  });

  it("janela aberta, modelo de marketing COM botão: continua modelo aprovado — o texto perderia o que se toca", async () => {
    const { d, send, completeFollowupTurn } = deps();
    await criarHandler(d)(
      job({ template_id: MODELO_ID }),
      fakePool({ modelo: { status: "APPROVED", categoria: "MARKETING", botoes: ["Quero", "Depois"] }, ultimoInboundHa: 2, primeiroContato: true }),
      { workerId: "w1" },
    );

    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0]![0].template).toEqual({ name: "lembrete_cafeteira", language: "es", values: {} });
    expect(resultado(completeFollowupTurn).kind).toBe("sent");
  });

  const continuaModelo = async (modelo: NonNullable<Cenario["modelo"]>) => {
    const { d, send, completeFollowupTurn } = deps();
    const pool = fakePool({ modelo, ultimoInboundHa: 2, primeiroContato: true }) as never as { query: ReturnType<typeof vi.fn> };
    await criarHandler(d)(job({ template_id: MODELO_ID }), pool as never, { workerId: "w1" });

    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0]![0].template).toEqual({ name: "lembrete_cafeteira", language: "es", values: {} });
    expect(runBeforeSend.mock.calls[0]![0].isTemplate).toBe(true);
    expect(resultado(completeFollowupTurn).kind).toBe("sent");
    expect(eventos(pool)).toHaveLength(0);
  };

  it("janela aberta, modelo SEM categoria: continua modelo", () => continuaModelo({ status: "APPROVED" }));

  /**
   * #5835 — A UTILIDADE ENTRA NA MESMA TROCA.
   *
   * O #4935 trocou só MARKETING, e a razão escrita ali era de dinheiro: desde
   * 01/10/2026 a utilidade dentro da janela é tarifada, e a mensagem de serviço
   * (o texto livre) só é grátis até 1.000 por número/mês. Medido no rate card de
   * 01/10/2026, a tarifa da mensagem de SERVIÇO é a MESMA da utilidade: abaixo da
   * franquia a troca é ganho certo (grátis × tarifa), acima dela é empate exato —
   * nunca prejuízo. Por isso a utilidade passa a trocar de via pelo mesmo
   * caminho, com a mesma guarda estrutural (botão, carrossel, mídia no cabeçalho
   * e rodapé continuam modelo).
   */
  it("⭐ janela aberta, modelo de UTILIDADE só com corpo: sai como TEXTO LIVRE, uma vez, e nenhum template", async () => {
    const { d, send, completeFollowupTurn } = deps();
    const pool = fakePool({ modelo: { status: "APPROVED", categoria: "UTILITY" }, ultimoInboundHa: 2, primeiroContato: true }) as never as {
      query: ReturnType<typeof vi.fn>;
    };
    await criarHandler(d)(job({ template_id: MODELO_ID }), pool as never, { workerId: "w1" });

    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0]![0].template).toBeUndefined();
    expect(send.mock.calls[0]![0].body).toBe(CORPO);
    expect(runBeforeSend.mock.calls[0]![0].isTemplate).toBeFalsy();
    expect(resultado(completeFollowupTurn).kind).toBe("sent");
    expect(eventos(pool)).toHaveLength(1);
    expect(eventos(pool)[0]![1]![3]).toMatchObject({ motivo: "janela_aberta" });
  });

  it("janela aberta, utilidade COM botão: continua modelo — o texto perderia o que se toca", () =>
    continuaModelo({ status: "APPROVED", categoria: "UTILITY", botoes: ["Rastrear pedido"] }));

  it("janela aberta, utilidade com RODAPÉ: continua modelo — o texto não leva o rodapé", () =>
    continuaModelo({ status: "APPROVED", categoria: "UTILITY", rodape: "Pedido #4471" }));

  it("janela FECHADA, utilidade: continua modelo, como hoje", async () => {
    const { d, send, completeFollowupTurn } = deps();
    const pool = fakePool({ modelo: { status: "APPROVED", categoria: "UTILITY" }, ultimoInboundHa: 30 }) as never as {
      query: ReturnType<typeof vi.fn>;
    };
    await criarHandler(d)(job({ template_id: MODELO_ID }), pool as never, { workerId: "w1" });

    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0]![0].template).toEqual({ name: "lembrete_cafeteira", language: "es", values: {} });
    expect(resultado(completeFollowupTurn).kind).toBe("sent");
    expect(eventos(pool)).toHaveLength(0);
  });

  it("leitura da janela sem linha (conversa não resolvida): cai no caminho de hoje, sem trocar de via", async () => {
    const { d, send, completeFollowupTurn } = deps();
    const pool = fakePool({ modelo: { status: "APPROVED", categoria: "UTILITY" }, ultimoInboundHa: 2, primeiroContato: true, semConversa: true }) as never as {
      query: ReturnType<typeof vi.fn>;
    };
    await criarHandler(d)(job({ template_id: MODELO_ID }), pool as never, { workerId: "w1" });

    // Fail-open de propósito (#4835): sem leitura não há como afirmar que a
    // janela está aberta, e o passo não pode ficar sem sair.
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0]![0].template).toEqual({ name: "lembrete_cafeteira", language: "es", values: {} });
    expect(resultado(completeFollowupTurn).kind).toBe("sent");
  });

  // Cabeçalho de imagem tem caso próprio ("passo `template` com cabeçalho de
  // IMAGEM"). A localização não tem variável nem mídia de exemplo, e é ela que
  // este caso prende.
  it("janela aberta, marketing com LOCALIZAÇÃO no cabeçalho: continua modelo — o texto não leva o mapa", () =>
    continuaModelo({ status: "APPROVED", categoria: "MARKETING", cabecalho: "LOCATION" }));

  it("janela aberta, marketing com RODAPÉ: continua modelo — o texto não leva o rodapé", () =>
    continuaModelo({ status: "APPROVED", categoria: "MARKETING", rodape: "Responda SAIR para não receber" }));

  it("janela aberta, marketing com cabeçalho de TEXTO: vira texto, com o cabeçalho no corpo", async () => {
    const { d, send, completeFollowupTurn } = deps();
    await criarHandler(d)(
      job({ template_id: MODELO_ID }),
      fakePool({ modelo: { status: "APPROVED", categoria: "marketing", cabecalho: "TEXT" }, ultimoInboundHa: 2, primeiroContato: true }),
      { workerId: "w1" },
    );

    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0]![0].template).toBeUndefined();
    expect(send.mock.calls[0]![0].body).toBe(`${CABECALHO}\n\n${CORPO}`);
    expect(resultado(completeFollowupTurn).kind).toBe("sent");
  });

  it("volta da carência com o cliente tendo escrito: NÃO vira texto do modelo — seria a segunda mensagem", async () => {
    const { d, send, completeFollowupTurn } = deps();
    const pool = fakePool({ modelo: { status: "APPROVED" }, ultimoInboundHa: 0.001, primeiroContato: true }) as never as { query: ReturnType<typeof vi.fn> };
    await criarHandler(d)(
      job({ template_id: MODELO_ID, carencia_do_modelo: { esperou_em: "2026-10-20T14:59:50.000Z", espera_ms: 10_000 } }),
      pool as never,
      { workerId: "w1" },
    );

    expect(send).not.toHaveBeenCalled();
    expect(resultado(completeFollowupTurn).kind).toBe("skipped");
    expect(eventos(pool)[0]![1]![3]).toMatchObject({ motivo: "dispensar" });
  });
});
