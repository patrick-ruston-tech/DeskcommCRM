/**
 * O REENVIO AUTOMÁTICO DO OFICIAL RESPEITA A OPÇÃO "ENVIAR COM A CONVERSA ATRIBUÍDA".
 *
 * ## O defeito (caso real, 25/12/2026)
 *
 * O D7 de uma régua do oficial saiu numa conversa atribuída a uma pessoa — o
 * fluxo tem `send_when_assigned` ligado ("envio fixo liberado pela opção do
 * fluxo"). A Meta devolveu 131000 (falha passageira), o reenvio 1 de 3 foi
 * agendado e, na hora de sair, foi PULADO como "contato silenciado": a checagem
 * da opção lia `payload.followup_enrollment_id`, e o job de reenvio leva a
 * inscrição em `payload.reenvio.enrollment_id`. Sem inscrição, a opção nunca
 * valia para o reenvio. Virou tarefa (não ficou calado), mas a mensagem não saiu.
 *
 * ## O que este arquivo prende (turno inteiro, pelo handler real)
 *
 * 1. ⭐ o caso de hoje: conversa com dono, opção ligada → o reenvio SAI, pela
 *    cadeia, como modelo; sem tarefa;
 * 2. opção desligada → continua pulado e vira tarefa (a correção não alarga nada);
 * 3. contato vetado (opt-out de IA, handoff forçado, bloqueado ou contato
 *    interno — o mesmo veto em `lerEstadoDoComando`) → pulado, tarefa;
 * 4. a cadeia continua valendo depois da liberação: `stop` e `lgpd` vetam → não
 *    sai, tarefa;
 * 5. uma pessoa da equipe falou depois da falha → não reenvia, tarefa, e nem
 *    chega à cadeia;
 * 6. `inscricaoDoEnvio`: lê as duas formas de payload, e só elas.
 *
 * ## Sabotagem
 *
 * Voltar `sendFixedOutbound` a ler só `job.payload.followup_enrollment_id`
 * deixa o caso 1 vermelho (o reenvio volta a ser pulado).
 *
 * ## O que NÃO prova
 *
 * Postgres real e a plataforma: o pool é de mentira e responde por padrão de SQL.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import type { JobRow } from "@/lib/agent-engine/queue/queue";

const h = vi.hoisted(() => ({
  runBeforeSend: vi.fn(),
  isLeadInHandoff: vi.fn(async () => true),
  criarTarefaDeAlerta: vi.fn(),
}));

vi.mock("@/lib/agent-engine/guardrails/before-send", () => ({ runBeforeSend: h.runBeforeSend }));
vi.mock("@/lib/agent-engine/agent/human-handoff", () => ({ isLeadInHandoff: h.isLeadInHandoff }));
vi.mock("@/lib/agent-engine/edge/crm/get-lead-context", () => ({
  getLeadContext: vi.fn(async () => ({
    ok: true,
    context: { contact: { is_blocked: false } },
    lgpd: { isAnonymized: false, isProspecting: false, legalBasis: {} },
  })),
}));
vi.mock("@/lib/tarefas/tarefa-de-alerta", () => ({ criarTarefaDeAlerta: h.criarTarefaDeAlerta }));
vi.mock("@/lib/db", () => ({ criarPorta: (pool: unknown) => pool }));
vi.mock("@/lib/agent-engine/edge/crm/send-ledger", () => ({
  resultadoDoEnvioDoFollowup: vi.fn(async () => ({ kind: "sent" })),
}));

import { inscricaoDoEnvio } from "@/lib/agent-engine/agent/reenvio-do-oficial";

const ORG = "org-1";
const LEAD = "lead-1";
const CONVERSA = "conversa-1";
const CANAL = "canal-1";
const INSCRICAO = "33333333-3333-4333-8333-333333333333";
const MODELO_ID = "22222222-2222-4222-8222-222222222222";
const CORPO = "Olá! Passando para saber se ficou alguma dúvida sobre o empreendimento.";

const boundary = { organization_id: ORG, contact_id: LEAD, conversation_id: CONVERSA, service_revision: 1, demanda_id: null, demanda_revision: null };

const REENVIO = {
  enrollment_id: INSCRICAO,
  node_id: "d7",
  template_id: MODELO_ID,
  motivo: "transitoria",
  tentativa: 1,
  usou_reserva: false,
  message_id_original: "msg-original",
  falhou_em: "2026-12-25T12:40:23.636Z",
  lead_id: null,
};

function jobDoReenvio(): JobRow {
  return {
    id: "job-reenvio",
    organization_id: ORG,
    contact_id: LEAD,
    kind: "followup_turn",
    source_event_id: null,
    // A forma que `agendarReenvioDoOficial` grava: sem `followup_enrollment_id`.
    payload: { mode: "reenvio_oficial", service_boundary: boundary, reenvio: REENVIO },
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

interface Cenario {
  /** `followup_flow_pointers.send_when_assigned` do fluxo da inscrição */
  opcao: boolean;
  /** força humana, opt-out de IA, bloqueado ou contato interno */
  contatoVetado?: boolean;
  /** uma pessoa da equipe mandou mensagem depois da falha */
  equipeFalou?: boolean;
}

