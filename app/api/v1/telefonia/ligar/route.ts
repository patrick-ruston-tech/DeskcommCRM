/**
 * POST /api/v1/telefonia/ligar — o botão Ligar do negócio e da conversa (fork, 8004).
 *
 * Body: `{ lead_id?, conversation_id?, contact_id? }` (um deles). O número é
 * SEMPRE o do contato (nunca um número livre vindo do navegador): quem prova
 * que o usuário pode ligar para ele é a leitura do negócio/conversa/contato pela
 * SESSÃO (RLS). Depois disso, a ligação é pedida à API4COM com o ramal do
 * próprio usuário e a conta da organização.
 *
 * A API4COM só responde ao POST /calls quando a chamada conecta (até ~45 s):
 * a rota cria a linha em `voice_calls` (`starting`), dispara a discagem em
 * segundo plano e devolve 201 com o id. A tela acompanha por
 * `GET /api/v1/telefonia/ligacoes/<id>`.
 *
 * Travas: agent+; sem acompanhamento somente leitura; contato bloqueado não
 * recebe ligação; uma ligação aberta por vez por usuário; 20 por 10 minutos.
 */
import { randomUUID } from "node:crypto";
import type { NextRequest } from "next/server";
import { z } from "zod";

import { ok, fail } from "@/lib/api/wrappers";
import { audit } from "@/lib/audit";
import { requireRole } from "@/lib/auth/require-role";
import { requireSupportWrite } from "@/lib/impersonate/support";
import { logger } from "@/lib/logger";
import { createAdminClient } from "@/lib/supabase/admin";
import { createClient } from "@/lib/supabase/server";
import { discarNaApi4com, telefoneE164, telefoneMascarado } from "@/lib/telefonia/api4com";
import { carregarConta, ramalDoUsuario } from "@/lib/telefonia/conta";
import { COLUNAS_DA_LIGACAO, encerrarLigacaoApi4com, PREFIXO_API4COM, type LinhaDaLigacao } from "@/lib/telefonia/registrar-ligacao";

export const dynamic = "force-dynamic";

const corpoSchema = z
  .object({
    lead_id: z.string().uuid().optional(),
    conversation_id: z.string().uuid().optional(),
    contact_id: z.string().uuid().optional(),
  })
  .refine((b) => !!(b.lead_id || b.conversation_id || b.contact_id), { message: "lead_id, conversation_id ou contact_id" });

export const LIMITE_POR_JANELA = 20;
export const JANELA_MS = 10 * 60 * 1000;
/** Ligação "aberta" há mais que isso não trava a próxima (a varredura cuida dela). */
const ABERTA_TRAVA_MS = 3 * 60 * 1000;

