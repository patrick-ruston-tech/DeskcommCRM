/**
 * API4COM — o núcleo do botão Ligar (fork, migration 8004).
 *
 * Reaproveitado do widget "Ruston Pré-vendas" do Kommo (Sales Hub,
 * `supabase/functions/_shared/prevendas_voz.ts` e `prevendas_voz_resultado.ts`),
 * que já discava pela API4COM em produção:
 *
 * - DISCAR: `POST {base}/calls` com `{ extension, caller, called, metadata }` e o
 *   token cru no header `Authorization` (sem "Bearer"). A API4COM toca PRIMEIRO
 *   o ramal do vendedor (app, extensão ou webphone da 4com) e, quando ele
 *   atende, liga para o cliente. O POST só responde quando a chamada conecta
 *   (até ~45 s), por isso quem chama não espera por ele na requisição do
 *   navegador.
 * - RESULTADO: o id devolvido pelo POST não é o id do CDR. O elo é o `metadata`
 *   que mandamos (`voice_call_id`), que volta no CDR (`GET {base}/calls?filter=`)
 *   e no webhook de fim de ligação. `duration` do CDR = tempo de conversa
 *   (0 sem atendimento); `record_url` = gravação.
 * - FUSO: a API4COM devolve horário de Brasília rotulado como Z.
 *
 * Este arquivo é PURO, salvo `discarNaApi4com` e `buscarCdrsNaApi4com`, que só
 * fazem o fetch. Nunca loga token nem telefone inteiro.
 */

export const API4COM_BASE_PADRAO = "https://api.api4com.com/api/v1";
/** A API4COM devolve horário de Brasília rotulado como Z. */
export const FUSO_4COM_S = 3 * 3600;
/** O POST /calls só responde quando a chamada conecta. */
export const PRAZO_DISCAR_MS = 45_000;
export const PRAZO_LEITURA_MS = 8_000;

// ─── telefones ──────────────────────────────────────────────────────────────

/**
 * Normaliza um telefone brasileiro para E.164 (+55DDDNÚMERO). Aceita máscara,
 * DDI e zero de operadora/tronco. Devolve null se não for um número BR
 * plausível (DDD 11–99 sem final 0; fixo 8 dígitos 2–5, celular 9 dígitos com 9).
 */
export function telefoneE164(bruto: string | null | undefined): string | null {
  let d = String(bruto ?? "").replace(/\D/g, "");
  if (d.startsWith("00")) d = d.slice(2);
  if ((d.length === 12 || d.length === 13) && d.startsWith("55")) d = d.slice(2);
  else if ((d.length === 11 || d.length === 12) && d.startsWith("0")) d = d.slice(1);
  if (d.length !== 10 && d.length !== 11) return null;
  const ddd = Number(d.slice(0, 2));
  const num = d.slice(2);
  if (ddd < 11 || ddd % 10 === 0) return null;
  if (num.length === 9 && num[0] !== "9") return null;
  // celular gravado no formato antigo (8 dígitos começando com 6–9): hoje tem o 9 na frente
  if (num.length === 8 && /^[6-9]/.test(num)) return `+55${d.slice(0, 2)}9${num}`;
  if (num.length === 8 && !/^[2-5]/.test(num)) return null;
  return `+55${d}`;
}

/** Telefone mascarado para tela de status, log e auditoria: +55 47 *****-3673. */
export function telefoneMascarado(e164: string | null | undefined): string {
  const d = String(e164 ?? "").replace(/\D/g, "").replace(/^55/, "");
  if (d.length < 6) return "***";
  return `+55 ${d.slice(0, 2)} ${"*".repeat(Math.max(0, d.length - 6))}-${d.slice(-4)}`;
}

/** Ramal válido da API4COM (2 a 8 dígitos). */
export function ramalValido(r: unknown): r is string {
  return typeof r === "string" && /^[0-9]{2,8}$/.test(r);
}

// ─── discagem ───────────────────────────────────────────────────────────────

