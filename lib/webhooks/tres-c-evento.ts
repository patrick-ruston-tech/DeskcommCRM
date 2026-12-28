/**
 * O evento do 3C Plus dentro da fonte de captação (fork): idempotência,
 * auditoria, busca do negócio pelo `identifier` (`cv-<id do CV>`), movimento de
 * etapa e tarefa da SDR. A leitura do corpo e a decisão por tabulação são de
 * `lib/webhooks/tres-c.ts` (puro).
 *
 * ═══ O que esta função NUNCA faz ═══
 *
 * - Não cria lead nem contato. Lead não encontrado vai para "Leads recebidos"
 *   como recusado (`tres_c_lead_nao_encontrado`), com o identificador e a
 *   tabulação, e o 3C recebe 200 (senão ele desliga o webhook depois de 50
 *   falhas por um problema que não é de entrega).
 * - Não manda mensagem a ninguém. A tarefa é interna (`criarTarefaInterna`).
 * - Não regride etapa: fora o "sem interesse" (Perdido), o negócio só AVANÇA.
 *   Uma segunda ligação para quem já está em Visita Agendada não o devolve
 *   para Em Atendimento.
 *
 * ═══ Idempotência ═══
 *
 * A chave é `3c:<evento>:<id da chamada>`, gravada em
 * `webhook_events_log.external_id`. Um reenvio do mesmo evento (o 3C repete o
 * que não recebeu 2xx) acha a linha `processed`/`received` e não faz nada. Se
 * a primeira tentativa morreu no meio (`error`), o reenvio refaz: o movimento é
 * idempotente (mesma etapa = nada) e a tarefa carrega o marcador `[3C <id>]`
 * na descrição, conferido antes de criar.
 */
import type { SupabaseClient } from "@supabase/supabase-js";

import { moveLeadHandler } from "@/app/api/v1/leads/_handler";
import { ApiError } from "@/lib/api/types";
import type { HandlerCtx } from "@/lib/api/handlers/types";
import { audit } from "@/lib/audit";
import { phoneLookupVariants } from "@/lib/channels/phone-variants";
import { portaDaAplicacao } from "@/lib/db";
import { logger } from "@/lib/logger";
import { criarTarefaInterna } from "@/lib/tarefas/criar-tarefa";
import { registrarCaptacao } from "@/lib/webhooks/captacao";
import { gravarLigacaoDo3C } from "@/lib/telefonia/registrar-ligacao";
import { pedirTranscricao } from "@/lib/webhooks/tres-c-transcricao";
import {
  CONECTOU,
  EVENTO_CONECTOU,
  motivoDaPerdaDoTresC,
  campanhaPermitida,
  categoriaDaTabulacao,
  etapaDaCategoria,
  lerEventoDoTresC,
  ligacaoAtendida,
  registrarForaDoFiltro,
  type RegraDeRegistro,
  marcadorDaChamada,
  normalizarRotulo,
  tarefaDaCategoria,
  type CategoriaDaTabulacao,
} from "@/lib/webhooks/tres-c";

export interface FonteDoTresC {
  id: string;
  organization_id: string;
  name: string | null;
  default_pipeline_id: string | null;
  /** `field_map.campanhas`: só estas campanhas (id ou nome) movem ou criam tarefa. */
  campanhas?: string[] | null;
  /** `field_map.etapas`: a etapa de cada categoria neste funil (sobrepõe o padrão). */
  etapas?: Partial<Record<CategoriaDaTabulacao, string | null>> | null;
  /** `field_map.registrar_ligacoes`: o que fora do filtro ainda fica registrado. */
  registrarLigacoes?: RegraDeRegistro | null;
}

export interface EntradaDoTresC {
  admin: SupabaseClient;
  fonte: FonteDoTresC;
  payload: Record<string, unknown>;
  rawBody: string;
  headers: Record<string, string>;
  token: string;
  requestId: string;
  origem: { remoteIp: string | null; userAgent: string | null; origin: string | null };
  agora?: Date;
}

export type DesfechoDoTresC =
  | "formato_nao_reconhecido"
  | "campanha_fora_do_filtro"
  | "sem_id_da_chamada"
  | "duplicado"
  | "conexao_registrada"
  | "lead_nao_encontrado"
  | "processado"
  | "falhou";

