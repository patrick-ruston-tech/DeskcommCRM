/**
 * GET/POST /api/v1/cron/ia-com-dono-ausente — a regra "IA com o dono quando o
 * dono sai" (migration 8011), aplicada a cada minuto.
 *
 * ## O que faz
 *
 * Para cada organização que ligou a regra
 * (`settings.atendimento.ia_com_dono_ausente`, ver
 * `lib/atendimento/ia-com-dono-ausente.ts`) e para cada dono coberto:
 *
 *   - AUSENTE (fora do plantão/jornada, ou sem atividade real há N min):
 *     `fn_ia_com_dono_auto_ligar` liga/retoma o modo "IA com o dono" nas
 *     conversas `claimed` dele — dono, status e fila intactos, silêncio limpo —
 *     e `fn_ia_com_dono_auto_reprocessar` devolve, em lotes de até
 *     `LOTE_DE_REPROCESSO` por rodada, a última mensagem do cliente que ficou sem
 *     resposta (até 24 h). Ela volta à fila pelo MESMO evento de um texto normal
 *     (`ai_agent.dispatch_requested`): o drain refaz elegibilidade, janela do
 *     canal, lista de teste, debounce e idempotência.
 *   - PRESENTE: `fn_ia_com_dono_auto_pausar` (a batida ativa e a mensagem manual
 *     já pausam na hora; aqui é a rede de segurança).
 *
 * E, sempre, `fn_ia_com_dono_auto_limpar` tira a marca das conversas em que a
 * regra não vale mais (org desligou, dono saiu da lista, conversa mudou de dono
 * ou deixou de ser `claimed`).
 *
 * Organização sem a regra: nada acontece. Organização parada (`ehOperante`):
 * fica de fora, e a limpeza tira a marca dela.
 *
 * Auth: mesmo contrato dos demais crons. Audita SÓ quando houve efeito.
 */
import { randomUUID } from "node:crypto";
import type { NextRequest } from "next/server";
import type { SupabaseClient } from "@supabase/supabase-js";

import { ok, fail } from "@/lib/api/wrappers";
import { audit } from "@/lib/audit";
import { autorizaCron } from "@/lib/auth/cron-auth";
import {
  lerConfigIaComDonoAusente,
  motivoDaAusencia,
  regraValeParaUsuario,
  type ConfigIaComDonoAusente,
} from "@/lib/atendimento/ia-com-dono-ausente";
import { logger } from "@/lib/logger";
import { ehOperante } from "@/lib/organizacao/operante";
import { createAdminClient } from "@/lib/supabase/admin";

export const dynamic = "force-dynamic";

/** Teto de reprocessos por dono por rodada (1/min): o primeiro lote sai devagar. */
export const LOTE_DE_REPROCESSO = 10;

export interface ResultadoDaRodada {
  organizacoes: number;
  donos: number;
  ausentes: number;
  ligadas: number;
  pausadas: number;
  limpas: number;
  reprocessadas: number;
  falhas: number;
}

interface Alvo {
  org: string;
  user: string;
  minutos: number;
}

