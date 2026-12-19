/**
 * POST /api/v1/attendants/presence — o EMISSOR do sinal de presença.
 *
 * ─── O que faltava ────────────────────────────────────────────────────────
 *
 * A coluna `attendant_availability.last_heartbeat_at` existia desde a migration
 * 0039 e NÃO TINHA ESCRITOR: varredura do repositório em 2026-09-11 não achou
 * nenhum emissor (nem hook, nem `setInterval`, nem `beforeunload`), e o único
 * carimbo que existia era o clique no botão de plantão. Enquanto o cron
 * `attendant-heartbeat` existia, esse carimbo era o que derrubava o plantão 15
 * min depois; o #720 tirou o cron e a coluna ficou reservada, limpa, esperando
 * este emissor. Esta rota é ele.
 *
 * ─── A regra que ela NÃO pode quebrar ─────────────────────────────────────
 *
 * A presença escreve UMA coluna, e só ela:
 *
 *   last_heartbeat_at  ← presença (expira, derivada em leitura)
 *   is_available       ← decisão ("estou de plantão") — NUNCA tocada aqui
 *   capacity, schedule ← configuração — NUNCA tocadas aqui
 *
 * O corpo do `upsert` é o contrato: `organization_id`, `user_id` e
 * `last_heartbeat_at`. Sem `is_available`, sem `capacity`, sem `schedule`, e sem
 * `updated_at` (que é "quando a disponibilidade MUDOU", e a presença não muda
 * disponibilidade nenhuma). Quem prende isso é
 * `tests/unit/attendant-presence-route.test.ts` — se alguém acrescentar
 * `is_available` a este payload, o teste fica vermelho.
 *
 * ─── O que audita, e por quê só isso ──────────────────────────────────────
 *
 * A régua é a que o CLAUDE.md já escreve para o cron, na seção Audit log:
 * "Rodada de cron que não fez nada NÃO é mutação e não audita — e a que fez,
 * audita (…) A guarda certa é auditar quando houve efeito, nunca parar de
 * auditar". Aqui é o mesmo critério, não uma exceção nova:
 *
 * - a PRIMEIRA batida de quem nunca tocou a chave faz INSERT, e esse insert
 *   dispara `trg_routing_availability_changed` — ou seja, acorda o roteamento,
 *   que é efeito que outra pessoa sente. Audita, uma linha.
 * - da segunda em diante é UPDATE de uma coluna fora da lista do trigger:
 *   ninguém sente nada, e um sinal por minuto por aba viraria a tabela de
 *   auditoria mais barulhenta do produto. Não audita.
 * - a ausência (expirar a presença) é derivada em LEITURA, não é escrita, e
 *   por isso não há o que auditar nela.
 *
 * A decisão de plantão continua auditada no PATCH que a muda. O rastro da
 * presença em si é o próprio `last_heartbeat_at`, visível na tela da equipe.
 *
 * ─── Sem corpo, e por quê ─────────────────────────────────────────────────
 *
 * O sinal é o PRÓPRIO PEDIDO autenticado: quem carimba é sempre quem está
 * logado (`authz.user.id`), nunca um `user_id` recebido. Aceitar um `user_id` no
 * corpo seria a escalada de marcar outra pessoa como presente — e não há mais
 * nada para validar num pedido cujo conteúdo é "eu ainda estou aqui". A RLS de
 * `attendant_availability` (own OR manager+) é o backstop do banco.
 *
 * Idempotente e barato por construção: um `upsert` na chave única
 * `(organization_id, user_id)`, uma linha, uma coluna. A PRIMEIRA batida de quem
 * nunca tocou a chave cria a linha — e isso acorda o worker de roteamento uma
 * vez (o trigger `trg_routing_availability_changed` dispara em `insert`); da
 * segunda em diante é `update` de uma coluna fora da lista do trigger, sem
 * evento nenhum.
 */
import { randomUUID } from "node:crypto";
import type { NextRequest } from "next/server";

import { ok, fail } from "@/lib/api/wrappers";
import { audit } from "@/lib/audit";
import { requireRole } from "@/lib/auth/require-role";
import { JANELA_DE_ATIVIDADE_SEGUNDOS, PRESENCA_EXPIRA_SEGUNDOS } from "@/lib/atendimento/presenca";
import { pausarIaComDonoDoDono } from "@/lib/atendimento/ia-com-dono-ausente";
import { requireSupportWrite } from "@/lib/impersonate/support";
import { createAdminClient } from "@/lib/supabase/admin";
import { createClient } from "@/lib/supabase/server";

export const dynamic = "force-dynamic";

/** As colunas que esta rota tem permissão de olhar. */
const SELECT_COLS = "user_id, last_heartbeat_at, last_activity_at";

