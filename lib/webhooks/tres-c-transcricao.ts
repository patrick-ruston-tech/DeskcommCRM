/**
 * Transcrição e resumo das ligações CONECTADAS do discador 3C (fork).
 *
 * Quando uma ligação conectada termina (`call-history-was-created` com
 * tabulação que conectou), `tres-c-evento.ts` — DEPOIS de mover a etapa e
 * criar a tarefa — publica `tres_c.transcricao_pedida` no `event_log`. Este
 * módulo é o consumidor: baixa a gravação, transcreve, resume e grava UMA
 * anotação no negócio, visível na "Linha do tempo" do card.
 *
 * ═══ O que nunca acontece aqui ═══
 *
 * - Não mexe em etapa nem em tarefa: elas já foram aplicadas pelo webhook, e
 *   este trabalho roda depois, no dreno do `event_log`. Falha aqui não volta lá.
 * - Não guarda o áudio: ele vive num `Buffer` em memória durante a chamada à
 *   IA e é descartado. Nada vai para disco nem para o Storage.
 * - Não guarda a transcrição completa: ela só existe em memória entre a
 *   transcrição e o resumo. No card vai o RESUMO, dentro do `payload` da
 *   atividade (o que a cascata de LGPD redige), nunca no `reason`.
 * - Não loga telefone, transcrição, resumo, URL da gravação nem token.
 *
 * ═══ Retry ═══
 *
 * A gravação pode demorar a ficar pronta no 3C. Gravação indisponível (404,
 * corpo vazio, ainda sem URL) e falha transitória da IA reagendam o evento
 * (`status: "retry"`, que o dreno não conta como tentativa) na agenda fixa
 * contada a partir da criação do evento: 2 min, +10 min, +30 min e depois de
 * hora em hora, até 24 h. Passou disso, desiste e audita o desfecho.
 *
 * ═══ Deduplicação ═══
 *
 * A anotação leva `source_module = 'tres_c_transcricao'` e `source_id` = um
 * UUID derivado de (organização, id da chamada). O índice único parcial da
 * migration 8002 impede a segunda linha — reenvio do 3C, dois eventos da mesma
 * chamada, dois workers ao mesmo tempo. Antes de gastar com IA, a existência
 * da linha é conferida; depois, o `23505` do insert é tratado como "já feito".
 */
import { createHash } from "node:crypto";

import type { SupabaseClient } from "@supabase/supabase-js";

import type { AuditAction } from "@/lib/audit/actions";
import type { EventRow, HandlerResult } from "@/lib/event-log/dispatcher";
import { buildLeadActivityRow } from "@/lib/leads/activity-emitter";
import { logger } from "@/lib/logger";
import { marcadorDaChamada } from "@/lib/webhooks/tres-c";
import type { DesfechoDaNota, EntradaDaNota } from "@/lib/webhooks/tres-c-nota-da-ligacao";

export const EVENTO_TRANSCRICAO_DO_TRES_C = "tres_c.transcricao_pedida";
export const CHAVE_DO_CONSUMIDOR = "tres_c_transcricao";
/** `crm_lead_activities.source_module` da anotação (e do índice único). */
export const MODULO_DA_ANOTACAO = "tres_c_transcricao";
export const MODELO_DE_TRANSCRICAO = "gpt-4o-transcribe";
export const MODELO_DO_RESUMO = "gpt-5.6-terra";
export const ACAO_DE_AUDITORIA: AuditAction = "webhook.tres_c_transcricao";

/** Limite do `/v1/audio/transcriptions` da OpenAI. */
export const TETO_DO_AUDIO_BYTES = 25_000_000;
const TEMPO_DO_DOWNLOAD_MS = 60_000;

// ─── A agenda de tentativas ─────────────────────────────────────────────────

const MINUTO = 60_000;
export const JANELA_DE_TENTATIVAS_MS = 24 * 60 * MINUTO;

/**
 * Os instantes (ms desde a criação do evento) em que a gravação é procurada de
 * novo: 2 min, 12 min, 42 min, e depois de hora em hora até 24 h.
 */
