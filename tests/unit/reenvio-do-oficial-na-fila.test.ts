/**
 * O REENVIO DO OFICIAL QUE A FILA DESCARTA NÃO SOME CALADO (PR B do 7444).
 *
 * O worker confere o atendimento (`withServiceJob`) ANTES de chamar o handler.
 * Se uma pessoa assumiu ou a conversa foi encerrada entre a falha e o reenvio,
 * a fila descarta o job e o código do reenvio nem roda — e a falha original
 * tinha segurado a tarefa à espera dele. Este arquivo prende:
 *
 * 1. reenvio descartado por atendimento obsoleto: job cancelado e TAREFA, sem o
 *    aviso de "retorno combinado descartado" (que conta outra história);
 * 2. reenvio que morre esgotando as tentativas da fila: tarefa;
 * 3. falha comum do reenvio (ainda com tentativas): volta para a fila, sem tarefa;
 * 4. `followup_turn` comum segue o caminho de antes;
 * 5. tarefa já aberta para o mesmo motivo: não empilha outra;
 * 6. sem tarefa possível, o aviso vai para a Central.
 *
 * ─── SABOTAGEM ─────────────────────────────────────────────────────────────
 * - Tirar o desvio `ehReenvioDoOficial` de `disporJobAposFalha`: o caso 1 cai em
 *   `descartarFollowupObsoleto` e fica vermelho.
 * - Tirar a busca da tarefa aberta de `avisarEquipeDoFollowup`: o caso 5 cria a
 *   segunda tarefa.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

// vi.mock sobe para o topo do arquivo: os dublês têm de subir junto.
const { criarTarefaDeAlerta, descartarFollowupObsoleto } = vi.hoisted(() => ({
  criarTarefaDeAlerta: vi.fn(),
  descartarFollowupObsoleto: vi.fn(async () => undefined),
}));
vi.mock("@/lib/tarefas/tarefa-de-alerta", () => ({ criarTarefaDeAlerta }));
vi.mock("@/lib/db", () => ({ criarPorta: (pool: unknown) => pool }));
vi.mock("@/lib/atendimento/descartar-followup-obsoleto", () => ({ descartarFollowupObsoleto }));
vi.mock("@/lib/atendimento/aviso-caso-obsoleto", () => ({ avisarRespostaDeCasoObsoleto: vi.fn() }));
vi.mock("@/lib/agent-engine/agent/human-cases", () => ({ registrarRetornoNaoEnviado: vi.fn() }));

import { avisarEquipeDoFollowup } from "@/lib/agent-engine/agent/aviso-da-equipe-do-followup";
import { StaleServiceBoundaryError } from "@/lib/atendimento/fronteira";
import { disporJobAposFalha } from "@/workers/agent-worker/dispor-job-apos-falha";

const REENVIO = {
  enrollment_id: "33333333-3333-4333-8333-333333333333",
  node_id: "d0",
  template_id: "22222222-2222-4222-8222-222222222222",
  motivo: "transitoria",
  tentativa: 1,
  usou_reserva: false,
  message_id_original: "msg-1",
  falhou_em: "2026-12-21T13:08:00Z",
  lead_id: "44444444-4444-4444-8444-444444444444",
};

function job(payload: Record<string, unknown>) {
  return {
    id: "job-1",
    organization_id: "org-1",
    contact_id: "contato-1",
    kind: "followup_turn",
    payload,
    claim_acquired_at: "2026-12-21T13:10:00.000000+00:00",
    locked_by: "w1",
  } as never;
}

/** pg de mentira: responde por padrão de SQL e grava tudo. */
function fakePool(o: { tarefaAberta?: boolean; statusDoJob?: string } = {}) {
  const sqls: string[] = [];
  const query = vi.fn(async (sql: string) => {
    sqls.push(sql);
    if (/from crm_tasks/.test(sql)) return { rows: o.tarefaAberta ? [{ id: "t-aberta" }] : [] };
    if (/update job_queue/.test(sql)) return { rows: [{ id: "job-1", status: o.statusDoJob ?? "cancelled" }] };
    if (/with updated as/.test(sql)) return { rows: [{ id: "job-1", status: o.statusDoJob ?? "pending" }] };
    return { rows: [] };
  });
  return { pool: { query } as never, sqls };
}

const log = { warn: vi.fn() };