/**
 * O corpo só pode dizer UMA coisa: se a pessoa está ATIVA na tela (aba visível
 * e interação recente — quem decide é o emissor, `useSinalDePresenca`). Tudo o
 * mais é ignorado. Corpo ausente ou ilegível = batida passiva, como antes.
 *
 * Ativa, a batida também carimba `last_activity_at` (migration 8011), o sinal
 * que a regra "IA com o dono quando o dono sai" lê — `last_heartbeat_at` conta
 * aba esquecida aberta e não serve para dizer que há alguém ali.
 */
async function lerAtividade(req: NextRequest): Promise<{ ativo: boolean; ociosoMs: number }> {
  try {
    const corpo = (await req.json()) as unknown;
    if (!corpo || typeof corpo !== "object") return { ativo: false, ociosoMs: 0 };
    const c = corpo as { ativo?: unknown; ocioso_ha_segundos?: unknown };
    // O carimbo é o instante da ÚLTIMA INTERAÇÃO, não o da batida: sem isso a
    // ausência começaria até a janela de atividade inteira (5 min) mais tarde.
    // Limitado à janela — um número maior não faz sentido numa batida ativa.
    const s =
      typeof c.ocioso_ha_segundos === "number" && Number.isFinite(c.ocioso_ha_segundos)
        ? Math.min(JANELA_DE_ATIVIDADE_SEGUNDOS, Math.max(0, Math.floor(c.ocioso_ha_segundos)))
        : 0;
    return { ativo: c.ativo === true, ociosoMs: s * 1000 };
  } catch {
    return { ativo: false, ociosoMs: 0 };
  }
}

export async function POST(req: NextRequest): Promise<Response> {
  // Sessão de suporte (impersonação) não emite presença: a pessoa na frente da
  // tela não é o atendente, e marcá-lo como presente seria o suporte virando
  // sinal de vida de outra pessoa.
  const supportDenied = await requireSupportWrite();
  if (supportDenied) return supportDenied;

  const requestId = randomUUID();
  const authz = await requireRole("agent", { requestId, resource: "attendant_availability" });
  if (!authz.ok) return authz.response;
  const { user: authUser, org: activeOrg } = authz;

  const agora = new Date();
  const { ativo, ociosoMs } = await lerAtividade(req);
  const supabase = await createClient();

  // Ler ANTES para saber se esta é a primeira batida: o `upsert` do PostgREST
  // devolve a linha, e não diz se ela nasceu agora. É a primeira que INSERE e
  // acorda o roteamento — e é só ela que audita (ver o cabeçalho).
  const { data: linhaAnterior } = await supabase
    .from("attendant_availability")
    .select("user_id")
    .eq("organization_id", activeOrg.orgId)
    .eq("user_id", authUser.id)
    .maybeSingle();
  const primeiraBatida = linhaAnterior === null;

  const { data, error } = await supabase
    .from("attendant_availability")
    .upsert(
      {
        organization_id: activeOrg.orgId,
        user_id: authUser.id,
        last_heartbeat_at: agora.toISOString(),
        ...(ativo ? { last_activity_at: new Date(agora.getTime() - ociosoMs).toISOString() } : {}),
      },
      { onConflict: "organization_id,user_id" },
    )
    .select(SELECT_COLS)
    .single();

  if (error) return fail("internal_error", error.message, 500, { requestId });

  if (primeiraBatida) {
    void audit({
      action: "attendant.presence_started",
      actorUserId: authUser.id,
      organizationId: activeOrg.orgId,
      resourceType: "attendant_availability",
      resourceId: authUser.id,
      requestId,
      metadata: { last_heartbeat_at: data.last_heartbeat_at },
    });
  }

  // A pessoa está ativa na tela: a IA com o dono ligada PELA REGRA (8011) se
  // cala agora nas conversas dela, sem esperar o cron. Sem `await` — a batida
  // não espera, e a função nunca lança (o cron repete se falhar).
  if (ativo) void pausarIaComDonoDoDono(createAdminClient(), activeOrg.orgId, authUser.id);

  // A resposta diz o que foi carimbado e até quando vale — e nada sobre
  // disponibilidade: o cliente não tem como concluir desta rota que o plantão
  // mudou, porque ela não muda e não conta o estado dele.
  return ok(
    {
      user_id: data.user_id,
      last_heartbeat_at: data.last_heartbeat_at,
      last_activity_at: (data as { last_activity_at?: string | null }).last_activity_at ?? null,
      present: true,
      presence_expires_at: new Date(
        agora.getTime() + PRESENCA_EXPIRA_SEGUNDOS * 1000,
      ).toISOString(),
    },
    { requestId },
  );
}