export async function POST(req: NextRequest): Promise<Response> {
  const acompanhamentoNegado = await requireSupportWrite();
  if (acompanhamentoNegado) return acompanhamentoNegado;

  const requestId = randomUUID();
  const authz = await requireRole("agent", { requestId, resource: "voice_calls" });
  if (!authz.ok) return authz.response;
  const { user, org } = authz;
  const orgId = org.orgId;

  let raw: unknown;
  try {
    raw = await req.json();
  } catch {
    return fail("invalid_request", "Body JSON inválido.", 400, { requestId });
  }
  const parsed = corpoSchema.safeParse(raw);
  if (!parsed.success) return fail("validation_failed", "Informe o negócio, a conversa ou o contato.", 422, { requestId });
  const b = parsed.data;

  // ── 1. O alvo, lido pela SESSÃO (RLS prova que o usuário o vê) ──────────
  const supabase = await createClient();
  let leadId: string | null = null;
  let contactId: string | null = b.contact_id ?? null;
  if (b.lead_id) {
    const { data: lead } = await supabase
      .from("crm_leads")
      .select("id, contact_id")
      .eq("id", b.lead_id)
      .eq("organization_id", orgId)
      .maybeSingle();
    if (!lead) return fail("not_found", "Negócio não encontrado.", 404, { requestId });
    leadId = (lead as { id: string }).id;
    contactId = (lead as { contact_id: string | null }).contact_id;
  } else if (b.conversation_id) {
    const { data: conv } = await supabase
      .from("conversations")
      .select("id, contact_id")
      .eq("id", b.conversation_id)
      .eq("organization_id", orgId)
      .maybeSingle();
    if (!conv) return fail("not_found", "Conversa não encontrada.", 404, { requestId });
    contactId = (conv as { contact_id: string | null }).contact_id;
  }
  if (!contactId) return fail("sem_telefone", "O negócio não tem contato com telefone.", 422, { requestId });

  const { data: contato } = await supabase
    .from("contacts")
    .select("id, phone_number, is_blocked")
    .eq("id", contactId)
    .eq("organization_id", orgId)
    .maybeSingle();
  if (!contato) return fail("not_found", "Contato não encontrado.", 404, { requestId });
  const ct = contato as { id: string; phone_number: string | null; is_blocked: boolean | null };
  if (ct.is_blocked) return fail("contato_bloqueado", "Contato bloqueado: a ligação não é feita.", 403, { requestId });
  const destino = telefoneE164(ct.phone_number);
  if (!destino) return fail("sem_telefone", "O contato não tem um telefone brasileiro válido.", 422, { requestId });

  // Conversa sem negócio informado: o negócio ABERTO do contato, se houver um só.
  if (!leadId) {
    const { data: abertos } = await supabase
      .from("crm_leads")
      .select("id")
      .eq("organization_id", orgId)
      .eq("contact_id", contactId)
      .eq("status", "open")
      .limit(2);
    if (Array.isArray(abertos) && abertos.length === 1) leadId = (abertos[0] as { id: string }).id;
  }

  // ── 2. Conta da organização e ramal do usuário ───────────────────────────
  const admin = createAdminClient();
  const conta = await carregarConta(admin, orgId);
  if (!conta) return fail("sem_conta", "A organização não tem conta API4COM ativa (Configurações › Telefonia).", 409, { requestId });
  const ramal = await ramalDoUsuario(admin, orgId, user.id);
  if (!ramal) return fail("sem_ramal", "Seu usuário não tem ramal API4COM nesta organização (Configurações › Telefonia).", 409, { requestId });

  // ── 3. Travas de uso ──────────────────────────────────────────────────────
  const agora = Date.now();
  const { data: recentes, error: eR } = await admin
    .from("voice_calls")
    .select("id, status, created_at")
    .eq("organization_id", orgId)
    .eq("provider", "api4com")
    .eq("owner_user_id", user.id)
    .gte("created_at", new Date(agora - JANELA_MS).toISOString())
    .limit(LIMITE_POR_JANELA + 1);
  if (eR) return fail("internal_error", "Erro ao conferir as ligações recentes.", 500, { requestId });
  const lista = (recentes ?? []) as { id: string; status: string; created_at: string }[];
  if (lista.length >= LIMITE_POR_JANELA)
    return fail("limite", "Muitas ligações em pouco tempo; tente em alguns minutos.", 429, { requestId });
  const aberta = lista.find((l) => l.status !== "ended" && agora - Date.parse(l.created_at) < ABERTA_TRAVA_MS);
  if (aberta)
    return fail("ligacao_em_andamento", "Você já tem uma ligação em andamento.", 409, { requestId, details: { voice_call_id: aberta.id } });

  // ── 4. A linha e a discagem ──────────────────────────────────────────────
  const id = randomUUID();
  const { data: criada, error: eI } = await admin
    .from("voice_calls")
    .insert({
      id,
      organization_id: orgId,
      provider: "api4com",
      wacalls_call_id: `${PREFIXO_API4COM}${id}`,
      direction: "outbound",
      status: "starting",
      peer_phone: destino,
      contact_id: contactId,
      lead_id: leadId,
      owner_user_id: user.id,
      created_by: user.id,
      handled_by: "human",
      started_at: new Date(agora).toISOString(),
      metadata: { ramal },
    })
    .select(COLUNAS_DA_LIGACAO)
    .single();
  if (eI || !criada) return fail("internal_error", "Erro ao registrar a ligação.", 500, { requestId });
  const linha = criada as LinhaDaLigacao;

  await audit({
    action: "telefonia_ligacao.pedida",
    actorUserId: user.id,
    organizationId: orgId,
    resourceType: "voice_calls",
    resourceId: id,
    requestId,
    metadata: { lead_id: leadId, contact_id: contactId, ramal, destino: telefoneMascarado(destino) },
  });

  // Em segundo plano: o POST /calls só volta quando a chamada conecta.
  void (async () => {
    const r = await discarNaApi4com({
      base: conta.base,
      token: conta.token,
      ramal,
      destinoE164: destino,
      metadata: { origem: "manhattan", org: orgId, voice_call_id: id, user_id: user.id },
    });
    try {
      if (r.ok) {
        await admin
          .from("voice_calls")
          .update({ status: "ringing", metadata: { ...(linha.metadata ?? {}), chamada_api4com: r.chamadaId } })
          .eq("id", id)
          .eq("organization_id", orgId)
          .eq("status", "starting");
      } else if (!r.incerto) {
        // Recusada com certeza (credencial, limite, número): encerra já, com o motivo.
        await encerrarLigacaoApi4com(admin, linha, {
          atendida: false,
          rotulo: `não completou (${r.mensagem})`,
          fim: "failed",
          duracaoS: 0,
          gravacao: null,
          causa: r.erro.toUpperCase(),
          inicioS: null,
          fimS: null,
        });
      }
      // Incerta (rede/5xx): a ligação pode ter saído; o CDR decide depois.
      logger.info("[telefonia] discagem API4COM", {
        organization_id: orgId,
        voice_call_id: id,
        ok: r.ok,
        erro: r.ok ? null : r.erro,
        requestId,
      });
    } catch (err) {
      logger.error("[telefonia] pós-discagem falhou", {
        organization_id: orgId,
        voice_call_id: id,
        error: err instanceof Error ? err.message : String(err),
        requestId,
      });
    }
  })();

  return ok(
    { voice_call_id: id, status: "starting", ramal, destino: telefoneMascarado(destino), lead_id: leadId },
    { requestId, status: 201 },
  );
}