export function agendaDeTentativas(): number[] {
  const marcos = [2 * MINUTO, 12 * MINUTO, 42 * MINUTO];
  let t = marcos[marcos.length - 1]!;
  while (t + 60 * MINUTO <= JANELA_DE_TENTATIVAS_MS) {
    t += 60 * MINUTO;
    marcos.push(t);
  }
  return marcos;
}

/** O próximo instante da agenda depois de `agora`, ou `null` quando a janela de 24 h acabou. */
export function proximaTentativa(criadoEm: Date, agora: Date): Date | null {
  const decorrido = agora.getTime() - criadoEm.getTime();
  const proximo = agendaDeTentativas().find((m) => m > decorrido);
  return proximo === undefined ? null : new Date(criadoEm.getTime() + proximo);
}

/** UUID estável (forma v5, SHA-1) de (organização, chamada): o `source_id` da anotação. */
export function idDaAnotacao(organizationId: string, chamadaId: string): string {
  const h = createHash("sha1").update(`tres_c_transcricao:${organizationId}:${chamadaId}`).digest();
  h[6] = (h[6]! & 0x0f) | 0x50;
  h[8] = (h[8]! & 0x3f) | 0x80;
  const x = h.subarray(0, 16).toString("hex");
  return `${x.slice(0, 8)}-${x.slice(8, 12)}-${x.slice(12, 16)}-${x.slice(16, 20)}-${x.slice(20, 32)}`;
}

// ─── O pedido (payload do evento) ───────────────────────────────────────────

export interface PedidoDeTranscricao {
  webhook_source_id: string;
  lead_id: string;
  contact_id: string | null;
  chamada_id: string;
  /** URL da gravação vinda no evento do 3C (`recording`), quando veio. */
  gravacao: string | null;
  /** `recorded` do 3C: `false` = não gravada. */
  gravada: boolean | null;
  tabulacao: string | null;
  categoria: string;
  /** Nome do agente do 3C que ligou (vai no cabeçalho da nota). Pedidos antigos não têm. */
  agente?: string | null;
}

export function lerPedido(payload: Record<string, unknown> | null | undefined): PedidoDeTranscricao | null {
  if (!payload) return null;
  const s = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : null);
  const fonte = s(payload.webhook_source_id);
  const lead = s(payload.lead_id);
  const chamada = s(payload.chamada_id);
  if (!fonte || !lead || !chamada) return null;
  return {
    webhook_source_id: fonte,
    lead_id: lead,
    contact_id: s(payload.contact_id),
    chamada_id: chamada,
    gravacao: s(payload.gravacao),
    gravada: typeof payload.gravada === "boolean" ? payload.gravada : null,
    tabulacao: s(payload.tabulacao),
    categoria: s(payload.categoria) ?? "nao_mapeada",
    agente: s(payload.agente),
  };
}

/**
 * Publica o pedido no `event_log`. NUNCA lança: perder o resumo é ruim; derrubar
 * o webhook que já moveu a etapa e criou a tarefa é pior.
 */
export async function pedirTranscricao(
  admin: SupabaseClient,
  organizationId: string,
  pedido: PedidoDeTranscricao,
): Promise<boolean> {
  try {
    const { error } = await admin.from("event_log").insert({
      organization_id: organizationId,
      event_type: EVENTO_TRANSCRICAO_DO_TRES_C,
      entity_kind: "lead",
      entity_id: pedido.lead_id,
      payload: pedido,
    });
    if (error) {
      logger.warn("[tres-c.transcricao] pedido de transcrição não publicado", {
        organizationId,
        chamadaId: pedido.chamada_id,
        error: error.message,
      });
      return false;
    }
    return true;
  } catch (err) {
    logger.warn("[tres-c.transcricao] falha inesperada ao publicar o pedido", {
      organizationId,
      chamadaId: pedido.chamada_id,
      error: err instanceof Error ? err.message : String(err),
    });
    return false;
  }
}

// ─── A gravação ─────────────────────────────────────────────────────────────

