/**
 * O REENVIO AUTOMÁTICO do WhatsApp oficial, do lado do webhook de status.
 *
 * A Meta aceita o modelo e recusa a ENTREGA depois. Duas recusas têm conserto
 * sem pessoa nenhuma:
 *
 * - 131049 (limite de marketing por pessoa): o passo de modelo pode ter um modelo
 *   de UTILIDADE de reserva (`fallback_template_id` no modo `template`). Ele sai
 *   UMA vez no lugar do de marketing. Recusado de novo pelo limite, ou sem
 *   reserva configurada: tarefa.
 * - 1, 2, 131000, 131016 (falha passageira da Meta): o MESMO modelo sai de novo,
 *   até 3 tentativas, com espera crescente (2, 10 e 30 minutos). Na quarta
 *   falha: tarefa.
 *
 * O reenvio é agendado como `followup_turn` com `mode: 'reenvio_oficial'` e quem
 * envia é o worker (`lib/agent-engine/agent/reenvio-do-oficial.ts`), pela cadeia
 * de guardas de todo envio. Lá, na hora de sair, ele confere de novo se o
 * cliente ou a equipe falaram depois da falha.
 *
 * UMA VEZ POR MENSAGEM: o agendamento grava `oficial_reenvio_agendado` com a
 * chave `reenvio-oficial:<id da mensagem que falhou>` ANTES de enfileirar. O
 * webhook repetido bate na chave e não agenda outro.
 */
import type { SupabaseClient } from "@supabase/supabase-js";

import {
  MODO_DO_REENVIO_OFICIAL,
  reenvioOficialSchema,
  type ReenvioOficial,
} from "@/lib/agent-engine/agent/reenvio-do-oficial";
import type { VariaveisDoModelo } from "@/lib/channels/meta/variaveis-do-fluxo";

/** Códigos da Meta que ganham nova tentativa automática. */
export const CODIGOS_DE_NOVA_TENTATIVA = new Set(["1", "2", "131000", "131016"]);
/** O código do limite de marketing por pessoa. */
export const CODIGO_DO_LIMITE_DE_MARKETING = "131049";
/** Tentativas automáticas por falha passageira. */
export const MAX_TENTATIVAS = 3;
/** A espera antes de cada tentativa (1ª, 2ª, 3ª). */
export const ESPERAS_DAS_TENTATIVAS_MS = [2 * 60_000, 10 * 60_000, 30 * 60_000] as const;
/** O evento que reserva o reenvio de uma mensagem. */
export const EVENTO_DO_REENVIO_AGENDADO = "oficial_reenvio_agendado";

/** O passo de modelo do grafo, como o reenvio precisa dele. */
export interface PassoDeModelo {
  template_id: string;
  template_values?: VariaveisDoModelo;
  fallback_template_id?: string;
  fallback_template_values?: VariaveisDoModelo;
}

/** O que o reenvio anterior (se a mensagem que falhou já era um reenvio) carregava. */
export type ReenvioAnterior = Pick<ReenvioOficial, "template_id" | "template_values" | "tentativa" | "usou_reserva">;

export type DecisaoDoReenvio =
  | {
      acao: "reenviar";
      motivo: ReenvioOficial["motivo"];
      template_id: string;
      template_values?: VariaveisDoModelo;
      tentativa: number;
      usou_reserva: boolean;
      esperaMs: number;
    }
  /** `porque` = a frase que vai na tarefa; `null` = o código não tem reenvio automático. */
  | { acao: "tarefa"; porque: string | null };