export type ResultadoDaDiscagem =
  | { ok: true; chamadaId: string | null }
  | { ok: false; erro: "provedor_auth" | "provedor_limite" | "provedor_indisponivel" | "provedor_recusou"; mensagem: string; incerto: boolean };

/** Lê a resposta do POST /calls. Mensagem curta e sem dado sensível. */
export function interpretarDiscagem(status: number, corpo: unknown): ResultadoDaDiscagem {
  const j = (corpo && typeof corpo === "object" ? corpo : {}) as Record<string, unknown>;
  const erro = j.error && typeof j.error === "object" ? (j.error as Record<string, unknown>) : null;
  const msg = String(erro?.message ?? j.message ?? j.detail ?? "")
    .replace(/\s+/g, " ")
    // o provedor pode repetir o número no erro: nunca grava sequência longa de dígitos
    .replace(/\+?\d[\d\s().-]{5,}\d/g, "[número]")
    .slice(0, 200);
  if (status >= 200 && status < 300) return { ok: true, chamadaId: j.id != null ? String(j.id) : null };
  if (status === 401 || status === 403)
    return { ok: false, erro: "provedor_auth", mensagem: "A API4COM recusou a credencial da organização.", incerto: false };
  if (status === 429)
    return { ok: false, erro: "provedor_limite", mensagem: "Limite de ligações da API4COM atingido; tente em 1 minuto.", incerto: false };
  if (status === 0 || status >= 500)
    return { ok: false, erro: "provedor_indisponivel", mensagem: msg || "A API4COM não respondeu.", incerto: true };
  return { ok: false, erro: "provedor_recusou", mensagem: msg || `A API4COM recusou a ligação (${status}).`, incerto: false };
}

export interface PedidoDeDiscagem {
  base: string;
  token: string;
  ramal: string;
  destinoE164: string;
  metadata: Record<string, string>;
  fetchImpl?: typeof fetch;
}

/** POST /calls. Falha de rede vira `provedor_indisponivel` incerto (a ligação pode ter saído). */
export async function discarNaApi4com(p: PedidoDeDiscagem): Promise<ResultadoDaDiscagem> {
  const f = p.fetchImpl ?? fetch;
  let status = 0;
  let corpo: unknown = null;
  try {
    const r = await f(`${p.base.replace(/\/+$/, "")}/calls`, {
      method: "POST",
      headers: { Authorization: p.token, "Content-Type": "application/json" },
      signal: AbortSignal.timeout(PRAZO_DISCAR_MS),
      body: JSON.stringify({ extension: p.ramal, caller: p.ramal, called: p.destinoE164, metadata: p.metadata }),
    });
    status = r.status;
    try {
      corpo = await r.json();
    } catch {
      corpo = null;
    }
  } catch {
    status = 0;
  }
  return interpretarDiscagem(status, corpo);
}

// ─── resultado (CDR / webhook) ──────────────────────────────────────────────

/** Instante real (epoch s) de um horário da API4COM ("Brasília rotulado Z"). */
export function instante4com(v: unknown): number | null {
  if (typeof v !== "string" || !v.trim()) return null;
  const s = v.includes("T") ? v : v.replace(" ", "T");
  const t = Date.parse(/[zZ]|[+-]\d\d:?\d\d$/.test(s) ? s : `${s}Z`);
  return Number.isFinite(t) ? Math.floor(t / 1000) + FUSO_4COM_S : null;
}

/** epoch s real → horário no formato da API4COM, para o filtro where.started_at. */
export function rotulo4com(s: number): string {
  return new Date((s - FUSO_4COM_S) * 1000).toISOString();
}

