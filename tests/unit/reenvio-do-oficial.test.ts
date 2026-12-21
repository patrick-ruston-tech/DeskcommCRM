/**
 * O REENVIO AUTOMÁTICO DO WHATSAPP OFICIAL (PR B do 7444).
 *
 * A Meta recusa a ENTREGA de um modelo do follow-up depois de aceitá-lo. Dois
 * casos têm conserto sem pessoa: o limite de marketing (131049), com o modelo de
 * UTILIDADE de reserva do passo saindo UMA vez, e a falha passageira dela (1, 2,
 * 131000, 131016), com o mesmo modelo de novo até 3 vezes (2, 10 e 30 min).
 *
 * O que este arquivo prende:
 *
 * 1. a decisão (`decidirReenvio`): reserva uma vez, tentativas com espera
 *    crescente, quarta falha vira tarefa, código sem reenvio vira tarefa;
 * 2. o agendamento: a chave por mensagem original (webhook repetido não agenda
 *    de novo), o job com a fronteira do envio original, e o "não deu" com motivo;
 * 3. o tratamento da falha: reenvio agendado não cria tarefa; o reenvio que falha
 *    de novo é reconhecido pela fila e vira tarefa com o motivo;
 * 4. a execução no worker (`executarReenvioDoOficial`): cada conferência antes
 *    de enviar, e quem recebe tarefa.
 *
 * ─── SABOTAGEM ─────────────────────────────────────────────────────────────
 * - Trocar `tentativa > MAX_TENTATIVAS` por `>=`: a terceira tentativa some.
 * - Tirar a checagem de `anterior?.usou_reserva`: a reserva sai em laço.
 * - Inserir o job antes do evento `oficial_reenvio_agendado`: o webhook repetido
 *   agenda dois reenvios (o caso da chave fica vermelho).
 * - Tirar a conferência `equipeFalou`: o caso "alguém da equipe falou" envia.
 */
import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

import {
  executarReenvioDoOficial,
  type PortasDoReenvio,
  type ReenvioOficial,
} from "@/lib/agent-engine/agent/reenvio-do-oficial";
import { tratarFalhaDoOficial } from "@/lib/followup/falha-do-oficial";
import {
  agendarReenvioDoOficial,
  decidirReenvio,
  ESPERAS_DAS_TENTATIVAS_MS,
  passoDeModeloDoGrafo,
  type PassoDeModelo,
} from "@/lib/followup/reenvio-do-oficial";

const MARKETING = "11111111-1111-4111-8111-111111111111";
const UTILIDADE = "22222222-2222-4222-8222-222222222222";
const VALORES = { "1": { kind: "contact_name" } } as never;
const VALORES_RESERVA = { "1": { kind: "contact_name" }, "2": { kind: "lead_custom", key: "empreendimento" } } as never;

const PASSO: PassoDeModelo = {
  template_id: MARKETING,
  template_values: VALORES,
  fallback_template_id: UTILIDADE,
  fallback_template_values: VALORES_RESERVA,
};

describe("decidirReenvio — limite de marketing (131049)", () => {
  it("com reserva: sai o modelo de utilidade, uma vez, na hora", () => {
    const d = decidirReenvio("131049", null, PASSO);
    expect(d).toMatchObject({
      acao: "reenviar",
      motivo: "limite_de_marketing",
      template_id: UTILIDADE,
      template_values: VALORES_RESERVA,
      usou_reserva: true,
      esperaMs: 0,
    });
  });

  it("sem reserva no passo: tarefa, com o motivo", () => {
    const { fallback_template_id: _r, fallback_template_values: _v, ...semReserva } = PASSO;
    expect(decidirReenvio("131049", null, semReserva)).toEqual({
      acao: "tarefa",
      porque: "este passo não tem modelo de utilidade de reserva.",
    });
  });

  it("a reserva também bateu no limite: tarefa, nunca outra reserva", () => {
    const anterior = { template_id: UTILIDADE, tentativa: 0, usou_reserva: true };
    expect(decidirReenvio("131049", anterior, PASSO)).toMatchObject({ acao: "tarefa" });
  });

  it("reserva igual ao modelo recusado: tarefa", () => {
    expect(decidirReenvio("131049", null, { ...PASSO, fallback_template_id: MARKETING })).toMatchObject({
      acao: "tarefa",
    });
  });

  it("passo que não é de modelo (grafo sem o nó): tarefa", () => {
    expect(decidirReenvio("131049", null, null)).toMatchObject({ acao: "tarefa" });
  });
});