function fakePool(c: Cenario) {
  const sqls: Array<{ sql: string; params: unknown[] }> = [];
  const query = vi.fn(async (sql: string, params: unknown[] = []): Promise<{ rows: Array<Record<string, unknown>> }> => {
    sqls.push({ sql, params });
    if (sql.includes("d.fechada_em::text")) return { rows: [{ ...boundary, status: "open", demanda_fechada_em: null }] };
    // O alvo do reenvio (conversa + conexão). Antes do ramo de `conversations`.
    if (sql.includes("to_jsonb(cs)->>'archived_at'")) {
      return { rows: [{ channel_session_id: CANAL, archived_at: null, canal_desativado: null }] };
    }
    if (sql.includes("select status from followup_enrollments")) return { rows: [{ status: "active" }] };
    if (sql.includes("exists(select 1 from messages")) {
      return { rows: [{ cliente: false, equipe: c.equipeFalou === true }] };
    }
    if (sql.includes("select p.send_when_assigned")) return { rows: [{ send_when_assigned: c.opcao }] };
    // O estado do comando cita `conversations`: vem antes do ramo genérico.
    if (sql.includes("as contato_vetado")) {
      return { rows: [{ contato_vetado: c.contatoVetado === true, com_dono: true, outro_silenciado: false }] };
    }
    if (/from meta_templates t/.test(sql)) {
      return {
        rows: [{
          components: [{ type: "BODY", text: CORPO }],
          parameter_format: "POSITIONAL",
          status: "APPROVED",
          category: "MARKETING",
          saved_values: {},
        }],
      };
    }
    if (/select name, language from meta_templates/.test(sql)) return { rows: [{ name: "macro_lead_d7", language: "pt_BR" }] };
    if (/select s\.provider, c\.last_inbound_at, c\.last_outbound_at/.test(sql)) {
      return { rows: [{ provider: "zernio", last_inbound_at: null, last_outbound_at: new Date(Date.now() - 3_600_000) }] };
    }
    if (/from channel_sessions s/.test(sql)) return { rows: [{ provider: "zernio", last_inbound_at: null }] };
    if (/from conversations/.test(sql)) return { rows: [{ id: CONVERSA, channel_session_id: CANAL, archived_at: null }] };
    return { rows: [] };
  });
  return { pool: { query } as never, sqls };
}

function deps() {
  const send = vi.fn(async (_input: Record<string, unknown>) => ({ ok: true }));
  const completeFollowupTurn = vi.fn(async () => undefined);
  const d = {
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    crmCfg: {},
    llmCfg: {},
    knobs: {},
    channel: () => ({ send }),
    completeFollowupTurn,
    renovarEspelhoDosModelos: vi.fn(async () => false),
  } as never;
  return { d, send, completeFollowupTurn };
}

/** Os eventos que o reenvio gravou na linha do tempo da inscrição. */
function eventos(sqls: Array<{ sql: string; params: unknown[] }>): string[] {
  return sqls
    .filter((s) => s.sql.includes("insert into followup_enrollment_events"))
    .map((s) => String(s.params[3]));
}

const sai = async (args: Record<string, unknown>) => {
  await (args.send as (b: string) => Promise<unknown>)(args.body as string);
  return { status: "sent", outcome: { kind: "sent" }, trace: [] };
};

let criarHandler: typeof import("@/lib/agent-engine/agent/followup-turn").createFollowupTurnHandler;

beforeAll(async () => {
  ({ createFollowupTurnHandler: criarHandler } = await import("@/lib/agent-engine/agent/followup-turn"));
}, 60_000);

// Relógio fixo dentro do horário comercial (a cadeia é falsa, mas o turno lê a hora).
beforeAll(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-12-25T12:42:00.000Z"));
});
afterAll(() => {
  vi.useRealTimers();
});

beforeEach(() => {
  h.runBeforeSend.mockReset();
  h.runBeforeSend.mockImplementation(sai);
  h.isLeadInHandoff.mockReset();
  h.isLeadInHandoff.mockResolvedValue(true);
  h.criarTarefaDeAlerta.mockReset();
  h.criarTarefaDeAlerta.mockResolvedValue({ ok: true, tarefa_id: "t-1", assigned_to: null });
});