export interface FonteDaTranscricao {
  id: string;
  transcribe_calls: boolean;
  /** Token da API do 3C, já decifrado (só em memória). */
  token: string | null;
  /** `https://<empresa>.3c.plus` — a base da API da empresa no 3C. */
  base: string | null;
}

export type BaixaDaGravacao =
  | { tipo: "ok"; audio: Buffer; mime: string }
  | { tipo: "indisponivel"; http: number | null }
  | { tipo: "sem_autorizacao"; http: number }
  | { tipo: "grande_demais" }
  | { tipo: "sem_via" };

/**
 * Hosts do 3C para onde a URL do evento pode apontar. O evento NÃO é assinado
 * (o 3C só manda o token na URL do webhook): seguir qualquer URL do corpo seria
 * SSRF, e mandar o token da API a um host qualquer o entregaria de bandeja.
 */
export function hostDoTresC(url: string, base: string | null): boolean {
  let host: string;
  try {
    const u = new URL(url);
    if (u.protocol !== "https:") return false;
    host = u.hostname.toLowerCase();
  } catch {
    return false;
  }
  if (base) {
    try {
      if (new URL(base).hostname.toLowerCase() === host) return true;
    } catch {
      /* base malformada: só a lista abaixo vale */
    }
  }
  return host === "3c.plus" || host.endsWith(".3c.plus") || host.endsWith(".3c.fluxoti.com") || host === "3c.fluxoti.com";
}

/** As vias, na ordem: a URL do evento primeiro; a rota da API pelo id, como reserva. */
export function viasDaGravacao(pedido: PedidoDeTranscricao, fonte: FonteDaTranscricao): string[] {
  const vias: string[] = [];
  if (pedido.gravacao && hostDoTresC(pedido.gravacao, fonte.base)) vias.push(pedido.gravacao);
  if (fonte.token && fonte.base) {
    const base = fonte.base.trim().replace(/\/+$/, "").replace(/\/api\/v1$/, "");
    const pelaApi = `${base}/api/v1/calls/${encodeURIComponent(pedido.chamada_id)}/recording`;
    if (hostDoTresC(pelaApi, fonte.base) && !vias.includes(pelaApi)) vias.push(pelaApi);
  }
  return vias;
}

async function lerAudio(res: Response): Promise<BaixaDaGravacao> {
  const tamanho = Number(res.headers.get("content-length") ?? "0");
  if (tamanho > TETO_DO_AUDIO_BYTES) return { tipo: "grande_demais" };
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.byteLength === 0) return { tipo: "indisponivel", http: res.status };
  if (buf.byteLength > TETO_DO_AUDIO_BYTES) return { tipo: "grande_demais" };
  const mime = (res.headers.get("content-type") ?? "audio/mpeg").split(";")[0]!.trim().toLowerCase();
  return { tipo: "ok", audio: buf, mime: mime.startsWith("audio/") ? mime : "audio/mpeg" };
}

async function tentarVia(
  url: string,
  token: string | null,
  fetchImpl: typeof fetch,
): Promise<BaixaDaGravacao> {
  // O 3C autentica a API pelo `api_token`. Vai primeiro no cabeçalho; se o 3C
  // recusar, vai como parâmetro (a convenção da API deles). A URL montada
  // NUNCA vai para log.
  const tentativas: Array<{ url: string; headers: Record<string, string> }> = [];
  tentativas.push({ url, headers: token ? { Authorization: `Bearer ${token}` } : {} });
  if (token) {
    const u = new URL(url);
    u.searchParams.set("api_token", token);
    tentativas.push({ url: u.toString(), headers: {} });
  }
  let ultimo: BaixaDaGravacao = { tipo: "indisponivel", http: null };
  for (const t of tentativas) {
    let res: Response;
    try {
      res = await fetchImpl(t.url, { headers: t.headers, signal: AbortSignal.timeout(TEMPO_DO_DOWNLOAD_MS) });
    } catch {
      return { tipo: "indisponivel", http: null };
    }
    if (res.status === 401 || res.status === 403) {
      ultimo = { tipo: "sem_autorizacao", http: res.status };
      continue;
    }
    if (!res.ok) return { tipo: "indisponivel", http: res.status };
    const tipo = (res.headers.get("content-type") ?? "").toLowerCase();
    if (tipo.includes("json")) {
      // Algumas rotas devolvem `{ url }` (link assinado) em vez do arquivo.
      const corpo = (await res.json().catch(() => null)) as { url?: unknown; data?: { url?: unknown } } | null;
      const link = typeof corpo?.url === "string" ? corpo.url : typeof corpo?.data?.url === "string" ? corpo.data.url : null;
      if (!link || !link.startsWith("https://")) return { tipo: "indisponivel", http: res.status };
      try {
        const r2 = await fetchImpl(link, { signal: AbortSignal.timeout(TEMPO_DO_DOWNLOAD_MS) });
        if (!r2.ok) return { tipo: "indisponivel", http: r2.status };
        return await lerAudio(r2);
      } catch {
        return { tipo: "indisponivel", http: null };
      }
    }
    return await lerAudio(res);
  }
  return ultimo;
}