/** Reenviar ou passar para a equipe. Puro. */
export function decidirReenvio(
  codigo: string | null | undefined,
  anterior: ReenvioAnterior | null,
  passo: PassoDeModelo | null,
): DecisaoDoReenvio {
  const c = (codigo ?? "").trim();
  if (CODIGOS_DE_NOVA_TENTATIVA.has(c)) {
    const templateId = anterior?.template_id ?? passo?.template_id;
    if (!templateId) return { acao: "tarefa", porque: "esta mensagem não é de um passo de modelo aprovado." };
    const tentativa = (anterior?.tentativa ?? 0) + 1;
    if (tentativa > MAX_TENTATIVAS) {
      return { acao: "tarefa", porque: `a Meta falhou ${MAX_TENTATIVAS + 1} vezes seguidas com esta mensagem.` };
    }
    const valores = anterior ? anterior.template_values : passo?.template_values;
    return {
      acao: "reenviar",
      motivo: "transitoria",
      template_id: templateId,
      ...(valores ? { template_values: valores } : {}),
      tentativa,
      usou_reserva: anterior?.usou_reserva ?? false,
      esperaMs: ESPERAS_DAS_TENTATIVAS_MS[tentativa - 1] ?? ESPERAS_DAS_TENTATIVAS_MS[ESPERAS_DAS_TENTATIVAS_MS.length - 1],
    };
  }
  if (c === CODIGO_DO_LIMITE_DE_MARKETING) {
    if (anterior?.usou_reserva) {
      return { acao: "tarefa", porque: "o modelo de utilidade de reserva também foi recusado." };
    }
    const reserva = passo?.fallback_template_id;
    if (!passo || !reserva) {
      return { acao: "tarefa", porque: "este passo não tem modelo de utilidade de reserva." };
    }
    const recusado = anterior?.template_id ?? passo.template_id;
    if (reserva === recusado) {
      return { acao: "tarefa", porque: "o modelo de reserva é o mesmo que a Meta recusou." };
    }
    return {
      acao: "reenviar",
      motivo: "limite_de_marketing",
      template_id: reserva,
      ...(passo.fallback_template_values ? { template_values: passo.fallback_template_values } : {}),
      // As tentativas por falha passageira SOMAM na cadeia inteira: trocar para a
      // reserva não zera o teto de 3.
      tentativa: anterior?.tentativa ?? 0,
      usou_reserva: true,
      esperaMs: 0,
    };
  }
  return { acao: "tarefa", porque: null };
}

/** O passo de modelo (`action` no modo `template`) do grafo pinado da inscrição. */
export function passoDeModeloDoGrafo(graph: unknown, nodeId: string): PassoDeModelo | null {
  if (!graph || typeof graph !== "object") return null;
  const nodes = (graph as { nodes?: unknown }).nodes;
  if (!Array.isArray(nodes)) return null;
  const node = nodes.find((n) => n && typeof n === "object" && (n as { id?: unknown }).id === nodeId) as
    | { type?: unknown; config?: Record<string, unknown> }
    | undefined;
  const cfg = node?.config;
  if (node?.type !== "action" || !cfg || cfg.mode !== "template" || typeof cfg.template_id !== "string") return null;
  return {
    template_id: cfg.template_id,
    ...(cfg.template_values && typeof cfg.template_values === "object"
      ? { template_values: cfg.template_values as VariaveisDoModelo }
      : {}),
    ...(typeof cfg.fallback_template_id === "string" ? { fallback_template_id: cfg.fallback_template_id } : {}),
    ...(cfg.fallback_template_values && typeof cfg.fallback_template_values === "object"
      ? { fallback_template_values: cfg.fallback_template_values as VariaveisDoModelo }
      : {}),
  };
}

/** A mensagem que falhou era um reenvio? Pela fila: ledger → job → payload. */
export async function reenvioDaMensagem(
  admin: SupabaseClient,
  organizationId: string,
  messageId: string,
): Promise<{ reenvio: ReenvioOficial; jobId: string } | null> {
  const { data: ledger, error: errLedger } = await admin
    .from("send_ledger")
    .select("job_id")
    .eq("organization_id", organizationId)
    // `crm_message_id` pode ficar nulo se o worker caiu antes de atualizar o
    // ledger; a mensagem nasce com o id da linha do ledger (a chave da intenção).
    .or(`crm_message_id.eq.${messageId},id.eq.${messageId}`)
    .limit(1);
  if (errLedger) throw new Error(errLedger.message);
  const jobId = ((ledger ?? []) as { job_id: string | null }[])[0]?.job_id;
  if (!jobId) return null;
  const payload = await payloadDoJob(admin, organizationId, jobId);
  if (!payload || payload.mode !== MODO_DO_REENVIO_OFICIAL) return null;
  const lido = reenvioOficialSchema.safeParse(payload.reenvio);
  return lido.success ? { reenvio: lido.data, jobId } : null;
}

