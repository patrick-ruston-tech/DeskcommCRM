/**
 * GRAVAR A LIGAÇÃO NO NEGÓCIO (fork, migration 8004).
 *
 * Uma ligação feita pelo botão Ligar (API4COM) ou pelo discador 3C vira:
 *   1. uma linha em `voice_calls` (provider `api4com`/`3c`) — o dossiê do
 *      negócio já lê essa tabela em "Ligações";
 *   2. UMA atividade na linha do tempo do negócio: `voice_call` (atendida) ou
 *      `voice_call_unanswered` (feita e não atendida), os mesmos tipos da
 *      chamada de voz do WhatsApp. A atendida quebra o silêncio do negócio
 *      (`fn_update_last_activity_at`); a não atendida, não.
 *
 * ═══ Idempotência ═══
 * - API4COM: o fim é um CLAIM (`update … where status <> 'ended'`). Só quem
 *   virou a linha para `ended` escreve a atividade: webhook, consulta de
 *   status e varredura podem chegar juntos sem duplicar.
 * - 3C: a chave é `wacalls_call_id = '3c:<id da chamada>'`, única por
 *   organização (constraint que já existe). Reenvio e backfill não duplicam.
 *
 * Service role (sem RLS): toda consulta leva `organization_id`.
 */
import type { SupabaseClient } from "@supabase/supabase-js";

import { buildLeadActivityRow } from "@/lib/leads/activity-emitter";
import { logger } from "@/lib/logger";

import { textoDaLigacao, type FinalDaLigacao } from "./api4com";

export const PREFIXO_API4COM = "api4com:";
export const PREFIXO_3C = "3c:";

export interface LinhaDaLigacao {
  id: string;
  organization_id: string;
  lead_id: string | null;
  contact_id: string | null;
  owner_user_id: string | null;
  status: string;
  created_at: string;
  metadata: Record<string, unknown> | null;
}

export const COLUNAS_DA_LIGACAO = "id, organization_id, lead_id, contact_id, owner_user_id, status, created_at, metadata";

async function gravarAtividade(
  admin: SupabaseClient,
  p: {
    organizationId: string;
    leadId: string;
    contactId: string | null;
    voiceCallId: string;
    usuarioId: string | null;
    atendida: boolean;
    reason: string;
    payload: Record<string, unknown>;
  },
): Promise<void> {
  const row = buildLeadActivityRow({
    organizationId: p.organizationId,
    leadId: p.leadId,
    contactId: p.contactId,
    type: p.atendida ? "voice_call" : "voice_call_unanswered",
    sourceModule: "voice_calls",
    sourceId: p.voiceCallId,
    actor: p.usuarioId ? { type: "user", id: p.usuarioId } : { type: "webhook_source", id: "telefonia" },
    reason: p.reason,
    payload: p.payload,
  });
  const { error } = await admin.from("crm_lead_activities").insert(row);
  if (error) {
    // A timeline não derruba a ligação que ela descreve (mesma regra de emitLeadActivity).
    logger.error("[telefonia] atividade da ligação não gravada", {
      organization_id: p.organizationId,
      voice_call_id: p.voiceCallId,
      error: error.message,
    });
  }
}

/**
 * Encerra a ligação da API4COM com o resultado. Devolve true se ESTA chamada
 * encerrou (e gravou a atividade); false se outra já tinha encerrado.
 */