export async function baixarGravacao(
  pedido: PedidoDeTranscricao,
  fonte: FonteDaTranscricao,
  fetchImpl: typeof fetch,
): Promise<BaixaDaGravacao> {
  const vias = viasDaGravacao(pedido, fonte);
  if (vias.length === 0) return { tipo: "sem_via" };
  let pior: BaixaDaGravacao = { tipo: "indisponivel", http: null };
  for (const via of vias) {
    // O token só vai a host do 3C (`viasDaGravacao` já filtrou).
    const r = await tentarVia(via, fonte.token, fetchImpl);
    if (r.tipo === "ok" || r.tipo === "grande_demais") return r;
    if (r.tipo === "sem_autorizacao") pior = r;
    else if (pior.tipo !== "sem_autorizacao") pior = r;
  }
  return pior;
}

// ─── O resumo ───────────────────────────────────────────────────────────────

export const INSTRUCAO_DO_RESUMO = [
  "Você resume ligações de pré-venda imobiliária feitas por uma SDR para um lead.",
  "Escreva em português do Brasil, de 3 a 6 linhas curtas, exatamente nestes rótulos (um por linha, omita a linha de BANT se nada apareceu):",
  "Interesse: <o que o lead quer e o quanto demonstrou interesse>",
  "BANT: <só o que apareceu: orçamento, quem decide, necessidade, prazo>",
  "Objeções: <objeções levantadas, ou 'nenhuma mencionada'>",
  "Próximo passo: <o que ficou combinado, com data e hora se foram ditas, ou 'nada combinado'>",
  "Regras: use só o que está na transcrição, nunca invente nem suponha. Se a transcrição for curta ou confusa, diga isso.",
  "Não escreva telefone, e-mail, CPF, endereço nem valores de documentos. Sem saudação, sem markdown.",
].join("\n");

export function promptDoResumo(transcricao: string, tabulacao: string | null): string {
  return `Tabulação no discador: ${tabulacao ?? "sem tabulação"}.\n\nTranscrição da ligação:\n"""\n${transcricao}\n"""`;
}

/** Corta o que o modelo devolver para caber no card: até 6 linhas e 1.200 caracteres. */
export function normalizarResumo(texto: string): string {
  const linhas = texto
    .replace(/\r/g, "")
    .split("\n")
    .map((l) => l.replace(/^[\s*•-]+/, "").replace(/\*\*/g, "").trim())
    .filter(Boolean)
    .slice(0, 6);
  return linhas.join("\n").slice(0, 1200);
}

// ─── O consumidor ───────────────────────────────────────────────────────────

export interface ResultadoDaIA {
  texto: string;
  custoCents?: number | null;
}

