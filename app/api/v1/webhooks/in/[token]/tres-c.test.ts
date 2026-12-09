import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  bancoFalso,
  operacao,
  valorDoFiltro,
  type BancoFalso,
  type Cadeia,
  type Resposta,
} from "@/tests/helpers/banco-falso-da-cobranca";

/**
 * FONTE DO 3C NA CAPTAÇÃO (fork).
 *
 * A fonte "3C · Tabatinga" recebe `call-history-was-created` do discador e
 * NUNCA cria lead: acha o negócio por `custom_fields.cv_id` (`cv-<id do CV>`,
 * reserva pelo telefone), move pela tabulação (só para frente; Perdido com
 * motivo) e cria a tarefa da SDR. Reenvio do mesmo evento não refaz nada; lead
 * não encontrado vai para "Leads recebidos" como recusado. Eventos SIMULADOS,
 * nada sai para a rede.
 */

const h = vi.hoisted(() => ({
  registrar: vi.fn(async (..._args: unknown[]) => undefined),
  criarLead: vi.fn(async (..._args: unknown[]) => ({ id: "lead-novo" })),
  atualizarLead: vi.fn(async (..._args: unknown[]) => ({ id: "x" })),
  moverLead: vi.fn(async (..._args: unknown[]) => ({ id: "x" })),
  criarTarefa: vi.fn(async (..._args: unknown[]) => ({ ok: true, tarefa_id: "tarefa-1", assigned_to: "user-arielle" })),
  audit: vi.fn(async (..._args: unknown[]) => undefined),
  banco: undefined as unknown as BancoFalso,
}));

vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: () => h.banco.cliente }));
vi.mock("@/lib/ai/dispatcher/rate-limit", () => ({ checkRateLimit: async () => ({ allowed: true }) }));
vi.mock("@/lib/audit", () => ({ audit: h.audit }));
vi.mock("@/lib/webhooks/captacao", async (original) => ({
  ...(await original<Record<string, unknown>>()),
  registrarCaptacao: h.registrar,
}));
vi.mock("@/app/api/v1/leads/_handler", () => ({
  createLeadHandler: h.criarLead,
  updateLeadHandler: h.atualizarLead,
  moveLeadHandler: h.moverLead,
}));
vi.mock("@/lib/tarefas/criar-tarefa", () => ({ criarTarefaInterna: h.criarTarefa }));
vi.mock("@/lib/db", () => ({ portaDaAplicacao: () => ({}) }));
vi.mock("@/lib/dev/kick-local-pipeline", () => ({ kickLocalPipeline: async () => undefined }));

import { POST } from "./route";

const ORG = "org-macro-teste";
const TOKEN = "token-da-fonte-3c-0001";
const PIPE = "pipe-tabatinga";

const FONTE = {
  id: "fonte-3c",
  name: "3C · Tabatinga",
  organization_id: ORG,
  secret_encrypted: null,
  default_pipeline_id: PIPE,
  default_stage_id: "st-repescagem",
  field_map: {},
  form_fields: [],
  redirect_to: null,
  is_active: true,
  authorize_ai_on_capture: false,
  update_existing_lead_on_capture: false,
  reuse_open_lead_on_capture: false,
};

const ETAPAS = [
  { id: "st-repescagem", name: "Repescagem", position: -875, is_lost: false },
  { id: "st-tentativa", name: "1ª a 5ª Tentativa", position: 734, is_lost: false },
  { id: "st-atendimento", name: "Em Atendimento", position: 843, is_lost: false },
  { id: "st-visita", name: "Visita Agendada", position: 900, is_lost: false },
  { id: "st-perdido", name: "Perdido", position: 2000, is_lost: true },
];

interface Mundo {
  fonte: Record<string, unknown>;
  negocio: Record<string, unknown> | null;
  /** Negócio achado só pelo telefone (contato + lead aberto). */
  negocioPorTelefone: Record<string, unknown> | null;
  logsAnteriores: Array<{ id: string; status: string }>;
  tarefasDoNegocio: Array<{ id: string; description: string }>;
  /** Erro do insert no `event_log` (pedido de transcrição). */
  erroDoEventLog?: { message: string } | null;
}
let m: Mundo;

