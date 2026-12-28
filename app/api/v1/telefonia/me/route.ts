/**
 * GET /api/v1/telefonia/me — o botão Ligar aparece para este usuário? (fork, 8004)
 *
 * `{ pode_ligar, motivo, ramal }`. Sem conta API4COM ativa na organização, ou
 * sem ramal do usuário, o botão não é desenhado (nada muda para quem não usa).
 * Nunca devolve token.
 */
import { randomUUID } from "node:crypto";

import { ok } from "@/lib/api/wrappers";
import { requireRole } from "@/lib/auth/require-role";
import { createAdminClient } from "@/lib/supabase/admin";
import { ramalDoUsuario } from "@/lib/telefonia/conta";

export const dynamic = "force-dynamic";

export async function GET(): Promise<Response> {
  const requestId = randomUUID();
  const authz = await requireRole("agent", { requestId, resource: "voice_calls" });
  if (!authz.ok) return authz.response;
  const { user, org } = authz;
  const admin = createAdminClient();
  const { data: conta } = await admin
    .from("telefonia_api4com")
    .select("is_active")
    .eq("organization_id", org.orgId)
    .maybeSingle();
  if (!(conta as { is_active?: boolean } | null)?.is_active) {
    return ok({ pode_ligar: false, motivo: "sem_conta", ramal: null }, { requestId });
  }
  const ramal = await ramalDoUsuario(admin, org.orgId, user.id);
  return ok({ pode_ligar: !!ramal, motivo: ramal ? null : "sem_ramal", ramal }, { requestId });
}
