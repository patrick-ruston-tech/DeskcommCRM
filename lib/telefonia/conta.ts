/**
 * A CONTA API4COM DA ORGANIZAÇÃO e o RAMAL DE CADA USUÁRIO (fork, 8004).
 *
 * Mesmo desenho do trunk SIP (`lib/voip/guardar-trunk.ts`): o token é cifrado
 * AES-GCM no servidor (`encryptKey`), só os 4 últimos ficam em claro, e a
 * leitura decifrada só acontece aqui, na hora de discar ou consultar o CDR.
 * `telefonia_api4com` não tem policy: só o service role a lê.
 *
 * O webhook da API4COM entra por `/api/v1/webhooks/api4com/<token>`; o banco
 * guarda só o SHA-256 do token. O token em claro aparece UMA vez, na resposta
 * de quem o gerou.
 */
import { createHash, randomBytes } from "node:crypto";

import type { SupabaseClient } from "@supabase/supabase-js";

import { audit } from "@/lib/audit";
import { bufToBytea, byteaToBuffer, decryptKey, encryptKey } from "@/lib/crypto/aes_gcm";

import { API4COM_BASE_PADRAO } from "./api4com";

export interface ContaApi4com {
  organizationId: string;
  token: string;
  base: string;
  ativa: boolean;
}

export function hashDoTokenDoWebhook(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

/** Base da API aceita: só https da própria API4COM (o token nunca vai para outro host). */
export function baseValida(base: unknown): base is string {
  if (typeof base !== "string") return false;
  try {
    const u = new URL(base);
    return u.protocol === "https:" && (u.hostname === "api.api4com.com" || u.hostname.endsWith(".api4com.com"));
  } catch {
    return false;
  }
}

/** A conta decifrada. null = organização sem conta, conta desligada ou ilegível. */
export async function carregarConta(admin: SupabaseClient, organizationId: string): Promise<ContaApi4com | null> {
  const { data, error } = await admin
    .from("telefonia_api4com")
    .select("organization_id, token_encrypted, token_iv, token_tag, api_base, is_active")
    .eq("organization_id", organizationId)
    .maybeSingle();
  if (error || !data) return null;
  const linha = data as {
    organization_id: string;
    token_encrypted: unknown;
    token_iv: unknown;
    token_tag: unknown;
    api_base: string | null;
    is_active: boolean;
  };
  if (!linha.is_active) return null;
  try {
    const token = decryptKey({
      ciphertext: byteaToBuffer(linha.token_encrypted),
      iv: byteaToBuffer(linha.token_iv),
      tag: byteaToBuffer(linha.token_tag),
    });
    const base = baseValida(linha.api_base) ? linha.api_base : API4COM_BASE_PADRAO;
    return { organizationId: linha.organization_id, token, base, ativa: true };
  } catch {
    return null;
  }
}

export type ResultadoDeGuardarConta =
  | { ok: true; tokenDoWebhook: string | null }
  | { ok: false; motivo: "token_obrigatorio_na_criacao" | "base_invalida" | "cifragem" | "banco"; detalhe?: string };

export async function guardarConta(p: {
  admin: SupabaseClient;
  orgId: string;
  userId: string;
  token?: string;
  base?: string | null;
  ativa: boolean;
  gerarTokenDoWebhook: boolean;
}): Promise<ResultadoDeGuardarConta> {
  const { data: existente, error: e1 } = await p.admin
    .from("telefonia_api4com")
    .select("organization_id, webhook_token_hash")
    .eq("organization_id", p.orgId)
    .maybeSingle();
  if (e1) return { ok: false, motivo: "banco", detalhe: e1.message };
  if (!existente && !p.token) return { ok: false, motivo: "token_obrigatorio_na_criacao" };
  if (p.base != null && !baseValida(p.base)) return { ok: false, motivo: "base_invalida" };

  const campos: Record<string, unknown> = {
    organization_id: p.orgId,
    is_active: p.ativa,
    updated_by: p.userId,
  };
  if (p.base != null) campos.api_base = p.base;
  if (p.token) {
    try {
      const c = encryptKey(p.token);
      campos.token_encrypted = bufToBytea(c.ciphertext);
      campos.token_iv = bufToBytea(c.iv);
      campos.token_tag = bufToBytea(c.tag);
      campos.token_last4 = c.last4;
    } catch (err) {
      return { ok: false, motivo: "cifragem", detalhe: err instanceof Error ? err.message : undefined };
    }
  }
  let tokenDoWebhook: string | null = null;
  const semWebhook = !(existente as { webhook_token_hash?: string | null } | null)?.webhook_token_hash;
  if (p.gerarTokenDoWebhook || semWebhook) {
    tokenDoWebhook = randomBytes(24).toString("base64url");
    campos.webhook_token_hash = hashDoTokenDoWebhook(tokenDoWebhook);
  }

  // Conta existente: UPDATE (o upsert confere NOT NULL das colunas do token na
  // linha proposta e daria erro ao editar sem redigitar o token).
  const { error } = existente
    ? await p.admin.from("telefonia_api4com").update(campos).eq("organization_id", p.orgId)
    : await p.admin.from("telefonia_api4com").insert(campos);
  if (error) return { ok: false, motivo: "banco", detalhe: error.message };

  await audit({
    action: existente ? "telefonia_api4com.updated" : "telefonia_api4com.created",
    actorUserId: p.userId,
    organizationId: p.orgId,
    resourceType: "telefonia_api4com",
    resourceId: p.orgId,
    metadata: { token_alterado: !!p.token, ativa: p.ativa, webhook_gerado: !!tokenDoWebhook },
  });
  return { ok: true, tokenDoWebhook };
}

/** O ramal API4COM do usuário nesta organização (null = sem ramal). */
export async function ramalDoUsuario(
  admin: SupabaseClient,
  organizationId: string,
  userId: string,
): Promise<string | null> {
  const { data } = await admin
    .from("telefonia_ramais")
    .select("ramal")
    .eq("organization_id", organizationId)
    .eq("provider", "api4com")
    .eq("user_id", userId)
    .maybeSingle();
  return (data as { ramal?: string } | null)?.ramal ?? null;
}