describe("reenvio do oficial numa conversa atribuída a uma pessoa", () => {
  it("⭐ o caso de 25/12: opção do fluxo ligada → o reenvio SAI como modelo, pela cadeia, sem tarefa", async () => {
    const { d, send, completeFollowupTurn } = deps();
    const { pool, sqls } = fakePool({ opcao: true });
    await criarHandler(d)(jobDoReenvio(), pool, { workerId: "w1" });

    // A opção foi lida PELA INSCRIÇÃO DO REENVIO.
    const leitura = sqls.find((s) => s.sql.includes("select p.send_when_assigned"));
    expect(leitura?.params).toEqual([ORG, INSCRICAO]);
    expect(h.runBeforeSend).toHaveBeenCalledTimes(1);
    expect(h.runBeforeSend.mock.calls[0]![0].isTemplate).toBe(true);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0]![0].template).toMatchObject({ name: "macro_lead_d7", language: "pt_BR" });
    expect(eventos(sqls)).toContain("oficial_reenvio_enviado");
    expect(h.criarTarefaDeAlerta).not.toHaveBeenCalled();
    // O reenvio é avulso: não conclui passo da régua.
    expect(completeFollowupTurn).not.toHaveBeenCalled();
  });

  it("controle: opção desligada → continua pulado, e vira tarefa", async () => {
    const { d, send } = deps();
    const { pool, sqls } = fakePool({ opcao: false });
    await criarHandler(d)(jobDoReenvio(), pool, { workerId: "w1" });

    expect(h.runBeforeSend).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
    expect(eventos(sqls)).toContain("oficial_reenvio_nao_enviado");
    expect(h.criarTarefaDeAlerta).toHaveBeenCalledOnce();
  });

  it("contato vetado (opt-out, handoff forçado, bloqueado ou interno) → não sai, mesmo com a opção", async () => {
    const { d, send } = deps();
    const { pool, sqls } = fakePool({ opcao: true, contatoVetado: true });
    await criarHandler(d)(jobDoReenvio(), pool, { workerId: "w1" });

    // O veto veio do estado do contato, lido para ESTE contato.
    expect(sqls.find((s) => s.sql.includes("as contato_vetado"))?.params).toEqual([ORG, LEAD]);
    expect(h.runBeforeSend).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
    expect(eventos(sqls)).toContain("oficial_reenvio_nao_enviado");
    expect(h.criarTarefaDeAlerta).toHaveBeenCalledOnce();
  });

  it.each(["stop", "lgpd"])("a cadeia continua valendo depois da liberação: o gate %s veta → não sai, tarefa", async (gate) => {
    h.runBeforeSend.mockImplementation(async () => ({ status: "vetoed", code: gate, trace: [] }));
    const { d, send } = deps();
    const { pool, sqls } = fakePool({ opcao: true });
    await criarHandler(d)(jobDoReenvio(), pool, { workerId: "w1" });

    expect(h.runBeforeSend).toHaveBeenCalledTimes(1);
    expect(send).not.toHaveBeenCalled();
    expect(eventos(sqls)).toContain("oficial_reenvio_nao_enviado");
    expect(h.criarTarefaDeAlerta).toHaveBeenCalledOnce();
  });

  it("uma pessoa da equipe falou depois da falha → não reenvia, tarefa, e nem chega à cadeia", async () => {
    const { d, send } = deps();
    const { pool, sqls } = fakePool({ opcao: true, equipeFalou: true });
    await criarHandler(d)(jobDoReenvio(), pool, { workerId: "w1" });

    // Parou antes do envio: nem a opção do fluxo foi consultada.
    expect(sqls.some((s) => s.sql.includes("select p.send_when_assigned"))).toBe(false);
    expect(eventos(sqls)).toContain("oficial_reenvio_nao_enviado");
    expect(h.runBeforeSend).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
    expect(h.criarTarefaDeAlerta).toHaveBeenCalledOnce();
  });
});

describe("inscricaoDoEnvio", () => {
  it("passo comum: `followup_enrollment_id`", () => {
    expect(inscricaoDoEnvio({ followup_enrollment_id: "e-1", node_id: "d0" })).toBe("e-1");
  });

  it("reenvio do oficial: `reenvio.enrollment_id`", () => {
    expect(inscricaoDoEnvio({ mode: "reenvio_oficial", reenvio: REENVIO })).toBe(INSCRICAO);
  });

  it("`reenvio` sem o modo do reenvio não conta; payload sem inscrição devolve null", () => {
    expect(inscricaoDoEnvio({ reenvio: REENVIO })).toBeNull();
    expect(inscricaoDoEnvio({ mode: "reenvio_oficial", reenvio: { enrollment_id: 7 } })).toBeNull();
    expect(inscricaoDoEnvio({})).toBeNull();
    expect(inscricaoDoEnvio(null)).toBeNull();
  });
});
