/**
 * POST /api/v1/telefonia/3c-backfill — grava no negócio as ligações do 3C que
 * já chegaram antes do fork 8004 (manager+).
 *
 * Relê os eventos `3c.call-history-was-created` guardados em
 * `webhook_events_log` da organização, na janela pedida, e SÓ grava a ligação
 * (`voice_calls` provider 3c + atividade na linha do tempo). NÃO move etapa,
 * NÃO cria tarefa, NÃO pede transcrição, NÃO avisa ninguém. Idempotente pela
 * chave `3c:<id da chamada>`: rodar de novo não duplica.
 *
 * Body: `{ desde: ISO, ate?: ISO, simular?: boolean }`. Teto de 3000 eventos
 * por chamada; a resposta diz se há mais (`proximo_desde`).
 * A resposta lista os não encontrados com telefone MASCARADO e o motivo.
 */
import { randomUUID } from "node:crypto";
import type { NextRequest } from "next/server";
import { z } from "zod";

import { ok, fail } from "@/lib/api/wrappers";
import { audit } from "@/lib/audit";
import { requireRole } from "@/lib/auth/require-role";
import { requireSupportWrite } from "@/lib/impersonate/support";
import { createAdminClient } from "@/lib/supabase/admin";
import { telefoneMascarado } from "@/lib/telefonia/api4com";
import {
  campanhaPermitida,
  campanhasDoFieldMap,
  categoriaDaTabulacao,
  fonteDoTresC,
  lerEventoDoTresC,
  regraDeRegistroDoFieldMap,
  registrarForaDoFiltro,
} from "@/lib/webhooks/tres-c";
import { acharNegocio, acharNegocioEmQualquerFunil, gravarALigacaoDoEvento } from "@/lib/webhooks/tres-c-evento";

export const dynamic = "force-dynamic";

const corpoSchema = z.object({
  desde: z.string().datetime({ offset: true }),
  ate: z.string().datetime({ offset: true }).optional(),
  simular: z.boolean().default(false),
});

const TETO = 3000;
const PAGINA = 500;