export interface DepsDaTranscricao {
  admin: SupabaseClient;
  agora: () => Date;
  fetch: typeof fetch;
  /** Decifra o token da API do 3C guardado na fonte. */
  decifrar: (cifrado: string) => Promise<string | null>;
  /** A chave OpenAI DA ORGANIZAÇÃO (credencial cadastrada), nunca a da instalação. */
  chaveOpenAI: (organizationId: string) => Promise<string | null>;
  transcrever: (e: { apiKey: string; audio: Buffer; mime: string }) => Promise<ResultadoDaIA>;
  resumir: (e: { apiKey: string; transcricao: string; tabulacao: string | null }) => Promise<ResultadoDaIA>;
  audit: (e: {
    action: AuditAction;
    organizationId: string;
    resourceType: string;
    resourceId: string;
    requestId?: string;
    metadata: Record<string, unknown>;
  }) => Promise<void>;
  /**
   * A nota interna com o resumo na conversa do lead (`tres-c-nota-da-ligacao.ts`).
   * Opcional: sem ela, só a atividade no card. Nunca lança.
   */
  anotarNaConversa?: (e: EntradaDaNota) => Promise<DesfechoDaNota>;
}

export type DesfechoDaTranscricao =
  | "resumida"
  | "ja_resumida"
  | "nao_gravada"
  | "gravacao_indisponivel_24h"
  | "gravacao_sem_autorizacao_24h"
  | "sem_via_para_a_gravacao"
  | "audio_grande_demais"
  | "sem_credencial_openai"
  | "credencial_openai_recusada"
  | "transcricao_vazia"
  | "falha_da_ia_24h";

function erroHttp(err: unknown): number | null {
  const m = /(?:transcription_|status[ :]?)(\d{3})/.exec(err instanceof Error ? err.message : String(err));
  if (m) return Number(m[1]);
  const s = (err as { statusCode?: unknown; status?: unknown } | null)?.statusCode ?? (err as { status?: unknown } | null)?.status;
  return typeof s === "number" ? s : null;
}