const CAUSAS: Record<string, { rotulo: string; fim: string }> = {
  USER_BUSY: { rotulo: "ocupado", fim: "busy" },
  NO_ANSWER: { rotulo: "não atendida", fim: "timeout" },
  NO_USER_RESPONSE: { rotulo: "não atendida", fim: "timeout" },
  ALLOTTED_TIMEOUT: { rotulo: "não atendida", fim: "timeout" },
  RECOVERY_ON_TIMER_EXPIRE: { rotulo: "não atendida", fim: "timeout" },
  ORIGINATOR_CANCEL: { rotulo: "cancelada antes de atender", fim: "cancelled" },
  CALL_REJECTED: { rotulo: "recusada", fim: "rejected" },
  UNALLOCATED_NUMBER: { rotulo: "número inexistente", fim: "failed" },
  NUMBER_CHANGED: { rotulo: "número inexistente", fim: "failed" },
  INVALID_NUMBER_FORMAT: { rotulo: "número inválido", fim: "failed" },
  NO_ROUTE_DESTINATION: { rotulo: "número inexistente", fim: "failed" },
  SUBSCRIBER_ABSENT: { rotulo: "fora de área ou desligado", fim: "timeout" },
};

export interface FinalDaLigacao {
  atendida: boolean;
  /** "atendida", "não atendida", "ocupado"… para a tela e a linha do tempo. */
  rotulo: string;
  /** `voice_calls.end_reason`. */
  fim: string;
  duracaoS: number;
  gravacao: string | null;
  causa: string;
  inicioS: number | null;
  fimS: number | null;
}

/**
 * CDR (ou webhook de fim) → resultado. Aceita os dois formatos de campo:
 * CDR (`hangup_cause`, `record_url`, `started_at`) e webhook
 * (`hangupCause`, `recordUrl`, `startedAt`). Atendida = conversa > 0 s (ou
 * gravação) com encerramento normal.
 */
export function resultadoDoCdr(c: Record<string, unknown> | null | undefined): FinalDaLigacao {
  const x = c ?? {};
  const causa = String(x.hangup_cause ?? x.hangupCause ?? "").toUpperCase();
  const duracaoS = Math.max(0, Math.round(Number(x.duration) || 0));
  const url = x.record_url ?? x.recordUrl;
  const gravacao = typeof url === "string" && /^https:\/\//.test(url) ? url : null;
  const atendida = (duracaoS > 0 || !!gravacao) && (causa === "NORMAL_CLEARING" || causa === "SUCCESS" || causa === "");
  const conhecida = CAUSAS[causa];
  const rotulo = atendida
    ? "atendida"
    : (conhecida?.rotulo ?? (causa === "NORMAL_CLEARING" ? "não atendida" : `não completou (${causa || "sem causa"})`));
  const fim = atendida ? "user_ended" : (conhecida?.fim ?? (causa === "NORMAL_CLEARING" ? "timeout" : "failed"));
  return {
    atendida,
    rotulo,
    fim,
    duracaoS,
    gravacao: atendida ? gravacao : null,
    causa,
    inicioS: instante4com(x.started_at ?? x.startedAt),
    fimS: instante4com(x.ended_at ?? x.endedAt),
  };
}

/** O CDR está encerrado (tem fim e causa)? Registro em andamento não conclui. */
export function cdrEncerrado(c: Record<string, unknown> | null | undefined): boolean {
  if (!c) return false;
  return instante4com(c.ended_at ?? c.endedAt) != null && String(c.hangup_cause ?? c.hangupCause ?? "").trim() !== "";
}

/** O metadata que volta no CDR/webhook (objeto ou string JSON). */
export function metadataDe(c: Record<string, unknown> | null | undefined): Record<string, unknown> {
  const m = c?.metadata;
  if (m && typeof m === "object" && !Array.isArray(m)) return m as Record<string, unknown>;
  if (typeof m === "string" && m.trim().startsWith("{")) {
    try {
      const p = JSON.parse(m) as unknown;
      return p && typeof p === "object" && !Array.isArray(p) ? (p as Record<string, unknown>) : {};
    } catch {
      return {};
    }
  }
  return {};
}