export interface ResultadoDoTresC {
  status: number;
  desfecho: DesfechoDoTresC;
  leadId?: string | null;
  categoria?: CategoriaDaTabulacao;
  etapa?: { de: string | null; para: string | null; movido: boolean };
  tarefaId?: string | null;
  /** O pedido de transcrição foi publicado no `event_log`? */
  transcricaoPedida?: boolean;
  /** A ligação ficou gravada no negócio (`voice_calls` + linha do tempo)? */
  ligacaoGravada?: "gravada" | "ja_existia" | "falhou" | "sem_telefone";
}

/** A coluna de `custom_fields` do negócio que guarda `cv-<id>`. */
export const CAMPO_DO_IDENTIFICADOR = "cv_id";

export interface NegocioAchado {
  id: string;
  stage_id: string | null;
  contact_id: string | null;
  owner_user_id: string | null;
  status: string | null;
}

const COLUNAS_DO_NEGOCIO = "id, stage_id, contact_id, owner_user_id, status";

export async function acharNegocio(
  admin: SupabaseClient,
  orgId: string,
  pipelineId: string,
  identificador: string | null,
  telefone: string | null,
): Promise<{ negocio: NegocioAchado | null; por: "identificador" | "telefone" | null }> {
  if (identificador) {
    const { data, error } = await admin
      .from("crm_leads")
      .select(COLUNAS_DO_NEGOCIO)
      .eq("organization_id", orgId)
      .eq("pipeline_id", pipelineId)
      .eq(`custom_fields->>${CAMPO_DO_IDENTIFICADOR}`, identificador)
      .order("created_at", { ascending: false })
      .limit(1);
    if (error) throw new Error(`busca por identificador falhou: ${error.message}`);
    const linha = (data as NegocioAchado[] | null)?.[0];
    if (linha) return { negocio: linha, por: "identificador" };
  }
  if (telefone) {
    const variantes = phoneLookupVariants(telefone);
    if (variantes.length > 0) {
      const { data: contatos, error } = await admin
        .from("contacts")
        .select("id")
        .eq("organization_id", orgId)
        .in("phone_number", variantes)
        .limit(5);
      if (error) throw new Error(`busca por telefone falhou: ${error.message}`);
      const ids = ((contatos as Array<{ id: string }> | null) ?? []).map((c) => c.id);
      if (ids.length > 0) {
        const { data: negocios, error: errNeg } = await admin
          .from("crm_leads")
          .select(COLUNAS_DO_NEGOCIO)
          .eq("organization_id", orgId)
          .eq("pipeline_id", pipelineId)
          .in("contact_id", ids)
          .eq("status", "open")
          .order("created_at", { ascending: false })
          .limit(1);
        if (errNeg) throw new Error(`busca do negócio pelo telefone falhou: ${errNeg.message}`);
        const linha = (negocios as NegocioAchado[] | null)?.[0];
        if (linha) return { negocio: linha, por: "telefone" };
      }
    }
  }
  return { negocio: null, por: null };
}

interface Etapa {
  id: string;
  name: string;
  position: number;
  is_lost: boolean;
}

async function etapasDoFunil(admin: SupabaseClient, orgId: string, pipelineId: string): Promise<Etapa[]> {
  const { data, error } = await admin
    .from("crm_stages")
    .select("id, name, position, is_lost")
    .eq("organization_id", orgId)
    .eq("pipeline_id", pipelineId)
    .eq("is_archived", false)
    .order("position", { ascending: true });
  if (error) throw new Error(`leitura das etapas falhou: ${error.message}`);
  return ((data as Etapa[] | null) ?? []).map((e) => ({ ...e, position: Number(e.position) }));
}

/** O `settings` do funil (rótulos de perda). Falha de leitura vira null → "other". */
async function settingsDoFunil(admin: SupabaseClient, orgId: string, pipelineId: string): Promise<unknown> {
  const { data } = await admin
    .from("crm_pipelines")
    .select("settings")
    .eq("organization_id", orgId)
    .eq("id", pipelineId)
    .maybeSingle();
  return (data as { settings?: unknown } | null)?.settings ?? null;
}

/** A tarefa desta chamada já existe? (o reenvio depois de uma falha no meio) */
async function tarefaJaCriada(admin: SupabaseClient, orgId: string, leadId: string, marcador: string): Promise<boolean> {
  const { data, error } = await admin
    .from("crm_tasks")
    .select("id, description")
    .eq("organization_id", orgId)
    .eq("lead_id", leadId)
    .order("created_at", { ascending: false })
    .limit(50);
  if (error) throw new Error(`leitura das tarefas falhou: ${error.message}`);
  return ((data as Array<{ description: string | null }> | null) ?? []).some((t) =>
    (t.description ?? "").includes(marcador),
  );
}

