/**
 * Opção "C" (Macro, 18/12): no canal em TESTE (pre_go_live), a IA com o dono
 * AUTOMÁTICA autoriza a conversa sem a lista de testadores — só ela, só
 * enquanto é do dono da marca e ele está ausente, e só com
 * `settings.atendimento.ia_com_dono_ausente.libera_canal_em_teste = true`.
 * O número NÃO fica liberado: conversa sem dono, reaberta, transferida ou
 * pausada volta a depender só da lista.
 */
import type pg from "pg";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/audit", () => ({ audit: vi.fn(async () => {}) }));

import { createLogger } from "@/lib/agent-engine/obs/logger";
import { redriveQueued } from "@/lib/agent-engine/edge/crm/session-reconciler";

import { decidirElegibilidade, montarEstadoDeElegibilidade } from "@/lib/ai/elegibilidade/gate";
import {
  envioDaIaLiberadoNoCanalEmTeste,
  modoAutomaticoDoDonoAtual,
  regraLiberaCanalEmTeste,
} from "@/lib/ai/elegibilidade/ia-com-dono";

const DONA = "11111111-1111-4111-8111-111111111111";
const OUTRA = "22222222-2222-4222-8222-222222222222";
const AGORA = new Date("2026-12-18T23:00:00Z");
const LIGADA = { atendimento: { ia_com_dono_ausente: { ativo: true, libera_canal_em_teste: true } } };
const auto = (extra: Record<string, unknown> = {}) => ({
  ai_com_dono: true,
  ia_com_dono_auto: { dono_user_id: DONA, ativado_em: "2026-12-18T22:00:00Z", ...extra },
});

function decidir(o: {
  metadata: unknown;
  assignedToUserId?: string | null;
  assigneeKind?: string | null;
  orgSettings?: unknown;
  forceHuman?: boolean;
  aiOptOut?: boolean;
  respostaAInbound?: boolean;
}) {
  return decidirElegibilidade(
    montarEstadoDeElegibilidade({
      aiGate: "allowlist",
      aiGateMode: "pre_go_live",
      aiTestPhoneNumbers: ["+5547000000000"],
      contactPhoneNumber: "+5547999990000",
      orgStatus: "active",
      orgSettings: o.orgSettings ?? LIGADA,
      forceHuman: o.forceHuman ?? false,
      aiOptOut: o.aiOptOut ?? false,
      assigneeKind: o.assigneeKind === undefined ? "user" : o.assigneeKind,
      metadataDaConversa: o.metadata,
      assignedToUserId: o.assignedToUserId === undefined ? DONA : o.assignedToUserId,
      botSilencedUntil: null,
      aiAuthorizedAt: null,
      agora: AGORA,
      ttlMs: 1,
      respostaAInbound: o.respostaAInbound ?? true,
    }),
  );
}

describe("a IA com o dono automática no canal em teste", () => {
  it("dono ausente, marca dele, interruptor ligado: autoriza fora da lista", () => {
    expect(decidir({ metadata: auto() })).toMatchObject({ permite: true, motivo: "ia_com_dono_automatica" });
  });

  it("fora da resposta a uma mensagem do lead (follow-up, proativo): segue a lista", () => {
    expect(decidir({ metadata: auto(), respostaAInbound: false })).toMatchObject({
      permite: false,
      motivo: "fora_da_lista_de_teste",
    });
  });

  it("interruptor desligado (padrão): segue a lista", () => {
    const semInterruptor = { atendimento: { ia_com_dono_ausente: { ativo: true } } };
    expect(decidir({ metadata: auto(), orgSettings: semInterruptor })).toMatchObject({
      permite: false,
      motivo: "fora_da_lista_de_teste",
    });
    const regraDesligada = { atendimento: { ia_com_dono_ausente: { ativo: false, libera_canal_em_teste: true } } };
    expect(decidir({ metadata: auto(), orgSettings: regraDesligada }).permite).toBe(false);
  });

  it("dono voltou (pausa): não autoriza turno novo", () => {
    expect(decidir({ metadata: auto({ pausado_em: "x" }) }).permite).toBe(false);
  });

  it("conversa de outro dono, ou sem dono (reaberta/transferida): o número não está liberado", () => {
    expect(decidir({ metadata: auto(), assignedToUserId: OUTRA }).permite).toBe(false);
    expect(decidir({ metadata: auto(), assignedToUserId: null, assigneeKind: null }).permite).toBe(false);
    expect(decidir({ metadata: {}, assignedToUserId: null, assigneeKind: null })).toMatchObject({
      motivo: "fora_da_lista_de_teste",
    });
  });

  it("ligado À MÃO (sem marca automática): não fura o canal em teste", () => {
    expect(decidir({ metadata: { ai_com_dono: true } }).permite).toBe(false);
  });

  it("travas do contato vencem antes", () => {
    expect(decidir({ metadata: auto(), aiOptOut: true }).motivo).toBe("ai_opt_out");
    expect(decidir({ metadata: auto(), forceHuman: true }).motivo).toBe("force_human");
  });
});