/** O CDR desta ligação: `metadata.voice_call_id` e `metadata.org` conferem. */
export function acharCdrDaLigacao(
  lista: unknown,
  voiceCallId: string,
  organizationId: string,
): Record<string, unknown> | null {
  if (!Array.isArray(lista)) return null;
  for (const c of lista) {
    if (!c || typeof c !== "object") continue;
    const m = metadataDe(c as Record<string, unknown>);
    if (String(m.voice_call_id) === voiceCallId && String(m.org) === organizationId) return c as Record<string, unknown>;
  }
  return null;
}

/** Página do GET /calls: `{ data, meta: { nextPage } }` ou array puro. */
export function paginaDeCdr(corpo: unknown): { itens: unknown[]; proxima: boolean } | null {
  if (Array.isArray(corpo)) return { itens: corpo, proxima: false };
  const j = corpo as { data?: unknown; meta?: { nextPage?: unknown } } | null;
  if (!j || typeof j !== "object" || !Array.isArray(j.data)) return null;
  return { itens: j.data, proxima: j.data.length > 0 && j.meta?.nextPage != null };
}

/**
 * CDRs da janela [deS, ateS] (epoch s real), paginados. Devolve null se a
 * API4COM não respondeu como esperado (quem chama tenta de novo depois).
 */
export async function buscarCdrsNaApi4com(p: {
  base: string;
  token: string;
  deS: number;
  ateS: number;
  fetchImpl?: typeof fetch;
  maxPaginas?: number;
}): Promise<Record<string, unknown>[] | null> {
  const f = p.fetchImpl ?? fetch;
  const limite = 100;
  const out: Record<string, unknown>[] = [];
  for (let i = 0; i < (p.maxPaginas ?? 5); i++) {
    const filtro = encodeURIComponent(
      JSON.stringify({
        where: { started_at: { between: [rotulo4com(p.deS), rotulo4com(p.ateS)] } },
        // ASC: a ligação procurada começa perto do início da janela (conta compartilhada)
        order: "started_at ASC",
        limit: limite,
        skip: i * limite,
      }),
    );
    let corpo: unknown;
    try {
      const r = await f(`${p.base.replace(/\/+$/, "")}/calls?filter=${filtro}`, {
        headers: { Authorization: p.token },
        signal: AbortSignal.timeout(PRAZO_LEITURA_MS),
      });
      if (!r.ok) return null;
      corpo = await r.json();
    } catch {
      return null;
    }
    const pg = paginaDeCdr(corpo);
    if (!pg) return null;
    out.push(...(pg.itens.filter((x) => x && typeof x === "object") as Record<string, unknown>[]));
    if (!pg.proxima) break;
  }
  return out;
}

// ─── texto da linha do tempo ────────────────────────────────────────────────

function fmtDuracao(s: number): string {
  return s >= 60 ? `${Math.floor(s / 60)} min ${s % 60} s` : `${s} s`;
}

/**
 * O texto (`reason`) da atividade da ligação no negócio. Sem telefone inteiro
 * (a linha do tempo entra no export LGPD); a gravação é link da API4COM.
 */
export function textoDaLigacao(p: {
  provedor: "api4com" | "3c";
  final: Pick<FinalDaLigacao, "atendida" | "rotulo" | "duracaoS" | "gravacao">;
  ramal?: string | null;
  agente?: string | null;
  tabulacao?: string | null;
}): string {
  const via = p.provedor === "3c" ? "3C" : "API4COM";
  const quem = p.agente ? ` · ${p.agente}` : p.ramal ? ` · ramal ${p.ramal}` : "";
  const partes = [
    `📞 Ligação ${via}${quem} — ${p.final.rotulo}${p.final.atendida ? ` · ${fmtDuracao(p.final.duracaoS)}` : ""}`,
  ];
  if (p.tabulacao) partes.push(`Tabulação: ${p.tabulacao}`);
  if (p.final.gravacao) partes.push(`Gravação: ${p.final.gravacao}`);
  return partes.join("\n");
}