/**
 * O negócio ABERTO do contato com este telefone em QUALQUER funil da
 * organização (o mais recente). Só para registrar a ligação (fork 8004).
 */
export async function acharNegocioEmQualquerFunil(
  admin: SupabaseClient,
  orgId: string,
  telefone: string | null,
): Promise<NegocioAchado | null> {
  if (!telefone) return null;
  const variantes = phoneLookupVariants(telefone);
  if (variantes.length === 0) return null;
  const { data: contatos } = await admin
    .from("contacts")
    .select("id")
    .eq("organization_id", orgId)
    .in("phone_number", variantes)
    .limit(5);
  const ids = ((contatos as Array<{ id: string }> | null) ?? []).map((c) => c.id);
  if (ids.length === 0) return null;
  const { data: negocios } = await admin
    .from("crm_leads")
    .select(COLUNAS_DO_NEGOCIO)
    .eq("organization_id", orgId)
    .in("contact_id", ids)
    .eq("status", "open")
    .order("created_at", { ascending: false })
    .limit(1);
  return (negocios as NegocioAchado[] | null)?.[0] ?? null;
}

/**
 * Grava a ligação do evento no negócio (`voice_calls` provider 3c + linha do
 * tempo). Idempotente por `3c:<id>`. Nunca lança: falha vira log e "falhou",
 * para não derrubar etapa e tarefa.
 */
export async function gravarALigacaoDoEvento(
  admin: SupabaseClient,
  orgId: string,
  lido: NonNullable<ReturnType<typeof lerEventoDoTresC>>,
  categoria: CategoriaDaTabulacao,
  negocio: Pick<NegocioAchado, "id" | "contact_id">,
  origem: "webhook" | "backfill",
  requestId: string,
): Promise<"gravada" | "ja_existia" | "falhou" | "sem_telefone"> {
  if (!lido.chamadaId) return "falhou";
  try {
    // Negócio achado pelo identificador num evento sem telefone: usa o do contato
    // (voice_calls.peer_phone é NOT NULL). Sem nenhum, não grava e diz por quê.
    let telefone = lido.telefone;
    if (!telefone && negocio.contact_id) {
      const { data } = await admin
        .from("contacts")
        .select("phone_number")
        .eq("organization_id", orgId)
        .eq("id", negocio.contact_id)
        .maybeSingle();
      telefone = (data as { phone_number?: string | null } | null)?.phone_number ?? null;
    }
    if (!telefone) return "sem_telefone";
    return await gravarLigacaoDo3C(admin, {
      organizationId: orgId,
      chamadaId: lido.chamadaId,
      leadId: negocio.id,
      contactId: negocio.contact_id,
      usuarioId: null,
      telefone,
      agente: lido.agente,
      campanha: lido.campanha,
      tabulacao: lido.qualificacao.nome,
      causa: lido.causaDoDesligamento,
      atendida: ligacaoAtendida(categoria, lido.falouS),
      falouS: lido.falouS,
      ligouEm: lido.ligouEm,
      gravada: lido.gravada,
      origem,
    });
  } catch (err) {
    logger.error("[webhooks.in.3c] ligação não gravada no negócio", {
      organizationId: orgId,
      requestId,
      errorMessage: err instanceof Error ? err.message : String(err),
    });
    return "falhou";
  }
}

/**
 * A chave `webhook_sources.transcribe_calls` (migration 8002), DESLIGADA por
 * padrão. Lida à parte, e não no SELECT da rota, de propósito: num clone em
 * que o apêndice do baseline ainda não rodou, a coluna não existe — e um erro
 * aqui só desliga a transcrição, em vez de derrubar a captação de toda fonte.
 */
async function transcricaoLigadaNaFonte(admin: SupabaseClient, orgId: string, fonteId: string): Promise<boolean> {
  try {
    const { data, error } = await admin
      .from("webhook_sources")
      .select("transcribe_calls")
      .eq("id", fonteId)
      .eq("organization_id", orgId)
      .maybeSingle();
    if (error) return false;
    return (data as { transcribe_calls?: boolean | null } | null)?.transcribe_calls === true;
  } catch {
    return false;
  }
}