describe("decidirReenvio — falha passageira (1, 2, 131000, 131016)", () => {
  it.each(["1", "2", "131000", "131016"])("%s: primeira tentativa do MESMO modelo em 2 min", (codigo) => {
    expect(decidirReenvio(codigo, null, PASSO)).toMatchObject({
      acao: "reenviar",
      motivo: "transitoria",
      template_id: MARKETING,
      template_values: VALORES,
      tentativa: 1,
      usou_reserva: false,
      esperaMs: 2 * 60_000,
    });
  });

  it("segunda e terceira com espera crescente (10 e 30 min)", () => {
    const segunda = decidirReenvio("131000", { template_id: MARKETING, tentativa: 1, usou_reserva: false }, PASSO);
    const terceira = decidirReenvio("131000", { template_id: MARKETING, tentativa: 2, usou_reserva: false }, PASSO);
    expect(segunda).toMatchObject({ tentativa: 2, esperaMs: ESPERAS_DAS_TENTATIVAS_MS[1] });
    expect(terceira).toMatchObject({ tentativa: 3, esperaMs: ESPERAS_DAS_TENTATIVAS_MS[2] });
    expect(ESPERAS_DAS_TENTATIVAS_MS).toEqual([2 * 60_000, 10 * 60_000, 30 * 60_000]);
  });

  it("depois da terceira tentativa: tarefa", () => {
    const d = decidirReenvio("2", { template_id: MARKETING, tentativa: 3, usou_reserva: false }, PASSO);
    expect(d).toEqual({ acao: "tarefa", porque: "a Meta falhou 4 vezes seguidas com esta mensagem." });
  });

  it("a reserva que falhou por passageira tenta de novo a RESERVA, e segue marcada como usada", () => {
    const anterior = { template_id: UTILIDADE, template_values: VALORES_RESERVA, tentativa: 0, usou_reserva: true };
    expect(decidirReenvio("131016", anterior, PASSO)).toMatchObject({
      acao: "reenviar",
      template_id: UTILIDADE,
      template_values: VALORES_RESERVA,
      tentativa: 1,
      usou_reserva: true,
    });
  });
});

describe("decidirReenvio — códigos sem reenvio", () => {
  it.each(["130429", "130472", "131026", ""])("%s: tarefa sem nota de reenvio", (codigo) => {
    expect(decidirReenvio(codigo, null, PASSO)).toEqual({ acao: "tarefa", porque: null });
  });
});

describe("passoDeModeloDoGrafo", () => {
  it("lê o passo de modelo com a reserva", () => {
    const graph = {
      nodes: [
        { id: "d0", type: "action", config: { mode: "template", template_id: MARKETING, fallback_template_id: UTILIDADE } },
        { id: "w1", type: "wait", config: {} },
      ],
    };
    expect(passoDeModeloDoGrafo(graph, "d0")).toEqual({ template_id: MARKETING, fallback_template_id: UTILIDADE });
  });

  it("nó de texto, de IA ou ausente: null", () => {
    const graph = { nodes: [{ id: "t", type: "action", config: { mode: "text", body: "oi" } }] };
    expect(passoDeModeloDoGrafo(graph, "t")).toBeNull();
    expect(passoDeModeloDoGrafo(graph, "nao-existe")).toBeNull();
    expect(passoDeModeloDoGrafo(null, "t")).toBeNull();
  });
});

// ─── banco de mentira (PostgREST) ──────────────────────────────────────────
type Op = { metodo: string; args: unknown[] };
type Chamada = { tabela: string; ops: Op[] };
type Resposta = { data: unknown; error: { message: string; code?: string } | null };