function responder(c: Cadeia): Resposta {
  if (c.tabela === "webhook_sources") return { data: m.fonte };
  if (c.tabela === "webhook_events_log") {
    if (operacao(c) === "insert") return { data: { id: "log-1" } };
    if (operacao(c) === "update") return { data: null };
    return { data: m.logsAnteriores };
  }
  if (c.tabela === "crm_leads") {
    if (valorDoFiltro(c, "eq", "custom_fields->>cv_id") !== undefined) return { data: m.negocio ? [m.negocio] : [] };
    if (valorDoFiltro(c, "eq", "status") !== undefined) return { data: m.negocioPorTelefone ? [m.negocioPorTelefone] : [] };
    return { data: [] };
  }
  if (c.tabela === "contacts") return { data: m.negocioPorTelefone ? [{ id: "contato-1" }] : [] };
  if (c.tabela === "crm_stages") return { data: ETAPAS };
  if (c.tabela === "crm_tasks") return { data: m.tarefasDoNegocio };
  if (c.tabela === "event_log") return { data: null, error: m.erroDoEventLog ?? null };
  return { data: null };
}

function historico(qualificacao: string, extra: Record<string, unknown> = {}) {
  return {
    event: "call-history-was-created",
    body: {
      data: {
        callHistory: {
          sid: "chamada-777",
          number: "12997582264",
          qualification: { id: 5, name: qualificacao },
          mailing_data: { identifier: "cv-TESTE-1" },
          ...extra,
        },
      },
    },
  };
}