describe("o envio (sink) e a leitura do interruptor", () => {
  it("o sink aceita a marca do dono atual mesmo pausada (turno em andamento termina)", () => {
    expect(modoAutomaticoDoDonoAtual(auto(), DONA)).toBe(true);
    expect(modoAutomaticoDoDonoAtual(auto({ pausado_em: "x" }), DONA)).toBe(true);
    expect(modoAutomaticoDoDonoAtual(auto(), OUTRA)).toBe(false);
    expect(modoAutomaticoDoDonoAtual({ ai_com_dono: true }, DONA)).toBe(false);
    expect(modoAutomaticoDoDonoAtual({ ia_com_dono_auto: { dono_user_id: DONA } }, DONA)).toBe(false);
  });

  it("o interruptor exige a regra ativa E libera_canal_em_teste === true", () => {
    expect(regraLiberaCanalEmTeste(LIGADA)).toBe(true);
    expect(regraLiberaCanalEmTeste({ atendimento: { ia_com_dono_ausente: { ativo: true, libera_canal_em_teste: "true" } } })).toBe(false);
    expect(regraLiberaCanalEmTeste(null)).toBe(false);
  });
});

describe("envioDaIaLiberadoNoCanalEmTeste (sink e resgate)", () => {
  const base = {
    ehIa: true,
    status: "claimed",
    assigneeKind: "user",
    assignedToUserId: DONA,
    metadata: auto(),
    orgSettings: LIGADA,
    agora: AGORA,
  };
  it("IA, marca do dono atual, interruptor ligado: libera", () => {
    expect(envioDaIaLiberadoNoCanalEmTeste(base)).toBe(true);
  });
  it("conversa encerrada (pesquisa de satisfação) não passa", () => {
    expect(envioDaIaLiberadoNoCanalEmTeste({ ...base, status: "closed" })).toBe(false);
    expect(envioDaIaLiberadoNoCanalEmTeste({ ...base, status: null })).toBe(false);
  });
  it("quem não é a IA não passa", () => {
    expect(envioDaIaLiberadoNoCanalEmTeste({ ...base, ehIa: false })).toBe(false);
  });
  it("pausa: libera só dentro da tolerância de 5 min", () => {
    const ha = (min: number) => new Date(AGORA.getTime() - min * 60_000).toISOString();
    expect(envioDaIaLiberadoNoCanalEmTeste({ ...base, metadata: auto({ pausado_em: ha(4) }) })).toBe(true);
    expect(envioDaIaLiberadoNoCanalEmTeste({ ...base, metadata: auto({ pausado_em: ha(6) }) })).toBe(false);
    expect(envioDaIaLiberadoNoCanalEmTeste({ ...base, metadata: auto({ pausado_em: "x" }) })).toBe(false);
  });
  it("outro dono, sem dono humano ou interruptor desligado: barra", () => {
    expect(envioDaIaLiberadoNoCanalEmTeste({ ...base, assignedToUserId: OUTRA })).toBe(false);
    expect(envioDaIaLiberadoNoCanalEmTeste({ ...base, assigneeKind: "agent" })).toBe(false);
    expect(envioDaIaLiberadoNoCanalEmTeste({ ...base, orgSettings: {} })).toBe(false);
  });
});

describe("resgate do watchdog (redriveQueued) no canal em teste", () => {
  afterEach(() => vi.restoreAllMocks());

  async function resgatar(messageMetadata: Record<string, unknown>, status = "claimed") {
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(new Response(JSON.stringify({ id: { id: "3EB0REDRIVE" } }), { status: 200 }));
    const updates: Array<{ sql: string; params: unknown[] }> = [];
    const pool = {
      query: vi.fn(async (sql: string, params: unknown[] = []) => {
        if (/count\(\*\)/i.test(sql)) return { rows: [{ n: "0" }] };
        if (/select\s+m\.id/i.test(sql)) {
          return {
            rows: [
              {
                id: "m-ia",
                organization_id: "org-1",
                conversation_id: "conv-1",
                contact_id: "contact-1",
                body: "resposta",
                sent_via: "ai",
                waha_session_name: "default",
                wa_identity: null,
                wa_lid: null,
                phone_number: "+5547999990000",
                is_group: false,
                group_chat_id: null,
              },
            ],
          };
        }
        if (/select\s+s\.metadata/i.test(sql)) {
          return {
            rows: [
              {
                metadata: { ai_gate: "allowlist", ai_gate_mode: "pre_go_live", ai_test_phone_numbers: [] },
                phone_number: "+5547999990000",
                operante: true,
                conversation_status: status,
                message_metadata: messageMetadata,
                conversation_metadata: auto(),
                assignee_kind: "user",
                assigned_to_user_id: DONA,
                org_settings: LIGADA,
              },
            ],
          };
        }
        if (/update\s+messages/i.test(sql)) {
          updates.push({ sql, params });
          return { rows: [{ id: "m-ia" }] };
        }
        return { rows: [] };
      }),
    };
    const reenviadas = await redriveQueued(
      pool as unknown as pg.Pool,
      {
        wahaBaseUrl: "http://127.0.0.1:9999",
        wahaApiKey: "k",
        intervalMs: 1,
        redriveMinAgeMs: 0,
        redriveBatchSize: 10,
        redriveSpacingMs: 0,
      },
      createLogger(),
    );
    const barrada = updates.some((u) => u.sql.includes("pre_go_live"));
    return { reenviadas, barrada, enviou: fetchSpy.mock.calls.length > 0 };
  }

  it("fala da IA (ai_actor_id) com a marca do dono: reenvia", async () => {
    expect(await resgatar({ ai_actor_id: "agente-1" })).toMatchObject({ reenviadas: 1, barrada: false, enviou: true });
  });

  it("automação (sem ai_actor_id) com a mesma marca: failed pre_go_live", async () => {
    expect(await resgatar({})).toMatchObject({ reenviadas: 0, barrada: true, enviou: false });
  });

  it("conversa fora de atendimento (sem claimed): failed pre_go_live", async () => {
    expect(await resgatar({ ai_actor_id: "agente-1" }, "open")).toMatchObject({ barrada: true, enviou: false });
  });
});