function fakeAdmin(responder: (c: Chamada) => Resposta) {
  const chamadas: Chamada[] = [];
  const admin = {
    from(tabela: string) {
      const chamada: Chamada = { tabela, ops: [] };
      chamadas.push(chamada);
      const builder: Record<string, unknown> = {};
      const encadear = (metodo: string) => (...args: unknown[]) => {
        chamada.ops.push({ metodo, args });
        return builder;
      };
      for (const m of ["select", "eq", "in", "neq", "or", "order", "limit", "update", "insert"]) builder[m] = encadear(m);
      builder.maybeSingle = () => {
        chamada.ops.push({ metodo: "maybeSingle", args: [] });
        return Promise.resolve(responder(chamada));
      };
      builder.then = (ok: (r: Resposta) => unknown, ko?: (e: unknown) => unknown) =>
        Promise.resolve(responder(chamada)).then(ok, ko);
      return builder;
    },
  };
  return { admin: admin as never, chamadas };
}
const tem = (c: Chamada, metodo: string) => c.ops.some((o) => o.metodo === metodo);
const argDe = (c: Chamada, metodo: string) => c.ops.find((o) => o.metodo === metodo)?.args[0];

const FRONTEIRA = { organization_id: "org-1", contact_id: "contato-1", conversation_id: "conv-1", service_revision: 3 };
const GRAFO = {
  nodes: [
    {
      id: "d0",
      type: "action",
      config: { mode: "template", template_id: MARKETING, fallback_template_id: UTILIDADE, fallback_template_values: VALORES_RESERVA },
    },
  ],
};
const AGORA = new Date("2026-12-21T13:08:00Z");

interface CenaDoBanco {
  /** A mensagem está na trilha do fluxo (envio original) ou é de um reenvio (pela fila). */
  origem: "trilha" | "reenvio";
  reenvioAnterior?: Partial<ReenvioOficial>;
  reservaJaAgendada?: boolean;
  semJobOriginal?: boolean;
  /** A falha desta mensagem já foi tratada (webhook repetido). */
  falhaJaTratada?: boolean;
  /** A leitura do grafo dá erro de banco. */
  erroNoGrafo?: boolean;
}

function responderPara(cena: CenaDoBanco) {
  return (c: Chamada): Resposta => {
    if (c.tabela === "followup_delivery_events") {
      return {
        data: cena.origem === "trilha" ? [{ enrollment_id: "insc-1", node_id: "d0", payload: { job_id: "job-d0" } }] : [],
        error: null,
      };
    }
    if (c.tabela === "send_ledger") return { data: cena.origem === "reenvio" ? [{ job_id: "job-reenvio" }] : [], error: null };
    if (c.tabela === "job_queue" && tem(c, "insert")) return { data: null, error: null };
    if (c.tabela === "job_queue") {
      if (cena.semJobOriginal) return { data: null, error: null };
      const id = c.ops.filter((o) => o.metodo === "eq").map((o) => o.args[1]);
      if (id.includes("job-reenvio")) {
        return {
          data: {
            payload: {
              mode: "reenvio_oficial",
              service_boundary: FRONTEIRA,
              reenvio: {
                enrollment_id: "33333333-3333-4333-8333-333333333333",
                node_id: "d0",
                template_id: UTILIDADE,
                motivo: "limite_de_marketing",
                tentativa: 0,
                usou_reserva: true,
                message_id_original: "msg-0",
                falhou_em: "2026-12-21T13:00:00Z",
                ...cena.reenvioAnterior,
              },
            },
          },
          error: null,
        };
      }
      return { data: { payload: { purpose: "send_message", service_boundary: FRONTEIRA } }, error: null };
    }
    if (c.tabela === "followup_enrollments")
      return { data: { id: "insc-1", status: "active", current_node_id: "w1", lead_id: "lead-1", version_id: "v-1" }, error: null };
    if (c.tabela === "followup_flow_versions")
      return cena.erroNoGrafo ? { data: null, error: { message: "timeout" } } : { data: { graph: GRAFO }, error: null };
    if (c.tabela === "followup_enrollment_events") {
      const evento = argDe(c, "insert") as { event_type: string };
      if (evento.event_type === "oficial_reenvio_agendado" && cena.reservaJaAgendada)
        return { data: null, error: { message: "duplicate key", code: "23505" } };
      if (evento.event_type === "oficial_falha_de_entrega" && cena.falhaJaTratada)
        return { data: null, error: { message: "duplicate key", code: "23505" } };
      return { data: null, error: null };
    }
    if (c.tabela === "messages") return { data: { template_name: "macro_alt_reativ_d0" }, error: null };
    if (c.tabela === "crm_tasks") return { data: [], error: null };
    return { data: null, error: null };
  };
}

