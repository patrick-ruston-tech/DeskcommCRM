/**
 * GET /api/v1/telefonia/ligacoes/[id] — o status ao vivo de uma ligação do
 * botão Ligar (fork, 8004): chamando → atendida / não atendida, duração e
 * gravação.
 *
 * A linha é lida pela SESSÃO (RLS de `voice_calls`): quem não vê a ligação
 * recebe 404. Enquanto ela não terminou, a rota consulta o CDR da API4COM (no
 * máximo a cada 8 s por ligação), porque o webhook da conta pode não apontar
 * para cá.
 */
import { randomUUID } from "node:crypto";
import type { NextRequest } from "next/server";

import { ok, fail } from "@/lib/api/wrappers";
import { requireRole } from "@/lib/auth/require-role";
import { createAdminClient } from "@/lib/supabase/admin";
import { createClient } from "@/lib/supabase/server";
import { COLUNAS_DA_LIGACAO, type LinhaDaLigacao } from "@/lib/telefonia/registrar-ligacao";
import { sincronizarLigacao } from "@/lib/telefonia/sincronizar";

export const dynamic = "force-dynamic";

const INTERVALO_DE_CONSULTA_MS = 8_000;
const ultimaConsulta = new Map<string, number>();

interface Linha extends LinhaDaLigacao {
  end_reason: string | null;
  duration_ms: number | null;
  answered_at: string | null;
  ended_at: string | null;
}

function paraTela(l: Linha) {
  const m = l.metadata ?? {};
  const encerrada = l.status === "ended";
  return {
    id: l.id,
    status: l.status,
    // vocabulário da tela: chamando | em_conversa | atendida | nao_atendida
    fase: !encerrada ? (l.status === "connected" ? "em_conversa" : "chamando") : l.answered_at ? "atendida" : "nao_atendida",
    resultado: typeof m.resultado === "string" ? m.resultado : null,
    duracao_s: l.duration_ms != null ? Math.round(l.duration_ms / 1000) : null,
    gravacao: typeof m.gravacao === "string" ? m.gravacao : null,
    lead_id: l.lead_id,
    terminou_em: l.ended_at,
  };
}

export async function GET(_req: NextRequest, { params }: { params: Promise<{ id: string }> }): Promise<Response> {
  const requestId = randomUUID();
  const authz = await requireRole("agent", { requestId, resource: "voice_calls" });
  if (!authz.ok) return authz.response;
  const orgId = authz.org.orgId;
  const { id } = await params;
  if (!/^[0-9a-f-]{36}$/i.test(id)) return fail("not_found", "Ligação não encontrada.", 404, { requestId });

  const colunas = `${COLUNAS_DA_LIGACAO}, end_reason, duration_ms, answered_at, ended_at`;
  const supabase = await createClient();
  const { data } = await supabase
    .from("voice_calls")
    .select(colunas)
    .eq("id", id)
    .eq("organization_id", orgId)
    .eq("provider", "api4com")
    .maybeSingle();
  if (!data) return fail("not_found", "Ligação não encontrada.", 404, { requestId });
  let linha = data as unknown as Linha;

  const agora = Date.now();
  if (linha.status !== "ended" && agora - (ultimaConsulta.get(id) ?? 0) > INTERVALO_DE_CONSULTA_MS && agora - Date.parse(linha.created_at) > 10_000) {
    ultimaConsulta.set(id, agora);
    if (ultimaConsulta.size > 2000) ultimaConsulta.clear();
    const admin = createAdminClient();
    try {
      if ((await sincronizarLigacao(admin, linha)) === "encerrada") {
        const { data: nova } = await admin
          .from("voice_calls")
          .select(colunas)
          .eq("id", id)
          .eq("organization_id", orgId)
          .maybeSingle();
        if (nova) linha = nova as unknown as Linha;
      }
    } catch {
      // a próxima consulta tenta de novo
    }
  }
  return ok(paraTela(linha), { requestId });
}
