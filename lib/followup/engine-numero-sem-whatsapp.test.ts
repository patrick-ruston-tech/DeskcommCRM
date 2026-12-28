/**
 * NÚMERO SEM WHATSAPP NÃO RECEBE O PRÓXIMO PASSO (Macro, 18/12 e 20/12).
 *
 * O Luiz Edmundo falhou duas vezes com 131026: o número não tem WhatsApp, e a
 * régua mandou de novo. Depois da primeira recusa o número fica marcado no
 * contato (`lib/followup/falha-do-oficial.ts`), e o motor encerra a inscrição
 * no próximo passo de ENVIO em vez de mandar.
 *
 * ─── SABOTAGEM ─────────────────────────────────────────────────────────────
 * - Tirar a checagem de `numeroRecusadoNoOficial` em `processEnrollment`: o
 *   primeiro caso fica vermelho (o passo é enfileirado).
 * - Barrar qualquer nó, não só `action`: o caso da espera fica vermelho.
 */
import { describe, expect, it, vi } from "vitest";

import { avancarEnrollmentAtivo, type AdminClient, type TickDeps } from "./engine";
import type { FlowGraph } from "./graph-schema";
import type { EnrollmentRow } from "./node-handlers";

const NOW = new Date("2026-12-21T12:00:00.000Z");

const GRAFO = {
  nodes: [
    { id: "trigger-1", type: "trigger", config: { kind: "manual" } },
    { id: "action-d1", type: "action", config: { mode: "text", body: "oi de novo" } },
    { id: "wait-1", type: "wait", config: { mode: "fixed", duration_ms: 86_400_000 } },
    { id: "end-1", type: "end", config: { outcome: "exhausted" } },
  ],
  edges: [
    { id: "e1", source: "trigger-1", target: "action-d1", priority: 0, condition: { type: "always" } },
    { id: "e2", source: "action-d1", target: "wait-1", priority: 0, condition: { type: "always" } },
    { id: "e3", source: "wait-1", target: "end-1", priority: 0, condition: { type: "always" } },
  ],
} as unknown as FlowGraph;

function inscricao(no: string): EnrollmentRow {
  return {
    id: "enr-1",
    organization_id: "org-1",
    pointer_id: "ptr-1",
    version_id: "ver-1",
    contact_id: "contact-1",
    conversation_id: "conv-1",
    current_node_id: no,
    status: "active",
    next_eval_at: NOW.toISOString(),
    claimed_until: null,
    attempts: 0,
    max_attempts: 5,
    last_error: null,
    steps_taken: 1,
    outcome: null,
    cancel_reason: null,
    started_at: "2026-12-20T12:00:00.000Z",
    completed_at: null,
    updated_at: NOW.toISOString(),
  };
}

function montar(recusado: boolean) {
  const patches: Array<Record<string, unknown>> = [];
  const eventos: Array<Record<string, unknown>> = [];
  const jobs: unknown[] = [];
  const db = {
    numeroRecusadoNoOficial: vi.fn(async () => recusado),
    loadFlowGraph: vi.fn(async () => GRAFO),
    loadLeadFacts: vi.fn(async () => ({ lead_stage: null, tags: [] })),
    loadEnrollmentEvents: vi.fn(async () => []),
    loadFlowPointerName: vi.fn(async () => "Régua"),
    insertEnrollmentEvent: vi.fn(async (e: Record<string, unknown>) => {
      eventos.push(e);
      return { inserted: true };
    }),
    updateEnrollment: vi.fn(async (_id: string, _org: string, patch: Record<string, unknown>) => {
      patches.push(patch);
    }),
    insertDeadInboxItem: vi.fn(async () => {}),
  } as unknown as AdminClient;
  const deps: TickDeps = {
    db,
    clock: () => NOW,
    enqueueJob: async (j: unknown) => {
      jobs.push(j);
    },
  } as TickDeps;
  return { deps, patches, eventos, jobs, db };
}

describe("o motor não manda passo para número já recusado pelo oficial", () => {
  it("número marcado: a inscrição é encerrada com o motivo e nada é enfileirado", async () => {
    const { deps, patches, eventos, jobs } = montar(true);
    await avancarEnrollmentAtivo(deps, inscricao("action-d1"));

    expect(jobs).toEqual([]);
    expect(patches).toContainEqual(
      expect.objectContaining({ status: "cancelled", cancel_reason: "numero_sem_whatsapp" }),
    );
    expect(eventos.map((e) => e.event_type)).toContain("cancelled_numero_sem_whatsapp");
  });

  it("controle: número sem marca segue o fluxo e não é cancelado", async () => {
    const { deps, patches, db } = montar(false);
    // O resto do passo (enfileirar o turno) não é o que este caso mede: o dublê
    // não imita tudo dele. Mede-se que a pergunta foi feita e não cancelou.
    await avancarEnrollmentAtivo(deps, inscricao("action-d1")).catch(() => {});

    expect((db as unknown as { numeroRecusadoNoOficial: ReturnType<typeof vi.fn> }).numeroRecusadoNoOficial).toHaveBeenCalledTimes(1);
    expect(patches.some((p) => p.cancel_reason === "numero_sem_whatsapp")).toBe(false);
  });

  it("a espera não é envio: com o número marcado, o nó de espera não cancela", async () => {
    const { deps, patches, db } = montar(true);
    await avancarEnrollmentAtivo(deps, inscricao("wait-1")).catch(() => {});

    expect((db as unknown as { numeroRecusadoNoOficial: ReturnType<typeof vi.fn> }).numeroRecusadoNoOficial).not.toHaveBeenCalled();
    expect(patches.some((p) => p.cancel_reason === "numero_sem_whatsapp")).toBe(false);
  });
});
