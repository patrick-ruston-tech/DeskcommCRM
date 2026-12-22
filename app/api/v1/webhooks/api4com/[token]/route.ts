/**
 * POST /api/v1/webhooks/api4com/[token] — eventos de ligação da API4COM (fork, 8004).
 *
 * Público para o proxy (`/api/v1/webhooks/`), autenticado pelo TOKEN do
 * caminho: o banco guarda só o SHA-256 dele (`telefonia_api4com.webhook_token_hash`),
 * e o token aponta para UMA organização.
 *
 * Formato (o mesmo que o Sales Hub recebia pelo n8n, direto ou embrulhado em
 * `body`): `{ id, eventType, caller, called, startedAt, endedAt, duration,
 * hangupCause, recordUrl, metadata }`. Só eventos com `metadata.voice_call_id`
 * desta organização mexem em alguma linha: ligação feita fora do Manhattan
 * (app, outro sistema) é ignorada com 200.
 *
 * - `channel-answer`: a linha passa a `connected`.
 * - `channel-hangup` (ou evento com fim): só ACORDA a sincronia. O resultado
 *   (atendida, duração, gravação) vem do CDR da própria API4COM, nunca do corpo
 *   deste webhook: o fim pode chegar antes de o CDR ter a gravação, e quem tem a
 *   URL não consegue gravar um resultado inventado. Se o CDR ainda não fechou,
 *   a linha segue aberta e a consulta da tela ou a varredura terminam o serviço.
 */
import { randomUUID } from "node:crypto";
import type { NextRequest } from "next/server";

import { ok, fail } from "@/lib/api/wrappers";
import { logger } from "@/lib/logger";
import { createAdminClient } from "@/lib/supabase/admin";
import { cdrEncerrado, metadataDe } from "@/lib/telefonia/api4com";
import { hashDoTokenDoWebhook } from "@/lib/telefonia/conta";
import { COLUNAS_DA_LIGACAO, type LinhaDaLigacao } from "@/lib/telefonia/registrar-ligacao";
import { sincronizarLigacao } from "@/lib/telefonia/sincronizar";

export const dynamic = "force-dynamic";

export async function POST(req: NextRequest, { params }: { params: Promise<{ token: string }> }): Promise<Response> {
  const requestId = randomUUID();
  const { token } = await params;
  if (!token || token.length < 20 || token.length > 100) return fail("not_found", "Not found.", 404, { requestId });

  const admin = createAdminClient();
  const { data: conta } = await admin
    .from("telefonia_api4com")
    .select("organization_id, is_active")
    .eq("webhook_token_hash", hashDoTokenDoWebhook(token))
    .maybeSingle();
  const c = conta as { organization_id: string; is_active: boolean } | null;
  if (!c || !c.is_active) return fail("not_found", "Not found.", 404, { requestId });

  let corpo: Record<string, unknown>;
  try {
    const j = (await req.json()) as Record<string, unknown>;
    corpo = j && typeof j.body === "object" && j.body ? (j.body as Record<string, unknown>) : j;
  } catch {
    return fail("invalid_request", "Body JSON inválido.", 400, { requestId });
  }

  const m = metadataDe(corpo);
  const voiceCallId = typeof m.voice_call_id === "string" ? m.voice_call_id : null;
  if (!voiceCallId || String(m.org) !== c.organization_id || !/^[0-9a-f-]{36}$/i.test(voiceCallId)) {
    return ok({ ignorado: "fora_do_manhattan" }, { requestId });
  }

  const { data } = await admin
    .from("voice_calls")
    .select(COLUNAS_DA_LIGACAO)
    .eq("id", voiceCallId)
    .eq("organization_id", c.organization_id)
    .eq("provider", "api4com")
    .maybeSingle();
  const linha = data as LinhaDaLigacao | null;
  if (!linha) return ok({ ignorado: "ligacao_desconhecida" }, { requestId });

  const evento = String(corpo.eventType ?? corpo.event_type ?? "").toLowerCase();
  try {
    if (evento.includes("hangup") || cdrEncerrado(corpo)) {
      const sincronia = await sincronizarLigacao(admin, linha);
      return ok({ sincronia }, { requestId });
    }
    if (evento.includes("answer")) {
      await admin
        .from("voice_calls")
        .update({ status: "connected" })
        .eq("id", linha.id)
        .eq("organization_id", c.organization_id)
        .in("status", ["starting", "ringing"]);
      return ok({ conectada: true }, { requestId });
    }
  } catch (err) {
    logger.error("[webhooks.api4com] falha ao aplicar o evento", {
      organization_id: c.organization_id,
      voice_call_id: linha.id,
      error: err instanceof Error ? err.message : String(err),
      requestId,
    });
    return fail("internal_error", "Falha ao aplicar o evento.", 500, { requestId });
  }
  return ok({ ignorado: "evento_sem_efeito" }, { requestId });
}