export async function POST(req: NextRequest): Promise<Response> {
  const acompanhamentoNegado = await requireSupportWrite();
  if (acompanhamentoNegado) return acompanhamentoNegado;
  const requestId = randomUUID();
  const authz = await requireRole("manager", { requestId, resource: "voice_calls" });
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
  if (!parsed.success) return fail("validation_failed", "Informe `desde` (ISO).", 422, { requestId });
  const { desde, ate, simular } = parsed.data;

  const admin = createAdminClient();
  const { data: fontes } = await admin
    .from("webhook_sources")
    .select("id, name, path_token, default_pipeline_id, field_map")
    .eq("organization_id", orgId);
  const porToken = new Map(
    ((fontes ?? []) as { id: string; name: string | null; path_token: string; default_pipeline_id: string | null; field_map: unknown }[])
      .filter((f) => fonteDoTresC(f.name))
      .map((f) => [f.path_token, f]),
  );
  if (porToken.size === 0) return ok({ fontes: 0, mensagem: "A organização não tem fonte 3C." }, { requestId });

  const vistos = new Set<string>();
  const conta = {
    eventos: 0,
    gravadas: 0,
    ja_existiam: 0,
    outro_funil: 0,
    fora_do_filtro_registradas: 0,
    fora_do_filtro_ignoradas: 0,
    sem_id: 0,
    falhas: 0,
    sem_telefone: 0,
  };
  const naoEncontrados: { quando: string; telefone: string; agente: string | null; motivo: string }[] = [];
  let ultimo: string | null = null;
  let maisAlem = false;

  for (let pagina = 0; conta.eventos < TETO; pagina++) {
    let q = admin
      .from("webhook_events_log")
      .select("webhook_path_token, external_id, payload_parsed, received_at")
      .eq("organization_id", orgId)
      .in("event_type", ["3c.call-history-was-created", "3c.campanha_fora_do_filtro"])
      .gte("received_at", desde)
      .order("received_at", { ascending: true })
      .range(pagina * PAGINA, pagina * PAGINA + PAGINA - 1);
    if (ate) q = q.lt("received_at", ate);
    const { data, error } = await q;
    if (error) return fail("internal_error", "Erro ao ler os eventos do 3C.", 500, { requestId });
    const linhas = (data ?? []) as { webhook_path_token: string; external_id: string | null; payload_parsed: unknown; received_at: string }[];
    if (linhas.length === 0) break;

    for (const ev of linhas) {
      if (conta.eventos >= TETO) {
        maisAlem = true;
        break;
      }
      ultimo = ev.received_at;
      if (ev.external_id && vistos.has(ev.external_id)) continue;
      if (ev.external_id) vistos.add(ev.external_id);
      conta.eventos++;
      const fonte = porToken.get(ev.webhook_path_token);
      const lido = lerEventoDoTresC(ev.payload_parsed);
      if (!fonte || !lido) continue;
      if (!lido.chamadaId) {
        conta.sem_id++;
        continue;
      }
      const categoria = categoriaDaTabulacao(lido);
      if (!campanhaPermitida(lido, campanhasDoFieldMap(fonte.field_map))) {
        // Fora do filtro: só a regra de registro da fonte, no negócio aberto do contato.
        if (lido.evento === "call-was-connected" || !registrarForaDoFiltro(lido, regraDeRegistroDoFieldMap(fonte.field_map))) {
          conta.fora_do_filtro_ignoradas++;
          continue;
        }
        const n = await acharNegocioEmQualquerFunil(admin, orgId, lido.telefone);
        if (!n) {
          conta.fora_do_filtro_ignoradas++;
          continue;
        }
        if (simular) {
          conta.fora_do_filtro_registradas++;
          continue;
        }
        const r = await gravarALigacaoDoEvento(admin, orgId, lido, categoria, n, "backfill", requestId);
        if (r === "gravada") conta.fora_do_filtro_registradas++;
        else if (r === "ja_existia") conta.ja_existiam++;
        else if (r === "sem_telefone") conta.sem_telefone++;
        else conta.falhas++;
        continue;
      }
      let negocio = fonte.default_pipeline_id
        ? (await acharNegocio(admin, orgId, fonte.default_pipeline_id, lido.identificador, lido.telefone)).negocio
        : null;
      let outroFunil = false;
      if (!negocio) {
        negocio = await acharNegocioEmQualquerFunil(admin, orgId, lido.telefone);
        outroFunil = !!negocio;
      }
      if (!negocio) {
        naoEncontrados.push({
          quando: ev.received_at,
          telefone: telefoneMascarado(lido.telefone),
          agente: lido.agente,
          motivo: lido.telefone ? "nenhum contato da organização com esse telefone e negócio aberto" : "evento sem telefone",
        });
        continue;
      }
      if (outroFunil) conta.outro_funil++;
      if (simular) continue;
      const r = await gravarALigacaoDoEvento(admin, orgId, lido, categoria, negocio, "backfill", requestId);
      if (r === "gravada") conta.gravadas++;
      else if (r === "ja_existia") conta.ja_existiam++;
      else if (r === "sem_telefone") conta.sem_telefone++;
      else conta.falhas++;
    }
    if (maisAlem || linhas.length < PAGINA) break;
  }

  if (!simular) {
    await audit({
      action: "telefonia_3c.backfill",
      actorUserId: user.id,
      organizationId: orgId,
      resourceType: "voice_calls",
      requestId,
      metadata: { desde, ate: ate ?? null, ...conta, nao_encontrados: naoEncontrados.length },
    });
  }
  return ok(
    { simular, ...conta, nao_encontrados: naoEncontrados, proximo_desde: maisAlem ? ultimo : null },
    { requestId },
  );
}