const pedido = {
  organizationId: "org-1",
  contactId: "contato-1",
  messageId: "msg-1",
  codigo: "131049",
  enrollmentId: "33333333-3333-4333-8333-333333333333",
  nodeId: "d0",
  versionId: "v-1",
  leadId: "44444444-4444-4444-8444-444444444444",
  jobIdDoEnvio: "job-d0",
  anterior: null,
  agora: AGORA,
};

describe("agendarReenvioDoOficial", () => {
  it("grava a reserva por mensagem ANTES e agenda o job com a fronteira do envio original", async () => {
    const { admin, chamadas } = fakeAdmin(responderPara({ origem: "trilha" }));
    const r = await agendarReenvioDoOficial(admin, pedido);
    expect(r).toMatchObject({ agendado: true, decisao: { motivo: "limite_de_marketing", template_id: UTILIDADE } });

    const evento = chamadas.findIndex((c) => c.tabela === "followup_enrollment_events" && tem(c, "insert"));
    const job = chamadas.findIndex((c) => c.tabela === "job_queue" && tem(c, "insert"));
    expect(evento).toBeGreaterThanOrEqual(0);
    expect(job).toBeGreaterThan(evento);
    expect(argDe(chamadas[evento]!, "insert")).toMatchObject({
      event_type: "oficial_reenvio_agendado",
      idempotency_key: "reenvio-oficial:msg-1",
    });
    expect(argDe(chamadas[job]!, "insert")).toMatchObject({
      organization_id: "org-1",
      contact_id: "contato-1",
      kind: "followup_turn",
      run_after: AGORA.toISOString(),
      payload: {
        mode: "reenvio_oficial",
        service_boundary: FRONTEIRA,
        reenvio: {
          template_id: UTILIDADE,
          template_values: VALORES_RESERVA,
          motivo: "limite_de_marketing",
          usou_reserva: true,
          message_id_original: "msg-1",
          falhou_em: AGORA.toISOString(),
        },
      },
    });
  });

  it("webhook repetido (a reserva já existe): não agenda o segundo job", async () => {
    const { admin, chamadas } = fakeAdmin(responderPara({ origem: "trilha", reservaJaAgendada: true }));
    const r = await agendarReenvioDoOficial(admin, pedido);
    expect(r).toEqual({ agendado: true, decisao: null });
    expect(chamadas.some((c) => c.tabela === "job_queue" && tem(c, "insert"))).toBe(false);
  });

  it("transitória: o run_after espera 2 minutos", async () => {
    const { admin, chamadas } = fakeAdmin(responderPara({ origem: "trilha" }));
    await agendarReenvioDoOficial(admin, { ...pedido, codigo: "131000" });
    const job = chamadas.find((c) => c.tabela === "job_queue" && tem(c, "insert"))!;
    expect(argDe(job, "insert")).toMatchObject({
      run_after: new Date(AGORA.getTime() + 2 * 60_000).toISOString(),
      payload: { reenvio: { template_id: MARKETING, motivo: "transitoria", tentativa: 1 } },
    });
  });

  it("o envio original sumiu da fila: não agenda e diz por quê", async () => {
    const { admin, chamadas } = fakeAdmin(responderPara({ origem: "trilha", semJobOriginal: true }));
    const r = await agendarReenvioDoOficial(admin, pedido);
    expect(r).toMatchObject({ agendado: false });
    expect(chamadas.some((c) => c.tabela === "job_queue" && tem(c, "insert"))).toBe(false);
  });
});