async function alvosDaRegra(admin: SupabaseClient): Promise<Alvo[]> {
  const { data, error } = await admin
    .from("organizations")
    .select("id, status, settings")
    .not("settings->atendimento->ia_com_dono_ausente", "is", null);
  if (error) throw new Error(`organizations: ${error.message}`);

  const configs = new Map<string, ConfigIaComDonoAusente>();
  for (const row of (data ?? []) as Array<{ id: string; status: string | null; settings: unknown }>) {
    if (!ehOperante(row.status)) continue;
    const config = lerConfigIaComDonoAusente(row.settings);
    if (config !== null) configs.set(row.id, config);
  }
  if (configs.size === 0) return [];

  // Os donos: a lista da configuração, quando existe; senão, quem tem linha de
  // disponibilidade na org (uma por pessoa — quem nunca abriu a tela não tem
  // sinal de presença nenhum e não entra). Sem varrer conversas: numa org
  // grande, uma amostra de conversas deixaria donos de fora, e a limpeza
  // global tiraria a marca deles a cada rodada.
  const semLista = [...configs.entries()].filter(([, c]) => c.usuarios === null).map(([org]) => org);
  const porOrg = new Map<string, Set<string>>();
  for (const [org, c] of configs) if (c.usuarios !== null) porOrg.set(org, new Set(c.usuarios));
  if (semLista.length > 0) {
    const { data: linhas, error: erroDisp } = await admin
      .from("attendant_availability")
      .select("organization_id, user_id")
      .in("organization_id", semLista);
    if (erroDisp) throw new Error(`attendant_availability: ${erroDisp.message}`);
    for (const l of (linhas ?? []) as Array<{ organization_id: string; user_id: string }>) {
      const set = porOrg.get(l.organization_id) ?? new Set<string>();
      set.add(l.user_id);
      porOrg.set(l.organization_id, set);
    }
  }

  const alvos: Alvo[] = [];
  for (const [org, users] of porOrg) {
    const config = configs.get(org)!;
    for (const user of users) {
      if (regraValeParaUsuario(config, user)) alvos.push({ org, user, minutos: config.minutos });
    }
  }
  return alvos;
}

async function ausencia(admin: SupabaseClient, alvo: Alvo, agora: Date): Promise<ReturnType<typeof motivoDaAusencia>> {
  const { data: disp, error } = await admin
    .from("attendant_availability")
    .select("is_available, schedule, online_any_time, last_activity_at")
    .eq("organization_id", alvo.org)
    .eq("user_id", alvo.user)
    .maybeSingle();
  if (error) throw new Error(`attendant_availability: ${error.message}`);

  const desde = new Date(agora.getTime() - alvo.minutos * 60 * 1000).toISOString();
  const { data: manual, error: erroMsg } = await admin
    .from("messages")
    .select("sent_at")
    .eq("organization_id", alvo.org)
    .eq("direction", "outbound")
    .eq("sent_via", "user")
    .eq("sent_by_user_id", alvo.user)
    .gte("sent_at", desde)
    .order("sent_at", { ascending: false })
    .limit(1);
  if (erroMsg) throw new Error(`messages: ${erroMsg.message}`);

  const d = disp as {
    is_available: boolean | null;
    schedule: unknown;
    online_any_time: boolean | null;
    last_activity_at: string | null;
  } | null;
  return motivoDaAusencia(
    {
      isAvailable: d?.is_available === true,
      schedule: d?.schedule ?? null,
      onlineAnyTime: d?.online_any_time === true,
      ultimaAtividadeEm: d?.last_activity_at ?? null,
      ultimaMensagemManualEm: (manual as Array<{ sent_at: string | null }> | null)?.[0]?.sent_at ?? null,
    },
    agora,
    alvo.minutos,
  );
}

async function reprocessar(
  admin: SupabaseClient,
  alvo: Alvo,
  requestId: string,
  corte: string | null,
): Promise<number> {
  const { data, error } = await admin.rpc("fn_ia_com_dono_auto_reprocessar", {
    p_org: alvo.org,
    p_user: alvo.user,
    p_limite: LOTE_DE_REPROCESSO,
    p_corte: corte,
  });
  if (error) throw new Error(`reprocessar: ${error.message}`);
  let n = 0;
  for (const r of (data ?? []) as Array<{
    conversation_id: string;
    contact_id: string;
    channel_session_id: string;
    inbound_message_id: string | null;
  }>) {
    if (!r.inbound_message_id) continue;
    const { error: erroEvento } = await admin.rpc("emit_event", {
      p_event_type: "ai_agent.dispatch_requested",
      p_entity_kind: "message",
      p_entity_id: r.inbound_message_id,
      p_payload: {
        organization_id: alvo.org,
        conversation_id: r.conversation_id,
        contact_id: r.contact_id,
        channel_session_id: r.channel_session_id,
        inbound_message_id: r.inbound_message_id,
      },
      p_metadata: { source: "cron:ia-com-dono-ausente", request_id: requestId, motivo: "dono_ausente_inbound_pendente" },
      p_organization_id: alvo.org,
    });
    if (erroEvento) {
      logger.warn("ia-com-dono-ausente: turno não reenfileirado", {
        organization_id: alvo.org,
        conversation_id: r.conversation_id,
        erro: erroEvento.message,
      });
      continue;
    }
    n += 1;
  }
  return n;
}