async function payloadDoJob(
  admin: SupabaseClient,
  organizationId: string,
  jobId: string,
): Promise<Record<string, unknown> | null> {
  const { data, error } = await admin
    .from("job_queue")
    .select("payload")
    .eq("organization_id", organizationId)
    .eq("id", jobId)
    .maybeSingle();
  if (error) throw new Error(error.message);
  const payload = (data as { payload: unknown } | null)?.payload;
  return payload && typeof payload === "object" ? (payload as Record<string, unknown>) : null;
}

export interface PedidoDeReenvio {
  organizationId: string;
  contactId: string;
  messageId: string;
  codigo: string | null;
  enrollmentId: string;
  nodeId: string;
  versionId: string | null;
  leadId: string | null;
  /** O job que mandou a mensagem que falhou (a fronteira do atendimento sai dele). */
  jobIdDoEnvio: string | null;
  anterior: ReenvioAnterior | null;
  agora: Date;
}

export type ResultadoDoReenvio =
  | { agendado: true; decisao: Extract<DecisaoDoReenvio, { acao: "reenviar" }> | null }
  | { agendado: false; porque: string | null };

/**
 * Decide e, se for o caso, agenda. Lança só por erro de banco (quem chama
 * trata como qualquer erro do tratamento da falha).
 */
export async function agendarReenvioDoOficial(admin: SupabaseClient, p: PedidoDeReenvio): Promise<ResultadoDoReenvio> {
  let passo: PassoDeModelo | null = null;
  if (p.versionId) {
    const { data, error } = await admin
      .from("followup_flow_versions")
      .select("graph")
      .eq("organization_id", p.organizationId)
      .eq("id", p.versionId)
      .maybeSingle();
    if (error) throw new Error(error.message);
    passo = passoDeModeloDoGrafo((data as { graph: unknown } | null)?.graph, p.nodeId);
  }
  const decisao = decidirReenvio(p.codigo, p.anterior, passo);
  if (decisao.acao === "tarefa") return { agendado: false, porque: decisao.porque };

  const payloadDoEnvio = p.jobIdDoEnvio ? await payloadDoJob(admin, p.organizationId, p.jobIdDoEnvio) : null;
  const fronteira = payloadDoEnvio?.service_boundary;
  if (!fronteira) {
    return { agendado: false, porque: "não foi possível reagendar (o envio original não está mais na fila)." };
  }

  const reenvio: ReenvioOficial = {
    enrollment_id: p.enrollmentId,
    node_id: p.nodeId,
    template_id: decisao.template_id,
    ...(decisao.template_values ? { template_values: decisao.template_values } : {}),
    motivo: decisao.motivo,
    tentativa: decisao.tentativa,
    usou_reserva: decisao.usou_reserva,
    message_id_original: p.messageId,
    falhou_em: p.agora.toISOString(),
    lead_id: p.leadId,
  };

  // A reserva do reenvio desta mensagem: o webhook repetido para aqui.
  const { error: errEvento } = await admin.from("followup_enrollment_events").insert({
    organization_id: p.organizationId,
    enrollment_id: p.enrollmentId,
    node_id: p.nodeId,
    event_type: EVENTO_DO_REENVIO_AGENDADO,
    payload: { message_id: p.messageId, codigo: p.codigo, ...reenvio },
    idempotency_key: `reenvio-oficial:${p.messageId}`,
  });
  if (errEvento) {
    if ((errEvento as { code?: string }).code === "23505") return { agendado: true, decisao: null };
    throw new Error(errEvento.message);
  }

  const { error: errJob } = await admin.from("job_queue").insert({
    organization_id: p.organizationId,
    contact_id: p.contactId,
    kind: "followup_turn",
    run_after: new Date(p.agora.getTime() + decisao.esperaMs).toISOString(),
    payload: { mode: MODO_DO_REENVIO_OFICIAL, service_boundary: fronteira, reenvio },
  });
  if (errJob) return { agendado: false, porque: `não foi possível agendar o reenvio (${errJob.message.slice(0, 80)}).` };
  return { agendado: true, decisao };
}