describe("tratarFalhaDoOficial com reenvio", () => {
  const falha = (codigo: string, messageId = "msg-1") => ({
    organizationId: "org-1",
    channelSessionId: "canal-oficial",
    messageId,
    contactId: "contato-1",
    telefone: "+5511900000000",
    codigo,
    tituloDaMeta: "Message undeliverable",
  });

  it("131049 com reserva: reenvio agendado, NENHUMA tarefa", async () => {
    const { admin, chamadas } = fakeAdmin(responderPara({ origem: "trilha" }));
    const criarTarefa = vi.fn();
    const r = await tratarFalhaDoOficial(admin, { porta: {} as never, agora: () => AGORA, criarTarefa }, falha("131049"));
    expect(r).toBe("reenvio_agendado");
    expect(criarTarefa).not.toHaveBeenCalled();
    expect(chamadas.some((c) => c.tabela === "job_queue" && tem(c, "insert"))).toBe(true);
  });

  it("a RESERVA falhou de novo pelo limite: reconhecida pela fila, vira tarefa com o motivo", async () => {
    const { admin, chamadas } = fakeAdmin(responderPara({ origem: "reenvio" }));
    const criarTarefa = vi.fn(async () => ({ ok: true as const, tarefa_id: "t-1", assigned_to: null }));
    const r = await tratarFalhaDoOficial(admin, { porta: {} as never, agora: () => AGORA, criarTarefa }, falha("131049", "msg-2"));
    expect(r).toBe("tarefa_criada");
    expect(chamadas.some((c) => c.tabela === "job_queue" && tem(c, "insert"))).toBe(false);
    const pedidoDaTarefa = (criarTarefa.mock.calls[0] as unknown[])[1] as { descricao: string; followupEnrollmentId: string };
    expect(pedidoDaTarefa.followupEnrollmentId).toBe("33333333-3333-4333-8333-333333333333");
    expect(pedidoDaTarefa.descricao).toContain(
      "Reenvio automático não feito: o modelo de utilidade de reserva também foi recusado.",
    );
  });

  it("terceira tentativa passageira falhou: tarefa", async () => {
    const { admin } = fakeAdmin(
      responderPara({ origem: "reenvio", reenvioAnterior: { motivo: "transitoria", tentativa: 3, usou_reserva: false, template_id: MARKETING } }),
    );
    const criarTarefa = vi.fn(async () => ({ ok: true as const, tarefa_id: "t-1", assigned_to: null }));
    const r = await tratarFalhaDoOficial(admin, { porta: {} as never, agora: () => AGORA, criarTarefa }, falha("131000", "msg-3"));
    expect(r).toBe("tarefa_criada");
    const pedidoDaTarefa = (criarTarefa.mock.calls[0] as unknown[])[1] as { descricao: string };
    expect(pedidoDaTarefa.descricao).toContain("a Meta falhou 4 vezes seguidas");
  });
});

// ─── execução no worker ────────────────────────────────────────────────────
const REENVIO: ReenvioOficial = {
  enrollment_id: "33333333-3333-4333-8333-333333333333",
  node_id: "d0",
  template_id: UTILIDADE,
  motivo: "limite_de_marketing",
  tentativa: 0,
  usou_reserva: true,
  message_id_original: "msg-1",
  falhou_em: "2026-12-21T13:08:00Z",
  lead_id: null,
};

function portas(over: Partial<PortasDoReenvio> = {}) {
  const p = {
    statusDaInscricao: vi.fn(async () => "waiting_reply" as string | null),
    atendimentoAindaEoMesmo: vi.fn(async () => true),
    depoisDaFalha: vi.fn(async () => ({ clienteEscreveu: false, equipeFalou: false })),
    resolverModelo: vi.fn(async () => ({
      tipo: "modelo_aprovado" as const,
      body: "Olá Fulana, recebemos seu cadastro",
      modelo: { name: "macro_lead_confirmacao", language: "pt_BR", values: { "1": "Fulana" } },
    })),
    enviar: vi.fn(async () => "sent" as const),
    registrar: vi.fn(async () => undefined),
    avisarEquipe: vi.fn(async () => undefined),
    ...over,
  };
  return p as typeof p & PortasDoReenvio;
}