export async function tratarEventoDoTresC(e: EntradaDoTresC): Promise<ResultadoDoTresC> {
  const { admin, fonte, requestId } = e;
  const orgId = fonte.organization_id;
  const agora = e.agora ?? new Date();
  const lido = lerEventoDoTresC(e.payload);
  if (!lido) {
    // Fonte "3C" com corpo sem a forma do 3C: só log, nunca lead.
    await admin.from("webhook_events_log").insert({
      organization_id: orgId,
      provider: "generic",
      webhook_path_token: e.token,
      http_method: "POST",
      headers: e.headers,
      raw_body: e.rawBody,
      payload_parsed: e.payload,
      signature_header: null,
      valid_signature: true,
      event_type: "3c.formato_nao_reconhecido",
      external_id: null,
      status: "error",
      error_message: "3c_formato_nao_reconhecido",
      attempts: 0,
    });
    logger.warn("[webhooks.in.3c] corpo sem a forma de evento do 3C numa fonte 3C: só log", {
      organizationId: orgId,
      webhookSourceId: fonte.id,
      requestId,
    });
    return { status: 200, desfecho: "formato_nao_reconhecido" };
  }

  // Campanha fora do filtro da fonte: só log, sem buscar negócio — salvo a
  // regra de registro da fonte (fork 8004), que só GRAVA a ligação no negócio
  // aberto do contato, sem mover etapa nem criar tarefa.
  if (!campanhaPermitida(lido, fonte.campanhas ?? null)) {
    if (lido.evento !== EVENTO_CONECTOU && lido.chamadaId && registrarForaDoFiltro(lido, fonte.registrarLigacoes)) {
      const negocio = await acharNegocioEmQualquerFunil(admin, orgId, lido.telefone);
      if (negocio) {
        await gravarALigacaoDoEvento(admin, orgId, lido, categoriaDaTabulacao(lido), negocio, "webhook", requestId);
      }
    }
    await admin.from("webhook_events_log").insert({
      organization_id: orgId,
      provider: "generic",
      webhook_path_token: e.token,
      http_method: "POST",
      headers: e.headers,
      raw_body: e.rawBody,
      payload_parsed: e.payload,
      signature_header: null,
      valid_signature: true,
      event_type: "3c.campanha_fora_do_filtro",
      external_id: null,
      status: "processed",
      error_message: null,
      attempts: 0,
    });
    logger.info("[webhooks.in.3c] campanha fora do filtro da fonte: só log", {
      organizationId: orgId,
      webhookSourceId: fonte.id,
      campanha: lido.campanha,
      requestId,
    });
    return { status: 200, desfecho: "campanha_fora_do_filtro" };
  }

  const externalId = lido.chamadaId ? `3c:${lido.evento}:${lido.chamadaId}`.slice(0, 255) : null;
  const linhaDoLog = {
    organization_id: orgId,
    provider: "generic",
    webhook_path_token: e.token,
    http_method: "POST",
    headers: e.headers,
    raw_body: e.rawBody,
    payload_parsed: e.payload,
    signature_header: null,
    valid_signature: true,
    event_type: `3c.${lido.evento}`,
    external_id: externalId,
    attempts: 0,
  };

  if (!externalId) {
    await admin.from("webhook_events_log").insert({ ...linhaDoLog, status: "error", error_message: "3c_sem_id_da_chamada" });
    logger.warn("[webhooks.in.3c] evento sem id da chamada: sem idempotência, nada aplicado", {
      organizationId: orgId,
      webhookSourceId: fonte.id,
      requestId,
    });
    return { status: 200, desfecho: "sem_id_da_chamada" };
  }

  // ── 1. Idempotência ──────────────────────────────────────────────────────
  const { data: anteriores } = await admin
    .from("webhook_events_log")
    .select("id, status")
    .eq("organization_id", orgId)
    .eq("provider", "generic")
    .eq("external_id", externalId)
    .in("status", ["processed", "received"])
    .limit(1);
  if (Array.isArray(anteriores) && anteriores.length > 0) {
    logger.info("[webhooks.in.3c] reenvio do mesmo evento: nada a fazer", { organizationId: orgId, externalId, requestId });
    return { status: 200, desfecho: "duplicado" };
  }

  const { data: logCriado } = await admin
    .from("webhook_events_log")
    .insert({ ...linhaDoLog, status: "received" })
    .select("id")
    .maybeSingle();
  const logId = (logCriado as { id?: string } | null)?.id ?? null;
  const fecharLog = async (status: "processed" | "error", erro?: string) => {
    if (!logId) return;
    await admin
      .from("webhook_events_log")
      .update({ status, processed_at: new Date().toISOString(), error_message: erro ?? null })
      .eq("id", logId)
      .eq("organization_id", orgId);
  };

  const categoria = categoriaDaTabulacao(lido);
  const metadataBase = {
    fonte: fonte.name,
    evento: lido.evento,
    chamada_id: lido.chamadaId,
    identificador: lido.identificador,
    tabulacao: lido.qualificacao.nome,
    tabulacao_id: lido.qualificacao.id,
    status_id: lido.statusId,
    causa: lido.causaDoDesligamento,
    agente: lido.agente,
    campanha: lido.campanha,
    categoria,
    conectou: CONECTOU[categoria],
  };

  // ── 2. "Atendeu" só registra: a tabulação vem no histórico ───────────────
  if (lido.evento === EVENTO_CONECTOU) {
    await fecharLog("processed");
    await audit({
      action: "webhook.tres_c_event",
      organizationId: orgId,
      resourceType: "webhook_source",
      resourceId: fonte.id,
      requestId,
      metadata: { ...metadataBase, desfecho: "conexao_registrada" },
    });
    return { status: 200, desfecho: "conexao_registrada", categoria };
  }

  try {
    const pipelineId = fonte.default_pipeline_id;
    const { negocio, por } = pipelineId
      ? await acharNegocio(admin, orgId, pipelineId, lido.identificador, lido.telefone)
      : { negocio: null, por: null };

    // ── 3. Não achou: fila de "Leads recebidos", nunca lead novo ───────────
    if (!negocio || !pipelineId) {
      // Fork 8004: o contato pode ter negócio ABERTO em outro funil (medido em
      // 18/12: número da Macro com negócio só em "Altus América"). Ali a ligação
      // fica REGISTRADA, sem mover etapa nem criar tarefa — isso continua sendo
      // só do funil da fonte.
      const outro = await acharNegocioEmQualquerFunil(admin, orgId, lido.telefone);
      if (outro) await gravarALigacaoDoEvento(admin, orgId, lido, categoria, outro, "webhook", requestId);
      await registrarCaptacao(admin, {
        organizationId: orgId,
        webhookSourceId: fonte.id,
        sourceName: fonte.name ?? "3C",
        outcome: "recusado",
        rejectReason: "tres_c_lead_nao_encontrado",
        capturedPhone: lido.telefone,
        fields: {
          identificador: lido.identificador,
          tabulacao: lido.qualificacao.nome,
          chamada_id: lido.chamadaId,
          campanha: lido.campanha,
        },
        remoteIp: e.origem.remoteIp,
        userAgent: e.origem.userAgent,
        origin: e.origem.origin,
        requestId,
      });
      await fecharLog("error", "3c_lead_nao_encontrado");
      await audit({
        action: "webhook.tres_c_event",
        organizationId: orgId,
        resourceType: "webhook_source",
        resourceId: fonte.id,
        requestId,
        metadata: { ...metadataBase, desfecho: "lead_nao_encontrado" },
      });
      logger.warn("[webhooks.in.3c] lead do 3C não encontrado no funil da fonte: foi para Leads recebidos", {
        organizationId: orgId,
        webhookSourceId: fonte.id,
        identificador: lido.identificador,
        requestId,
      });
      return { status: 200, desfecho: "lead_nao_encontrado", categoria };
    }

    // ── 3b. A ligação no negócio (fork 8004) ────────────────────────────────
    // Antes, o evento movia etapa e criava tarefa, mas a ligação em si não
    // ficava no negócio: só a que conectava E era transcrita deixava rastro.
    // Agora toda ligação encerrada vira `voice_calls` (provider 3c) + atividade
    // na linha do tempo. Idempotente por `3c:<id>`; falha aqui nunca derruba
    // etapa e tarefa.
    const ligacaoGravada = await gravarALigacaoDoEvento(admin, orgId, lido, categoria, negocio, "webhook", requestId);

    // ── 4. Etapa ───────────────────────────────────────────────────────────
    const ctx: HandlerCtx = {
      organization_id: orgId,
      actor: { type: "webhook_source", id: fonte.id },
      requestId,
    };
    const etapas = await etapasDoFunil(admin, orgId, pipelineId);
    const atual = etapas.find((s) => s.id === negocio.stage_id) ?? null;
    const nomeAlvo = etapaDaCategoria(categoria, fonte.etapas);
    const alvo = nomeAlvo
      ? (etapas.find((s) => normalizarRotulo(s.name) === normalizarRotulo(nomeAlvo)) ?? null)
      : null;
    let movido = false;
    let erroDoMovimento: string | null = null;
    if (nomeAlvo && !alvo) erroDoMovimento = `etapa "${nomeAlvo}" não existe no funil da fonte`;
    const aberto = (negocio.status ?? "open") === "open";
    if (alvo && aberto && alvo.id !== negocio.stage_id) {
      const avanca = !atual || alvo.position > atual.position;
      if (alvo.is_lost || avanca) {
        try {
          await moveLeadHandler(admin, ctx, negocio.id, {
            to_stage_id: alvo.id,
            reason: `3C: ${lido.qualificacao.nome ?? categoria}`,
            ...(alvo.is_lost ? { lost_reason: motivoDaPerdaDoTresC(categoria, await settingsDoFunil(admin, orgId, pipelineId)) } : {}),
          });
          movido = true;
        } catch (err) {
          // Recusa de negócio (motivo, campo exigido): fica no log e segue para a tarefa.
          if (err instanceof ApiError && err.status < 500) erroDoMovimento = `${err.code}: ${err.message}`;
          else throw err;
        }
      }
    }

    // ── 5. Tarefa da SDR ───────────────────────────────────────────────────
    let tarefaId: string | null = null;
    let erroDaTarefa: string | null = null;
    const tarefa = aberto || movido ? tarefaDaCategoria(categoria, lido, agora) : null;
    if (tarefa && !(await tarefaJaCriada(admin, orgId, negocio.id, marcadorDaChamada(lido.chamadaId!)))) {
      const r = await criarTarefaInterna(portaDaAplicacao(), {
        organizationId: orgId,
        titulo: tarefa.titulo,
        descricao: tarefa.descricao,
        venceEm: tarefa.venceEm,
        prioridade: tarefa.prioridade,
        // A dona do negócio (a SDR) fica com a tarefa; negócio sem dono gera
        // tarefa sem responsável, que aparece na lista da organização.
        atribuirA: negocio.owner_user_id ? "dono_do_lead" : { exato: null },
        leadId: negocio.id,
        origem: "webhook_3c",
        requestId,
      });
      if (r.ok) tarefaId = r.tarefa_id;
      else erroDaTarefa = r.codigo + (r.erro ? `: ${r.erro}` : "");
    }

    const erro = [erroDoMovimento, erroDaTarefa].filter(Boolean).join(" | ") || undefined;
    await fecharLog(erro ? "error" : "processed", erro);

    // ── 6. Transcrição e resumo (DEPOIS de etapa e tarefa, nunca no caminho) ──
    // Só ligação que conectou, só com a chave da fonte ligada. O trabalho vai
    // para o `event_log`; `pedirTranscricao` nunca lança.
    const transcricaoPedida =
      CONECTOU[categoria] && (await transcricaoLigadaNaFonte(admin, orgId, fonte.id))
        ? await pedirTranscricao(admin, orgId, {
            webhook_source_id: fonte.id,
            lead_id: negocio.id,
            contact_id: negocio.contact_id,
            chamada_id: lido.chamadaId!,
            gravacao: lido.gravacao,
            gravada: lido.gravada,
            agente: lido.agente,
            tabulacao: lido.qualificacao.nome,
            categoria,
          })
        : false;
    await audit({
      action: "webhook.tres_c_event",
      organizationId: orgId,
      resourceType: "crm_lead",
      resourceId: negocio.id,
      requestId,
      metadata: {
        ...metadataBase,
        desfecho: "processado",
        achado_por: por,
        etapa_de: atual?.name ?? null,
        etapa_para: movido ? (alvo?.name ?? null) : (atual?.name ?? null),
        movido,
        tarefa_id: tarefaId,
        transcricao_pedida: transcricaoPedida,
        ligacao_gravada: ligacaoGravada,
        erro: erro ?? null,
      },
    });
    return {
      status: 200,
      desfecho: "processado",
      leadId: negocio.id,
      categoria,
      etapa: { de: atual?.name ?? null, para: movido ? (alvo?.name ?? null) : (atual?.name ?? null), movido },
      tarefaId,
      transcricaoPedida,
      ligacaoGravada,
    };
  } catch (err) {
    const mensagem = err instanceof Error ? err.message : String(err);
    await fecharLog("error", mensagem.slice(0, 500));
    logger.error("[webhooks.in.3c] falha ao aplicar o evento do 3C; o reenvio refaz sem duplicar", {
      organizationId: orgId,
      webhookSourceId: fonte.id,
      requestId,
      errorMessage: mensagem,
    });
    return { status: 500, desfecho: "falhou", categoria };
  }
}