async function enviar(corpo: unknown): Promise<Response> {
  const req = new NextRequest(`http://localhost/api/v1/webhooks/in/${TOKEN}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(corpo),
  });
  return POST(req, { params: Promise.resolve({ token: TOKEN }) });
}

function insercoes(tabela: string): Cadeia[] {
  return h.banco.cadeias.filter((c) => c.tabela === tabela && operacao(c) === "insert");
}

beforeEach(() => {
  vi.clearAllMocks();
  m = {
    fonte: { ...FONTE },
    negocio: { id: "lead-1", stage_id: "st-repescagem", contact_id: "contato-1", owner_user_id: "user-arielle", status: "open" },
    negocioPorTelefone: null,
    logsAnteriores: [],
    tarefasDoNegocio: [],
  };
  h.banco = bancoFalso(responder);
});

describe("fonte 3C · Tabatinga", () => {
  it("BANT incompleto: move para Em Atendimento e cria a tarefa da dona do negócio", async () => {
    const res = await enviar(historico("Atendeu"));
    expect(res.status).toBe(200);
    const corpo = (await res.json()) as { data: Record<string, unknown> };
    expect(corpo.data).toMatchObject({ desfecho: "processado", lead_id: "lead-1", categoria: "em_atendimento", tarefa_id: "tarefa-1" });

    expect(h.moverLead).toHaveBeenCalledTimes(1);
    expect(h.moverLead.mock.calls[0]![2]).toBe("lead-1");
    expect(h.moverLead.mock.calls[0]![3]).toMatchObject({ to_stage_id: "st-atendimento" });

    expect(h.criarTarefa).toHaveBeenCalledTimes(1);
    const pedido = h.criarTarefa.mock.calls[0]![1] as Record<string, unknown>;
    expect(pedido).toMatchObject({ organizationId: ORG, leadId: "lead-1", atribuirA: "dono_do_lead", origem: "webhook_3c" });
    expect(String(pedido.descricao)).toContain("[3C chamada-777]");

    // Nunca cria lead nem registra captação.
    expect(h.criarLead).not.toHaveBeenCalled();
    expect(h.registrar).not.toHaveBeenCalled();
    // Um log só, com a chave de idempotência, e auditoria do evento.
    const logs = insercoes("webhook_events_log");
    expect(logs).toHaveLength(1);
    expect((logs[0]!.passos[0]!.args[0] as Record<string, unknown>).external_id).toBe(
      "3c:call-history-was-created:chamada-777",
    );
    expect(h.audit).toHaveBeenCalledWith(expect.objectContaining({ action: "webhook.tres_c_event", resourceId: "lead-1" }));
  });

  it("sem interesse: Perdido com motivo do vocabulário, sem tarefa", async () => {
    const res = await enviar(historico("Sem interesse"));
    expect(res.status).toBe(200);
    expect(h.moverLead.mock.calls[0]![3]).toMatchObject({ to_stage_id: "st-perdido", lost_reason: "other" });
    expect(h.criarTarefa).not.toHaveBeenCalled();
  });

  it("visita agendada: Visita Agendada + tarefa de confirmar, prioridade alta", async () => {
    await enviar(historico("Visita agendada"));
    expect(h.moverLead.mock.calls[0]![3]).toMatchObject({ to_stage_id: "st-visita" });
    expect(h.criarTarefa.mock.calls[0]![1]).toMatchObject({ prioridade: "high" });
  });

  it("não atendeu: vai para 1ª a 5ª Tentativa, sem tarefa", async () => {
    await enviar(historico("Caixa postal"));
    expect(h.moverLead.mock.calls[0]![3]).toMatchObject({ to_stage_id: "st-tentativa" });
    expect(h.criarTarefa).not.toHaveBeenCalled();
  });

  it("não regride: quem está em Visita Agendada e é tabulado 'Atendeu' fica onde está, mas ganha a tarefa", async () => {
    m.negocio = { ...m.negocio!, stage_id: "st-visita" };
    await enviar(historico("Atendeu"));
    expect(h.moverLead).not.toHaveBeenCalled();
    expect(h.criarTarefa).toHaveBeenCalledTimes(1);
  });

  it("idempotência: o reenvio do mesmo evento não move nem cria tarefa", async () => {
    m.logsAnteriores = [{ id: "log-0", status: "processed" }];
    const res = await enviar(historico("Atendeu"));
    expect(res.status).toBe(200);
    expect(((await res.json()) as { data: { desfecho: string } }).data.desfecho).toBe("duplicado");
    expect(h.moverLead).not.toHaveBeenCalled();
    expect(h.criarTarefa).not.toHaveBeenCalled();
    expect(insercoes("webhook_events_log")).toHaveLength(0);
  });

  it("idempotência depois de falha no meio: a tarefa com o marcador da chamada não nasce de novo", async () => {
    m.tarefasDoNegocio = [{ id: "tarefa-antiga", description: "Tabulação no 3C: Atendeu.\n[3C chamada-777]" }];
    await enviar(historico("Atendeu"));
    expect(h.criarTarefa).not.toHaveBeenCalled();
  });

  it("lead não encontrado: vai para Leads recebidos como recusado, 200 para o 3C, nada é criado", async () => {
    m.negocio = null;
    const res = await enviar(historico("Atendeu"));
    expect(res.status).toBe(200);
    expect(((await res.json()) as { data: { desfecho: string } }).data.desfecho).toBe("lead_nao_encontrado");
    expect(h.registrar).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ outcome: "recusado", rejectReason: "tres_c_lead_nao_encontrado" }),
    );
    expect(h.criarLead).not.toHaveBeenCalled();
    expect(h.moverLead).not.toHaveBeenCalled();
    expect(h.criarTarefa).not.toHaveBeenCalled();
  });

  it("reserva pelo telefone quando o identificador não acha", async () => {
    m.negocio = null;
    m.negocioPorTelefone = { id: "lead-tel", stage_id: "st-repescagem", contact_id: "contato-1", owner_user_id: null, status: "open" };
    await enviar(historico("Atendeu"));
    expect(h.moverLead.mock.calls[0]![2]).toBe("lead-tel");
    // Sem dona no negócio: a tarefa nasce sem responsável, nunca recusada.
    expect(h.criarTarefa.mock.calls[0]![1]).toMatchObject({ atribuirA: { exato: null } });
  });

  it("call-was-connected só registra", async () => {
    const res = await enviar({ event: "call-was-connected", call: { id: "c-1" }, mailing: { data: { identifier: "cv-TESTE-1" } } });
    expect(((await res.json()) as { data: { desfecho: string } }).data.desfecho).toBe("conexao_registrada");
    expect(h.moverLead).not.toHaveBeenCalled();
    expect(h.criarTarefa).not.toHaveBeenCalled();
  });

  it("filtro de campanha: outra campanha fica só no log, sem buscar negócio nem por telefone", async () => {
    m.fonte = { ...FONTE, field_map: { campanhas: ["348218", "Macro · Tabatinga retomada"] } };
    const res = await enviar(historico("Atendeu", { agent: { id: 7, name: "Lucas Ribeiro" }, campaign: { id: 999, name: "Outra campanha" } }));
    expect(((await res.json()) as { data: { desfecho: string } }).data.desfecho).toBe("campanha_fora_do_filtro");
    expect(h.moverLead).not.toHaveBeenCalled();
    expect(h.criarTarefa).not.toHaveBeenCalled();
    expect(h.banco.cadeias.some((c) => c.tabela === "crm_leads")).toBe(false);
    const logs = insercoes("webhook_events_log");
    expect(logs).toHaveLength(1);
    expect((logs[0]!.passos[0]!.args[0] as Record<string, unknown>).event_type).toBe("3c.campanha_fora_do_filtro");
  });

  it("filtro de campanha: a campanha da fonte (por nome ou id) segue o fluxo normal", async () => {
    m.fonte = { ...FONTE, field_map: { campanhas: ["macro · tabatinga retomada"] } };
    const res = await enviar(historico("Atendeu", { campaign: { id: 348218, name: "Macro · Tabatinga retomada" } }));
    expect(((await res.json()) as { data: { desfecho: string } }).data.desfecho).toBe("processado");
    expect(h.moverLead).toHaveBeenCalledTimes(1);
    expect(h.criarTarefa).toHaveBeenCalledTimes(1);
  });

  it("filtro de campanha por id: 348218 casa com campaign.id numérico", async () => {
    m.fonte = { ...FONTE, field_map: { campanhas: ["348218"] } };
    const res = await enviar(historico("Atendeu", { campaign: { id: 348218, name: "Macro · Tabatinga retomada" } }));
    expect(((await res.json()) as { data: { desfecho: string } }).data.desfecho).toBe("processado");
  });

  it("fonte 3C com corpo de formulário: só log, nunca lead", async () => {
    const res = await enviar({ nome: "Maria", telefone: "11999990000" });
    expect(((await res.json()) as { data: { desfecho: string } }).data.desfecho).toBe("formato_nao_reconhecido");
    expect(h.criarLead).not.toHaveBeenCalled();
  });

  it("fonte que não se chama 3C: um corpo com cara de 3C segue o caminho genérico de sempre", async () => {
    m.fonte = { ...FONTE, name: "Formulário do site" };
    await enviar(historico("Atendeu"));
    expect(h.moverLead).not.toHaveBeenCalled();
    expect(h.criarTarefa).not.toHaveBeenCalled();
    const logs = insercoes("webhook_events_log");
    expect((logs[0]!.passos[0]!.args[0] as Record<string, unknown>).event_type).toBe("lead_capture.received");
  });
});

describe("fonte 3C · transcrição e resumo (chave por fonte)", () => {
  const pedidos = () => insercoes("event_log");

  it("chave DESLIGADA (padrão): nada é enfileirado", async () => {
    await enviar(historico("Atendeu", { recording: "https://macro.3c.plus/api/v1/calls/chamada-777/recording" }));
    expect(h.criarTarefa).toHaveBeenCalledTimes(1);
    expect(pedidos()).toHaveLength(0);
  });

  it("chave LIGADA e ligação conectada: pede a transcrição DEPOIS de mover e criar a tarefa", async () => {
    m.fonte = { ...FONTE, transcribe_calls: true };
    const res = await enviar(historico("Atendeu", { recording: "https://macro.3c.plus/api/v1/calls/chamada-777/recording", recorded: true }));
    expect(res.status).toBe(200);
    const ins = pedidos();
    expect(ins).toHaveLength(1);
    const linha = ins[0]!.passos[0]!.args[0] as Record<string, unknown>;
    expect(linha).toMatchObject({ organization_id: ORG, event_type: "tres_c.transcricao_pedida", entity_kind: "lead", entity_id: "lead-1" });
    expect(linha.payload).toMatchObject({
      webhook_source_id: "fonte-3c",
      lead_id: "lead-1",
      chamada_id: "chamada-777",
      gravacao: "https://macro.3c.plus/api/v1/calls/chamada-777/recording",
      gravada: true,
      categoria: "em_atendimento",
    });
    // A ordem: o pedido nasce depois do movimento e da tarefa.
    const ordem = h.banco.cadeias.map((c) => c.tabela);
    expect(ordem.lastIndexOf("event_log")).toBeGreaterThan(ordem.lastIndexOf("crm_tasks"));
    expect(h.moverLead).toHaveBeenCalledTimes(1);
    expect(h.audit).toHaveBeenCalledWith(
      expect.objectContaining({ action: "webhook.tres_c_event", metadata: expect.objectContaining({ transcricao_pedida: true }) }),
    );
  });

  it("chave LIGADA mas ligação que não conectou: não pede transcrição", async () => {
    m.fonte = { ...FONTE, transcribe_calls: true };
    await enviar(historico("Caixa postal"));
    expect(pedidos()).toHaveLength(0);
  });

  it("falha ao enfileirar não afeta etapa, tarefa nem a resposta ao 3C", async () => {
    m.fonte = { ...FONTE, transcribe_calls: true };
    m.erroDoEventLog = { message: "falha simulada" };
    const res = await enviar(historico("Atendeu"));
    expect(res.status).toBe(200);
    expect(((await res.json()) as { data: { desfecho: string } }).data.desfecho).toBe("processado");
    expect(h.moverLead).toHaveBeenCalledTimes(1);
    expect(h.criarTarefa).toHaveBeenCalledTimes(1);
  });
});