export async function processarPedidoDeTranscricao(row: EventRow, deps: DepsDaTranscricao): Promise<HandlerResult> {
  const pedido = lerPedido(row.payload);
  const orgId = row.organization_id;
  if (!pedido) return { consumer_key: CHAVE_DO_CONSUMIDOR, status: "skipped", detail: "pedido_invalido" };

  const agora = deps.agora();
  // Sem a idade não dá para afirmar que passou de 24 h: conta como recém-criado.
  const criadoEm = row.created_at ? new Date(row.created_at) : agora;

  const auditar = (desfecho: DesfechoDaTranscricao, extra: Record<string, unknown> = {}) =>
    deps.audit({
      action: ACAO_DE_AUDITORIA,
      organizationId: orgId,
      resourceType: "crm_lead",
      resourceId: pedido.lead_id,
      metadata: {
        desfecho,
        chamada_id: pedido.chamada_id,
        webhook_source_id: pedido.webhook_source_id,
        tabulacao: pedido.tabulacao,
        categoria: pedido.categoria,
        minutos_desde_a_ligacao: Math.round((agora.getTime() - criadoEm.getTime()) / MINUTO),
        ...extra,
      },
    });
  const desistir = async (desfecho: DesfechoDaTranscricao, extra: Record<string, unknown> = {}): Promise<HandlerResult> => {
    await auditar(desfecho, extra);
    logger.info("[tres-c.transcricao] encerrado sem resumo", { organizationId: orgId, chamadaId: pedido.chamada_id, desfecho });
    return { consumer_key: CHAVE_DO_CONSUMIDOR, status: "ok", detail: desfecho };
  };
  /** Reagenda dentro da janela; fora dela, desiste com o desfecho dado. */
  const deNovo = async (
    motivo: string,
    desfechoAoDesistir: DesfechoDaTranscricao,
    extra: Record<string, unknown> = {},
  ): Promise<HandlerResult> => {
    const quando = proximaTentativa(criadoEm, agora);
    if (!quando) return desistir(desfechoAoDesistir, extra);
    return { consumer_key: CHAVE_DO_CONSUMIDOR, status: "retry", retry_at: quando.toISOString(), detail: motivo };
  };

  /** A nota na conversa, se a dependência existe. Nunca derruba o resumo. */
  const anotar = async (resumo: string): Promise<DesfechoDaNota | null> => {
    if (!deps.anotarNaConversa) return null;
    try {
      return await deps.anotarNaConversa({
        organizationId: orgId,
        leadId: pedido.lead_id,
        contactId: pedido.contact_id,
        chamadaId: pedido.chamada_id,
        agente: pedido.agente ?? null,
        resumo,
        criadoEm,
      });
    } catch {
      return "nota_nao_gravada";
    }
  };

  // 1 · A chave da fonte ainda está ligada? (pode ter sido desligada depois do pedido)
  const { data: linhaDaFonte, error: errFonte } = await deps.admin
    .from("webhook_sources")
    .select("id, transcribe_calls, tres_c_api_token_encrypted, tres_c_api_base_url")
    .eq("id", pedido.webhook_source_id)
    .eq("organization_id", orgId)
    .maybeSingle();
  if (errFonte) return deNovo("leitura_da_fonte_falhou", "falha_da_ia_24h", { erro: "leitura_da_fonte" });
  const f = linhaDaFonte as {
    id: string;
    transcribe_calls?: boolean | null;
    tres_c_api_token_encrypted?: string | null;
    tres_c_api_base_url?: string | null;
  } | null;
  if (!f || f.transcribe_calls !== true) {
    return { consumer_key: CHAVE_DO_CONSUMIDOR, status: "skipped", detail: "transcricao_desligada_na_fonte" };
  }

  // 2 · Já resumida? (reenvio, evento duplicado, outro worker) — antes de gastar.
  const idDaNota = idDaAnotacao(orgId, pedido.chamada_id);
  const { data: existentes } = await deps.admin
    .from("crm_lead_activities")
    .select("id, payload")
    .eq("organization_id", orgId)
    .eq("source_module", MODULO_DA_ANOTACAO)
    .eq("source_id", idDaNota)
    .limit(1);
  if (Array.isArray(existentes) && existentes.length > 0) {
    // O resumo já existe: sem gastar IA, garante a nota (reenvio do evento = backfill da nota).
    const jaFeito = (existentes[0] as { payload?: { resumo_da_ligacao?: unknown } | null }).payload;
    const resumoExistente = typeof jaFeito?.resumo_da_ligacao === "string" ? jaFeito.resumo_da_ligacao : "";
    const nota = resumoExistente ? await anotar(resumoExistente) : null;
    return { consumer_key: CHAVE_DO_CONSUMIDOR, status: "ok", detail: nota ? `ja_resumida:${nota}` : "ja_resumida" };
  }

  if (pedido.gravada === false) return desistir("nao_gravada");

  // 3 · A gravação.
  const fonte: FonteDaTranscricao = {
    id: f.id,
    transcribe_calls: true,
    token: f.tres_c_api_token_encrypted ? await deps.decifrar(f.tres_c_api_token_encrypted) : null,
    base: f.tres_c_api_base_url ?? null,
  };
  const baixa = await baixarGravacao(pedido, fonte, deps.fetch);
  if (baixa.tipo === "sem_via") {
    // Sem URL no evento e sem token+base na fonte: nada vai mudar esperando.
    return desistir("sem_via_para_a_gravacao", { tem_url_no_evento: pedido.gravacao !== null, tem_token: fonte.token !== null });
  }
  if (baixa.tipo === "grande_demais") return desistir("audio_grande_demais");
  if (baixa.tipo === "sem_autorizacao") {
    return deNovo("gravacao_sem_autorizacao", "gravacao_sem_autorizacao_24h", { http: baixa.http, tem_token: fonte.token !== null });
  }
  if (baixa.tipo === "indisponivel") {
    return deNovo("gravacao_indisponivel", "gravacao_indisponivel_24h", { http: baixa.http });
  }

  // 4 · A chave de IA da organização.
  const apiKey = await deps.chaveOpenAI(orgId);
  if (!apiKey) return desistir("sem_credencial_openai");

  // 5 · Transcrição (só em memória) e resumo.
  let transcricao: ResultadoDaIA;
  let resumo: ResultadoDaIA;
  try {
    transcricao = await deps.transcrever({ apiKey, audio: baixa.audio, mime: baixa.mime });
  } catch (err) {
    const http = erroHttp(err);
    if (http === 401 || http === 403) return desistir("credencial_openai_recusada", { etapa: "transcricao", http });
    logger.warn("[tres-c.transcricao] a transcrição falhou; reagendada", { organizationId: orgId, chamadaId: pedido.chamada_id, http });
    return deNovo("falha_na_transcricao", "falha_da_ia_24h", { etapa: "transcricao", http });
  } finally {
    // O áudio não sobrevive à chamada: solta a referência para o GC.
    baixa.audio.fill(0);
  }
  if (!transcricao.texto.trim()) return desistir("transcricao_vazia", { custo_transcricao_cents: transcricao.custoCents ?? null });
  try {
    resumo = await deps.resumir({ apiKey, transcricao: transcricao.texto, tabulacao: pedido.tabulacao });
  } catch (err) {
    const http = erroHttp(err);
    if (http === 401 || http === 403) return desistir("credencial_openai_recusada", { etapa: "resumo", http });
    logger.warn("[tres-c.transcricao] o resumo falhou; reagendado", { organizationId: orgId, chamadaId: pedido.chamada_id, http });
    return deNovo("falha_no_resumo", "falha_da_ia_24h", { etapa: "resumo", http });
  }
  const caracteresDaTranscricao = transcricao.texto.length;
  transcricao = { texto: "" };
  const texto = normalizarResumo(resumo.texto);
  if (!texto) return deNovo("resumo_vazio", "falha_da_ia_24h", { etapa: "resumo" });

  // 6 · A anotação no card, deduplicada pelo índice único.
  const linha = buildLeadActivityRow({
    organizationId: orgId,
    leadId: pedido.lead_id,
    contactId: pedido.contact_id,
    type: "note",
    sourceModule: MODULO_DA_ANOTACAO,
    sourceId: idDaNota,
    actor: { type: "webhook_source", id: pedido.webhook_source_id },
    // O `reason` não leva conteúdo da conversa (a cascata de LGPD não o redige).
    reason: `Resumo da ligação do 3C (${pedido.tabulacao ?? "sem tabulação"}) ${marcadorDaChamada(pedido.chamada_id)}`,
    payload: {
      resumo_da_ligacao: texto,
      chamada_id: pedido.chamada_id,
      tabulacao: pedido.tabulacao,
      modelo_transcricao: MODELO_DE_TRANSCRICAO,
      modelo_resumo: MODELO_DO_RESUMO,
    },
  });
  const { error: errInsert } = await deps.admin.from("crm_lead_activities").insert(linha);
  if (errInsert) {
    if ((errInsert as { code?: string }).code === "23505") {
      const nota = await anotar(texto);
      return { consumer_key: CHAVE_DO_CONSUMIDOR, status: "ok", detail: nota ? `ja_resumida:${nota}` : "ja_resumida" };
    }
    logger.error("[tres-c.transcricao] a anotação não foi gravada", { organizationId: orgId, chamadaId: pedido.chamada_id, error: errInsert.message });
    return { consumer_key: CHAVE_DO_CONSUMIDOR, status: "error", detail: "anotacao_nao_gravada" };
  }

  // 7 · A nota interna na conversa (depois do card; falha aqui não desfaz o resumo).
  const nota = await anotar(texto);

  await auditar("resumida", {
    nota_da_conversa: nota,
    modelo_transcricao: MODELO_DE_TRANSCRICAO,
    modelo_resumo: MODELO_DO_RESUMO,
    custo_transcricao_cents: transcricao.custoCents ?? null,
    custo_resumo_cents: resumo.custoCents ?? null,
    caracteres_da_transcricao: caracteresDaTranscricao,
    linhas_do_resumo: texto.split("\n").length,
  });
  return { consumer_key: CHAVE_DO_CONSUMIDOR, status: "ok", detail: "resumida" };
}