describe("executarReenvioDoOficial", () => {
  it("tudo em ordem: envia e registra", async () => {
    const p = portas();
    expect(await executarReenvioDoOficial(REENVIO, p)).toBe("enviado");
    expect(p.enviar).toHaveBeenCalledOnce();
    expect(p.registrar).toHaveBeenCalledWith("oficial_reenvio_enviado", expect.objectContaining({ modelo: "macro_lead_confirmacao" }));
    expect(p.avisarEquipe).not.toHaveBeenCalled();
  });

  it("alguém da equipe falou depois da falha: não envia, cria tarefa", async () => {
    const p = portas({ depoisDaFalha: vi.fn(async () => ({ clienteEscreveu: false, equipeFalou: true })) });
    expect(await executarReenvioDoOficial(REENVIO, p)).toBe("tarefa_equipe_falou");
    expect(p.enviar).not.toHaveBeenCalled();
    expect(p.avisarEquipe).toHaveBeenCalledOnce();
  });

  it("uma pessoa assumiu (inscrição pausada pelo atendimento): não envia, cria tarefa", async () => {
    const p = portas({ statusDaInscricao: vi.fn(async () => "paused_handoff") });
    expect(await executarReenvioDoOficial(REENVIO, p)).toBe("tarefa_pessoa_no_comando");
    expect(p.enviar).not.toHaveBeenCalled();
    expect(p.avisarEquipe).toHaveBeenCalledOnce();
  });

  it("o atendimento mudou depois da falha: não envia, cria tarefa", async () => {
    const p = portas({ atendimentoAindaEoMesmo: vi.fn(async () => false) });
    expect(await executarReenvioDoOficial(REENVIO, p)).toBe("tarefa_atendimento_mudou");
    expect(p.enviar).not.toHaveBeenCalled();
    expect(p.avisarEquipe).toHaveBeenCalledOnce();
  });

  it("o cliente escreveu: a conversa segue pelo caminho normal, nada sai e não há tarefa", async () => {
    const p = portas({ depoisDaFalha: vi.fn(async () => ({ clienteEscreveu: true, equipeFalou: false })) });
    expect(await executarReenvioDoOficial(REENVIO, p)).toBe("cliente_escreveu");
    expect(p.enviar).not.toHaveBeenCalled();
    expect(p.avisarEquipe).not.toHaveBeenCalled();
  });

  it.each(["cancelled", "dead", null])("inscrição %s: nada sai, o motivo dela vale, sem tarefa", async (status) => {
    const p = portas({ statusDaInscricao: vi.fn(async () => status) });
    expect(await executarReenvioDoOficial(REENVIO, p)).toBe("inscricao_encerrada");
    expect(p.enviar).not.toHaveBeenCalled();
    expect(p.avisarEquipe).not.toHaveBeenCalled();
  });

  it("modelo recusado ({{2}} vazio, por exemplo): tarefa com o motivo, nada sai", async () => {
    const p = portas({
      resolverModelo: vi.fn(async () => ({ tipo: "recusado" as const, motivo: 'O modelo "x" não pode sair: {{2}} vazio.' })),
    });
    expect(await executarReenvioDoOficial(REENVIO, p)).toBe("tarefa_modelo_recusado");
    expect(p.enviar).not.toHaveBeenCalled();
    expect(p.avisarEquipe).toHaveBeenCalledWith(
      expect.objectContaining({ descricao: expect.stringContaining("{{2}} vazio") }),
    );
  });

  it("a cadeia de guardas vetou (bloqueio, opt-out): tarefa", async () => {
    const p = portas({ enviar: vi.fn(async () => "skipped" as const) });
    expect(await executarReenvioDoOficial(REENVIO, p)).toBe("tarefa_envio_vetado");
    expect(p.avisarEquipe).toHaveBeenCalledOnce();
  });

  it("adiado pela janela de horário: o job volta depois, nada é registrado agora", async () => {
    const p = portas({ enviar: vi.fn(async () => "deferred" as const) });
    expect(await executarReenvioDoOficial(REENVIO, p)).toBe("adiado");
    expect(p.registrar).not.toHaveBeenCalled();
    expect(p.avisarEquipe).not.toHaveBeenCalled();
  });
});