export async function aplicarRegra(
  admin: SupabaseClient,
  requestId: string,
  agora: Date = new Date(),
): Promise<ResultadoDaRodada> {
  const r: ResultadoDaRodada = {
    organizacoes: 0,
    donos: 0,
    ausentes: 0,
    ligadas: 0,
    pausadas: 0,
    limpas: 0,
    reprocessadas: 0,
    falhas: 0,
  };
  const alvos = await alvosDaRegra(admin);
  r.organizacoes = new Set(alvos.map((a) => a.org)).size;
  r.donos = alvos.length;

  // Limpeza primeiro (e sempre, mesmo sem alvo): org que desligou a regra perde a marca.
  const { data: limpas, error: erroLimpar } = await admin.rpc("fn_ia_com_dono_auto_limpar", {
    p_alvos: alvos.map((a) => ({ org: a.org, user: a.user })),
  });
  if (erroLimpar) throw new Error(`limpar: ${erroLimpar.message}`);
  r.limpas = typeof limpas === "number" ? limpas : 0;

  for (const alvo of alvos) {
    try {
      const motivo = await ausencia(admin, alvo, agora);
      if (motivo !== null) {
        r.ausentes += 1;
        // O corte fecha a corrida com a volta do dono: se houve atividade depois
        // dele (batida ativa ou mensagem manual entre a leitura e o UPDATE), o
        // banco não liga nem reprocessa. Fora do plantão não há corte — a tela
        // aberta não muda a jornada.
        const corte =
          motivo === "sem_atividade" ? new Date(agora.getTime() - alvo.minutos * 60 * 1000).toISOString() : null;
        const { data, error } = await admin.rpc("fn_ia_com_dono_auto_ligar", {
          p_org: alvo.org,
          p_user: alvo.user,
          p_corte: corte,
        });
        if (error) throw new Error(`ligar: ${error.message}`);
        r.ligadas += typeof data === "number" ? data : 0;
        r.reprocessadas += await reprocessar(admin, alvo, requestId, corte);
      } else {
        const { data, error } = await admin.rpc("fn_ia_com_dono_auto_pausar", { p_org: alvo.org, p_user: alvo.user });
        if (error) throw new Error(`pausar: ${error.message}`);
        r.pausadas += typeof data === "number" ? data : 0;
      }
    } catch (err) {
      r.falhas += 1;
      logger.error("ia-com-dono-ausente: dono não processado", {
        organization_id: alvo.org,
        user_id: alvo.user,
        erro: err instanceof Error ? err.message : String(err),
        requestId,
      });
    }
  }
  return r;
}

async function handle(req: NextRequest): Promise<Response> {
  const requestId = randomUUID();
  if (!autorizaCron(req)) {
    return fail("forbidden", "Cron secret missing or invalid.", 403, { requestId });
  }

  let resultado: ResultadoDaRodada;
  try {
    resultado = await aplicarRegra(createAdminClient(), requestId);
  } catch (err) {
    logger.error("[ia-com-dono-ausente] rodada falhou", {
      error: err instanceof Error ? err.message : String(err),
      requestId,
    });
    return fail("internal_error", "Failed to apply the rule.", 500, { requestId });
  }

  if (
    resultado.ligadas > 0 ||
    resultado.pausadas > 0 ||
    resultado.limpas > 0 ||
    resultado.reprocessadas > 0 ||
    resultado.falhas > 0
  ) {
    logger.info("[ia-com-dono-ausente] rodada com efeito", { ...resultado, requestId });
    void audit({
      action: "conversation.ai_with_owner_auto_run",
      organizationId: null,
      bypassedRls: true,
      metadata: { ...resultado },
      requestId,
    });
  }

  return ok(resultado, { requestId });
}

export async function GET(req: NextRequest): Promise<Response> {
  return handle(req);
}

export async function POST(req: NextRequest): Promise<Response> {
  return handle(req);
}