beforeEach(() => {
  criarTarefaDeAlerta.mockReset();
  criarTarefaDeAlerta.mockResolvedValue({ ok: true, tarefa_id: "t-1", assigned_to: null });
  descartarFollowupObsoleto.mockClear();
});

describe("disporJobAposFalha — o reenvio do oficial", () => {
  it("atendimento mudou antes do reenvio: cancela e abre TAREFA, sem o aviso de retorno descartado", async () => {
    const { pool, sqls } = fakePool();
    await disporJobAposFalha(pool, job({ mode: "reenvio_oficial", reenvio: REENVIO }), "w1", new StaleServiceBoundaryError(), false, log);
    expect(descartarFollowupObsoleto).not.toHaveBeenCalled();
    expect(sqls.some((s) => /update job_queue/.test(s))).toBe(true);
    expect(criarTarefaDeAlerta).toHaveBeenCalledOnce();
    const pedido = (criarTarefaDeAlerta.mock.calls[0] as unknown[])[1] as Record<string, unknown>;
    expect(pedido).toMatchObject({
      organizationId: "org-1",
      contactId: "contato-1",
      leadId: REENVIO.lead_id,
      followupEnrollmentId: REENVIO.enrollment_id,
      followupNodeId: "falha_oficial:reenvio",
      sourceKind: "followup",
    });
    expect(String(pedido.descricao)).toContain("o atendimento desta conversa mudou");
  });

  it("morreu esgotando as tentativas da fila: tarefa", async () => {
    const { pool } = fakePool({ statusDoJob: "dead" });
    await disporJobAposFalha(pool, job({ mode: "reenvio_oficial", reenvio: REENVIO }), "w1", new Error("canal indisponível"), false, log);
    expect(criarTarefaDeAlerta).toHaveBeenCalledOnce();
    expect(String(((criarTarefaDeAlerta.mock.calls[0] as unknown[])[1] as { descricao: string }).descricao)).toContain(
      "falhou em todas as tentativas da fila",
    );
  });

  it("falhou mas ainda tem tentativa na fila: volta para a fila, sem tarefa", async () => {
    const { pool } = fakePool({ statusDoJob: "pending" });
    await disporJobAposFalha(pool, job({ mode: "reenvio_oficial", reenvio: REENVIO }), "w1", new Error("timeout"), false, log);
    expect(criarTarefaDeAlerta).not.toHaveBeenCalled();
  });

  it("followup_turn comum com atendimento obsoleto: segue o descarte de sempre", async () => {
    const { pool } = fakePool();
    await disporJobAposFalha(pool, job({ followup_enrollment_id: "x", node_id: "d0" }), "w1", new StaleServiceBoundaryError(), false, log);
    expect(descartarFollowupObsoleto).toHaveBeenCalledOnce();
    expect(criarTarefaDeAlerta).not.toHaveBeenCalled();
  });
});

describe("avisarEquipeDoFollowup", () => {
  const aviso = {
    organizationId: "org-1",
    contactId: "contato-1",
    leadId: null,
    enrollmentId: REENVIO.enrollment_id,
    marcador: "passo_recusado",
    origem: "passo_recusado",
    tituloNaCentral: "Uma mensagem do follow-up não pôde sair",
    titulo: "Follow-up de {{contact.name}} parado: a mensagem não pôde sair",
    descricao: "A mensagem do follow-up não foi enviada.",
  };

  it("tarefa já aberta para o mesmo motivo: não empilha outra (job reprocessado)", async () => {
    const { pool } = fakePool({ tarefaAberta: true });
    expect(await avisarEquipeDoFollowup(pool, log, aviso)).toBe("tarefa_ja_aberta");
    expect(criarTarefaDeAlerta).not.toHaveBeenCalled();
  });

  it("sem tarefa aberta: cria", async () => {
    const { pool } = fakePool();
    expect(await avisarEquipeDoFollowup(pool, log, aviso)).toBe("tarefa_criada");
    expect(criarTarefaDeAlerta).toHaveBeenCalledOnce();
  });

  it("a tarefa não nasce: o aviso vai para a Central", async () => {
    criarTarefaDeAlerta.mockResolvedValue({ ok: false, codigo: "falha" });
    const { pool, sqls } = fakePool();
    expect(await avisarEquipeDoFollowup(pool, log, aviso)).toBe("aviso_na_central");
    expect(sqls.some((s) => /insert into agent_inbox_items/.test(s))).toBe(true);
  });
});