describe("avisoDoPassoRecusado — o {{1}} vazio não encerra mais calado", () => {
  it("leva o motivo da recusa e diz o que fazer", async () => {
    const { avisoDoPassoRecusado } = await import("@/lib/agent-engine/agent/reenvio-do-oficial");
    const aviso = avisoDoPassoRecusado(
      'O modelo "macro_lead_confirmacao" não pode sair: {{2}} vazio neste contato (campo do negócio "empreendimento")',
    );
    expect(aviso.titulo).toBe("Follow-up de {{contact.name}} parado: a mensagem não pôde sair");
    expect(aviso.descricao).toContain('{{2}} vazio neste contato (campo do negócio "empreendimento").');
    expect(aviso.descricao).toContain("O follow-up deste contato foi encerrado.");
  });
});

describe("o passo de modelo aceita a reserva de utilidade", () => {
  it("o schema do passo guarda o modelo de reserva e as variáveis dele", async () => {
    const { actionConfigSchema } = await import("@/lib/followup/graph-schema");
    const r = actionConfigSchema.safeParse({
      mode: "template",
      template_id: MARKETING,
      fallback_template_id: UTILIDADE,
      fallback_template_values: { "1": { kind: "contact_name" } },
    });
    expect(r.success).toBe(true);
  });

  it("a reserva entra nos modelos citados (o publish confere que ela existe)", async () => {
    const { idsDeModeloCitados } = await import("@/lib/followup/modelos-citados");
    const ids = idsDeModeloCitados([
      { id: "d0", type: "action", config: { mode: "template", template_id: MARKETING, fallback_template_id: UTILIDADE } },
    ] as never);
    expect(ids.sort()).toEqual([MARKETING, UTILIDADE].sort());
  });
});

describe("o teto soma na cadeia inteira (1 reserva + 3 tentativas, nunca mais)", () => {
  it("três passageiras no marketing, depois 131049: a reserva sai SEM zerar o contador", () => {
    const anterior = { template_id: MARKETING, tentativa: 3, usou_reserva: false };
    expect(decidirReenvio("131049", anterior, PASSO)).toMatchObject({
      acao: "reenviar",
      template_id: UTILIDADE,
      tentativa: 3,
      usou_reserva: true,
    });
  });

  it("e a reserva que falha por passageira já não tem tentativa: tarefa", () => {
    const anterior = { template_id: UTILIDADE, tentativa: 3, usou_reserva: true };
    expect(decidirReenvio("131000", anterior, PASSO)).toMatchObject({ acao: "tarefa" });
  });
});

describe("tratarFalhaDoOficial — repetição e erro no agendamento", () => {
  const falhaDe = (codigo: string) => ({
    organizationId: "org-1",
    channelSessionId: "canal-oficial",
    messageId: "msg-1",
    contactId: "contato-1",
    telefone: "+5511900000000",
    codigo,
    tituloDaMeta: null,
  });

  it("webhook repetido da mesma falha: ja_tratada, nenhum job novo", async () => {
    const { admin, chamadas } = fakeAdmin(responderPara({ origem: "trilha", falhaJaTratada: true }));
    const r = await tratarFalhaDoOficial(admin, { porta: {} as never, agora: () => AGORA, criarTarefa: vi.fn() }, falhaDe("131049"));
    expect(r).toBe("ja_tratada");
    expect(chamadas.some((c) => c.tabela === "job_queue" && tem(c, "insert"))).toBe(false);
  });

  it("erro de banco ao agendar: a tarefa nasce com o motivo, o aviso não some", async () => {
    const { admin } = fakeAdmin(responderPara({ origem: "trilha", erroNoGrafo: true }));
    const criarTarefa = vi.fn(async () => ({ ok: true as const, tarefa_id: "t-1", assigned_to: null }));
    const r = await tratarFalhaDoOficial(admin, { porta: {} as never, agora: () => AGORA, criarTarefa }, falhaDe("131049"));
    expect(r).toBe("tarefa_criada");
    const pedidoDaTarefa = (criarTarefa.mock.calls[0] as unknown[])[1] as { descricao: string };
    expect(pedidoDaTarefa.descricao).toContain("Reenvio automático não feito: não foi possível agendar o reenvio.");
  });
});
