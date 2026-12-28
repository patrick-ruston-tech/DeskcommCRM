/**
 * GET /api/v1/telefonia/api4com — a conta API4COM da organização (manager+),
 *   sem o token: só os 4 últimos, a base, se está ativa e se tem webhook.
 * PUT /api/v1/telefonia/api4com — cria ou atualiza (manager+). `token` é
 *   obrigatório na criação e opcional depois (mantém o cifrado). Antes de
 *   gravar um token novo, a rota confere com a API4COM (`GET /extensions`,
 *   só leitura). A resposta traz o endereço do webhook UMA vez, quando um
 *   token de webhook é gerado.
 * (fork, 8004)
 */
import { randomUUID } from "node:crypto";
import type { NextRequest } from "next/server";
import { z } from "zod";

import { ok, fail } from "@/lib/api/wrappers";
import { requireRole } from "@/lib/auth/require-role";
import { requireSupportWrite } from "@/lib/impersonate/support";
import { createAdminClient } from "@/lib/supabase/admin";
import { API4COM_BASE_PADRAO, PRAZO_LEITURA_MS } from "@/lib/telefonia/api4com";
import { baseValida, guardarConta } from "@/lib/telefonia/conta";

export const dynamic = "force-dynamic";

const putSchema = z.object({
  token: z.string().trim().min(10).max(500).optional(),
  api_base: z.string().trim().url().max(200).nullable().optional(),
  is_active: z.boolean().default(true),
  gerar_webhook: z.boolean().default(false),
});

async function lerConta(orgId: string) {
  const { data } = await createAdminClient()
    .from("telefonia_api4com")
    .select("token_last4, api_base, is_active, webhook_token_hash, updated_at")
    .eq("organization_id", orgId)
    .maybeSingle();
  if (!data) return null;
  const d = data as { token_last4: string; api_base: string; is_active: boolean; webhook_token_hash: string | null; updated_at: string };
  return { token_last4: d.token_last4, api_base: d.api_base, is_active: d.is_active, tem_webhook: !!d.webhook_token_hash, updated_at: d.updated_at };
}

export async function GET(): Promise<Response> {
  const requestId = randomUUID();
  const authz = await requireRole("manager", { requestId, resource: "telefonia_api4com" });
  if (!authz.ok) return authz.response;
  return ok(await lerConta(authz.org.orgId), { requestId });
}

export async function PUT(req: NextRequest): Promise<Response> {
  const acompanhamentoNegado = await requireSupportWrite();
  if (acompanhamentoNegado) return acompanhamentoNegado;
  const requestId = randomUUID();
  const authz = await requireRole("manager", { requestId, resource: "telefonia_api4com" });
  if (!authz.ok) return authz.response;
  const { user, org } = authz;

  let raw: unknown;
  try {
    raw = await req.json();
  } catch {
    return fail("invalid_request", "Body JSON inválido.", 400, { requestId });
  }
  const parsed = putSchema.safeParse(raw);
  if (!parsed.success) return fail("validation_failed", "Campos inválidos.", 422, { requestId, details: parsed.error.flatten() });
  const input = parsed.data;
  if (input.api_base && !baseValida(input.api_base))
    return fail("validation_failed", "A base da API precisa ser https da API4COM.", 422, { requestId });

  if (input.token) {
    const base = input.api_base ?? API4COM_BASE_PADRAO;
    const filtro = encodeURIComponent(JSON.stringify({ limit: 1, fields: { ramal: true } }));
    let status = 0;
    try {
      const r = await fetch(`${base}/extensions?filter=${filtro}`, {
        headers: { Authorization: input.token },
        signal: AbortSignal.timeout(PRAZO_LEITURA_MS),
      });
      status = r.status;
    } catch {
      status = 0;
    }
    if (status === 401 || status === 403) return fail("token_recusado", "A API4COM recusou este token.", 422, { requestId });
    if (status < 200 || status >= 300) return fail("provedor_indisponivel", "A API4COM não respondeu; tente de novo.", 503, { requestId });
  }

  const r = await guardarConta({
    admin: createAdminClient(),
    orgId: org.orgId,
    userId: user.id,
    token: input.token,
    base: input.api_base ?? null,
    ativa: input.is_active,
    gerarTokenDoWebhook: input.gerar_webhook,
  });
  if (!r.ok) {
    if (r.motivo === "token_obrigatorio_na_criacao")
      return fail("token_required", "O token é obrigatório ao cadastrar a conta pela primeira vez.", 422, { requestId });
    if (r.motivo === "base_invalida") return fail("validation_failed", "Base da API inválida.", 422, { requestId });
    return fail("internal_error", "Erro ao salvar a conta API4COM.", 500, { requestId });
  }
  const origem = req.nextUrl.origin;
  return ok(
    {
      ...(await lerConta(org.orgId)),
      // Só nesta resposta: o banco guarda o hash.
      webhook_url: r.tokenDoWebhook ? `${origem}/api/v1/webhooks/api4com/${r.tokenDoWebhook}` : null,
    },
    { requestId },
  );
}