export async function encerrarLigacaoApi4com(
  admin: SupabaseClient,
  linha: LinhaDaLigacao,
  final: FinalDaLigacao,
  agora: Date = new Date(),
): Promise<boolean> {
  const fimMs = final.fimS != null ? final.fimS * 1000 : agora.getTime();
  const atendidaEm = final.atendida ? new Date(fimMs - final.duracaoS * 1000).toISOString() : null;
  const metadata = {
    ...(linha.metadata ?? {}),
    resultado: final.rotulo,
    causa: final.causa || null,
    duracao_s: final.duracaoS,
    gravacao: final.gravacao,
  };
  const { data, error } = await admin
    .from("voice_calls")
    .update({
      status: "ended",
      end_reason: final.fim,
      ended_at: new Date(fimMs).toISOString(),
      answered_at: atendidaEm,
      duration_ms: final.atendida ? final.duracaoS * 1000 : null,
      metadata,
    })
    .eq("id", linha.id)
    .eq("organization_id", linha.organization_id)
    .eq("provider", "api4com")
    .neq("status", "ended")
    .select("id");
  if (error) throw new Error(`encerrar ligação falhou: ${error.message}`);
  if (!data || data.length === 0) return false;

  if (linha.lead_id) {
    await gravarAtividade(admin, {
      organizationId: linha.organization_id,
      leadId: linha.lead_id,
      contactId: linha.contact_id,
      voiceCallId: linha.id,
      usuarioId: linha.owner_user_id,
      atendida: final.atendida,
      reason: textoDaLigacao({
        provedor: "api4com",
        final,
        ramal: typeof linha.metadata?.ramal === "string" ? linha.metadata.ramal : null,
      }),
      payload: {
        provider: "api4com",
        answered: final.atendida,
        end_reason: final.fim,
        duration_s: final.duracaoS,
        recording_url: final.gravacao,
      },
    });
  }
  return true;
}

export interface LigacaoDo3C {
  organizationId: string;
  chamadaId: string;
  leadId: string;
  contactId: string | null;
  usuarioId: string | null;
  /** E.164 do número discado. */
  telefone: string | null;
  agente: string | null;
  campanha: string | null;
  tabulacao: string | null;
  causa: string | null;
  /** Conectou com conversa (categoria do 3C ou `speaking_time` > 0). */
  atendida: boolean;
  falouS: number | null;
  ligouEm: string | null;
  gravada: boolean | null;
  /** "webhook" (evento ao vivo) ou "backfill" (reprocessamento). */
  origem: "webhook" | "backfill";
}

/**
 * Grava a ligação do 3C no negócio. Idempotente pela chave `3c:<id>`.
 * Devolve "gravada" (linha e atividade novas) ou "ja_existia".
 */
export async function gravarLigacaoDo3C(admin: SupabaseClient, l: LigacaoDo3C): Promise<"gravada" | "ja_existia"> {
  const inicio = l.ligouEm && Number.isFinite(Date.parse(l.ligouEm)) ? new Date(l.ligouEm) : new Date();
  const falou = Math.max(0, l.falouS ?? 0);
  const fim = new Date(inicio.getTime() + falou * 1000);
  const rotulo = l.atendida ? "atendida" : "não atendida";
  const { data, error } = await admin
    .from("voice_calls")
    .upsert(
      {
        organization_id: l.organizationId,
        provider: "3c",
        wacalls_call_id: `${PREFIXO_3C}${l.chamadaId}`.slice(0, 255),
        direction: "outbound",
        status: "ended",
        end_reason: l.atendida ? "user_ended" : "timeout",
        peer_phone: l.telefone,
        contact_id: l.contactId,
        lead_id: l.leadId,
        owner_user_id: l.usuarioId,
        started_at: inicio.toISOString(),
        answered_at: l.atendida ? inicio.toISOString() : null,
        ended_at: fim.toISOString(),
        duration_ms: l.atendida ? falou * 1000 : null,
        handled_by: "human",
        metadata: {
          chamada_id: l.chamadaId,
          agente: l.agente,
          campanha: l.campanha,
          tabulacao: l.tabulacao,
          causa: l.causa,
          gravada: l.gravada,
          resultado: rotulo,
          origem: l.origem,
        },
      },
      { onConflict: "organization_id,wacalls_call_id", ignoreDuplicates: true },
    )
    .select("id");
  if (error) throw new Error(`gravar ligação do 3C falhou: ${error.message}`);
  const id = (data as { id: string }[] | null)?.[0]?.id;
  if (!id) return "ja_existia";

  await gravarAtividade(admin, {
    organizationId: l.organizationId,
    leadId: l.leadId,
    contactId: l.contactId,
    voiceCallId: id,
    usuarioId: l.usuarioId,
    atendida: l.atendida,
    reason: textoDaLigacao({
      provedor: "3c",
      final: { atendida: l.atendida, rotulo, duracaoS: falou, gravacao: null },
      agente: l.agente,
      tabulacao: l.tabulacao,
    }),
    payload: {
      provider: "3c",
      answered: l.atendida,
      duration_s: falou,
      tabulacao: l.tabulacao,
      campanha: l.campanha,
      origem: l.origem,
    },
  });
  return "gravada";
}
