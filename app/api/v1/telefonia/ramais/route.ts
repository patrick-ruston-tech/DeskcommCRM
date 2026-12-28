/**
 * GET /api/v1/telefonia/ramais — os ramais API4COM dos usuários da organização
 *   (manager+), com nome e e-mail do usuário.
 * PUT /api/v1/telefonia/ramais — `{ user_id, ramal | null }` (manager+): define ou
 *   remove o ramal de um usuário que é MEMBRO da organização (manager+).
 * (fork, 8004)
 */
import { randomUUID } from "node:crypto";
import type { NextRequest } from "next/server";
import { z } from "zod";

import { ok, fail } from "@/lib/api/wrappers";
import { audit } from "@/lib/audit";
import { requireRole } from "@/lib/auth/require-role";
import { requireSupportWrite } from "@/lib/impersonate/support";
import { createAdminClient } from "@/lib/supabase/admin";

export const dynamic = "force-dynamic";

const putSchema = z.object({
  user_id: z.string().uuid(),
  ramal: z
    .string()
    .trim()
    .regex(/^[0-9]{2,8}$/)
    .nullable(),
});

export async function GET(): Promise<Response> {
  const requestId = randomUUID();
  const authz = await requireRole("manager", { requestId, resource: "telefonia_ramais" });
  if (!authz.ok) return authz.response;
  const orgId = authz.org.orgId;
  const admin = createAdminClient();
  const [{ data: membros }, { data: ramais }] = await Promise.all([
    admin.from("user_organizations").select("user_id, role, revoked_at").eq("organization_id", orgId).is("revoked_at", null),
    admin.from("telefonia_ramais").select("user_id, ramal").eq("organization_id", orgId).eq("provider", "api4com"),
  ]);
  const porUsuario = new Map(((ramais ?? []) as { user_id: string; ramal: string }[]).map((r) => [r.user_id, r.ramal]));
  const lista = await Promise.all(
    ((membros ?? []) as { user_id: string; role: string }[]).map(async (m) => {
      const { data: u } = await admin.auth.admin.getUserById(m.user_id);
      return {
        user_id: m.user_id,
        role: m.role,
        nome: (u?.user?.user_metadata?.full_name as string | undefined) ?? null,
        email: u?.user?.email ?? null,
        ramal: porUsuario.get(m.user_id) ?? null,
      };
    }),
  );
  return ok(lista, { requestId });
}

export async function PUT(req: NextRequest): Promise<Response> {
  const acompanhamentoNegado = await requireSupportWrite();
  if (acompanhamentoNegado) return acompanhamentoNegado;
  const requestId = randomUUID();
  const authz = await requireRole("manager", { requestId, resource: "telefonia_ramais" });
  if (!authz.ok) return authz.response;
  const { user, org } = authz;

  let raw: unknown;
  try {
    raw = await req.json();
  } catch {
    return fail("invalid_request", "Body JSON inválido.", 400, { requestId });
  }
  const parsed = putSchema.safeParse(raw);
  if (!parsed.success) return fail("validation_failed", "Ramal inválido (2 a 8 dígitos).", 422, { requestId });
  const { user_id, ramal } = parsed.data;

  const admin = createAdminClient();
  const { data: membro } = await admin
    .from("user_organizations")
    .select("user_id")
    .eq("organization_id", org.orgId)
    .eq("user_id", user_id)
    .is("revoked_at", null)
    .maybeSingle();
  if (!membro) return fail("not_found", "Usuário não é membro desta organização.", 404, { requestId });

  if (ramal === null) {
    const { error } = await admin
      .from("telefonia_ramais")
      .delete()
      .eq("organization_id", org.orgId)
      .eq("provider", "api4com")
      .eq("user_id", user_id);
    if (error) return fail("internal_error", "Erro ao remover o ramal.", 500, { requestId });
  } else {
    const { error } = await admin
      .from("telefonia_ramais")
      .upsert(
        { organization_id: org.orgId, provider: "api4com", user_id, ramal, updated_by: user.id },
        { onConflict: "organization_id,provider,user_id" },
      );
    if (error) {
      if (error.code === "23505") return fail("ramal_em_uso", "Este ramal já é de outro usuário da organização.", 409, { requestId });
      return fail("internal_error", "Erro ao salvar o ramal.", 500, { requestId });
    }
  }
  await audit({
    action: "telefonia_ramal.updated",
    actorUserId: user.id,
    organizationId: org.orgId,
    resourceType: "telefonia_ramais",
    resourceId: user_id,
    requestId,
    metadata: { ramal },
  });
  return ok({ user_id, ramal }, { requestId });
}
