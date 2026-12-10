/**
 * A ETAPA DO MANHATTAN VOLTA PARA O KOMMO (fork).
 *
 * O lead que entrou pela fonte do Kommo (`external_id = kommo:<sub>:<id>`) é
 * trabalhado no Manhattan. Quando o card dele chega numa etapa mapeada em
 * `field_map.kommo_etapas` da fonte (ex.: "Consulta marcada" → "consulta
 * marcada" do funil do Kommo), o lead é movido no Kommo para a etapa
 * correspondente. É a ÚNICA escrita no Kommo: só aquele lead, só funil e etapa.
 *
 * O caminho de volta não fecha laço: o Kommo avisa "status alterado", o aviso
 * reentra pela captação com o mesmo `external_id` e cai no MESMO card, sem
 * mover nada aqui.
 */
import type { SupabaseClient } from "@supabase/supabase-js";

import type { EventRow, HandlerResult } from "@/lib/event-log/dispatcher";
import {
  etapaNoKommoDoFieldMap,
  leadDoKommoNoExternalId,
  moverLeadNoKommo,
  type EtapaNoKommo,
  type MotivoDaFalhaNoKommo,
} from "@/lib/webhooks/kommo";

export const CHAVE_DO_CONSUMIDOR_KOMMO_ETAPA = "kommo_etapa_de_volta";

export interface DepsDaEtapaNoKommo {
  admin: SupabaseClient;
  decifrar: (cifrado: string) => Promise<string | null>;
  mover: (args: {
    subdominio: string;
    token: string;
    leadId: string;
    etapa: EtapaNoKommo;
  }) => Promise<{ ok: true } | { ok: false; motivo: MotivoDaFalhaNoKommo; status?: number }>;
}

function resultado(status: HandlerResult["status"], detail: string): HandlerResult {
  return { consumer_key: CHAVE_DO_CONSUMIDOR_KOMMO_ETAPA, status, detail };
}

export async function levarEtapaAoKommo(row: EventRow, deps: DepsDaEtapaNoKommo): Promise<HandlerResult> {
  const payload = (row.payload ?? {}) as { to_stage_id?: unknown };
  const etapaNova = typeof payload.to_stage_id === "string" ? payload.to_stage_id : null;
  if (!etapaNova || !row.entity_id) return resultado("skipped", "sem_etapa");

  const { data: lead, error: eLead } = await deps.admin
    .from("crm_leads")
    .select("id, organization_id, external_id, webhook_source_id")
    .eq("id", row.entity_id)
    .eq("organization_id", row.organization_id)
    .maybeSingle();
  if (eLead) return resultado("error", eLead.message);
  const doKommo = leadDoKommoNoExternalId((lead?.external_id as string | null | undefined) ?? null);
  if (!lead || !doKommo || !lead.webhook_source_id) return resultado("skipped", "lead_fora_do_kommo");

  const { data: fonte, error: eFonte } = await deps.admin
    .from("webhook_sources")
    .select("field_map, kommo_subdomain, kommo_token_encrypted, is_active")
    .eq("id", lead.webhook_source_id as string)
    .eq("organization_id", row.organization_id)
    .maybeSingle();
  if (eFonte) return resultado("error", eFonte.message);
  if (!fonte) return resultado("skipped", "fonte_ausente");

  const etapa = etapaNoKommoDoFieldMap(fonte.field_map, etapaNova);
  if (!etapa) return resultado("skipped", "etapa_sem_mapa");

  const subdominio = (fonte.kommo_subdomain as string | null) ?? null;
  const cifrado = (fonte.kommo_token_encrypted as string | null) ?? null;
  // Token de OUTRA conta do Kommo nunca move lead desta: o subdomínio do card
  // tem de ser o da fonte.
  if (!subdominio || !cifrado || subdominio !== doKommo.subdominio) return resultado("skipped", "sem_token_do_kommo");
  const token = await deps.decifrar(cifrado);
  if (!token) return resultado("skipped", "token_indecifravel");

  const r = await deps.mover({ subdominio, token, leadId: doKommo.leadId, etapa });
  if (r.ok) return resultado("ok", `kommo:${doKommo.leadId}->${etapa.status_id}`);
  // Kommo fora do ar ou lento: erro para a fila repetir. Token recusado ou lead
  // apagado lá não melhoram com repetição.
  if (r.motivo === "erro_do_kommo" || r.motivo === "tempo_esgotado") return resultado("error", r.motivo);
  return resultado("skipped", r.motivo);
}
