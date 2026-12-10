/**
 * A NOTA INTERNA DO RESUMO DA LIGAÇÃO (fork, 3C com `transcribe_calls`).
 *
 * Depois que o worker grava o resumo no card, este módulo põe o MESMO conteúdo,
 * em um parágrafo, como nota interna na conversa do lead:
 *
 *   "📞 Resumo da ligação 3C de DD/MM às HHhMM (Agente): <parágrafo>"
 *
 * ═══ O que nunca acontece aqui ═══
 * - Não cria conversa: lead sem conversa fica só com a atividade no card.
 * - Não envia nada: `conversation_notes` não tem caminho de saída para o canal.
 * - Não loga o conteúdo.
 *
 * ═══ Deduplicação ═══
 * O `id` da nota é um UUID derivado de (organização, chamada): a chave primária
 * é o índice único. Segunda tentativa (reenvio, dois workers) recebe 23505 e
 * vira "já existia".
 *
 * ═══ Memória ═══
 * Quando a nota NASCE, o parágrafo entra uma vez no `lead_checkpoints` do
 * contato (resumo acumulado), com a instrução de uso de `memoria-da-ligacao.ts`.
 */
import { createHash } from "node:crypto";

import type { SupabaseClient } from "@supabase/supabase-js";

import { AUTOR_DA_NOTA_DA_LIGACAO, linhaDaMemoriaDaLigacao } from "@/lib/escalacao/memoria-da-ligacao";
import { logger } from "@/lib/logger";

export { AUTOR_DA_NOTA_DA_LIGACAO };

/** UUID estável (forma v5, SHA-1) de (organização, chamada): o `id` da nota. */
export function idDaNotaDaLigacao(organizationId: string, chamadaId: string): string {
  const h = createHash("sha1").update(`tres_c_nota_da_ligacao:${organizationId}:${chamadaId}`).digest();
  h[6] = (h[6]! & 0x0f) | 0x50;
  h[8] = (h[8]! & 0x3f) | 0x80;
  const x = h.subarray(0, 16).toString("hex");
  return `${x.slice(0, 8)}-${x.slice(8, 12)}-${x.slice(12, 16)}-${x.slice(16, 20)}-${x.slice(20, 32)}`;
}

/**
 * O instante da ligação. O id da chamada do 3C começa por AAAAMMDDHHMMSS em UTC
 * (conferido: 20261209143337… = ligação das 11h33 de Brasília). Sem esse
 * prefixo, vale o instante de reserva (a criação do pedido).
 */
export function instanteDaChamada(chamadaId: string, reserva: Date): Date {
  const m = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})/.exec(chamadaId);
  if (!m) return reserva;
  const d = new Date(Date.UTC(+m[1]!, +m[2]! - 1, +m[3]!, +m[4]!, +m[5]!, +m[6]!));
  if (Number.isNaN(d.getTime()) || d.getUTCMonth() !== +m[2]! - 1) return reserva;
  return d;
}

/** Brasília sem horário de verão desde 2019: UTC-3 fixo. */
const FUSO_DE_BRASILIA_MS = -3 * 60 * 60 * 1000;

/**
 * "DD/MM" e "HHhMM" no horário de Brasília. Montado à mão, sem `Intl` com
 * idioma fixo: o texto vai na nota (dado), não é data formatada para quem lê.
 */
export function dataEHoraDeBrasilia(d: Date): { data: string; hora: string } {
  const b = new Date(d.getTime() + FUSO_DE_BRASILIA_MS);
  const dois = (n: number) => String(n).padStart(2, "0");
  return {
    data: `${dois(b.getUTCDate())}/${dois(b.getUTCMonth() + 1)}`,
    hora: `${dois(b.getUTCHours())}h${dois(b.getUTCMinutes())}`,
  };
}

const ROTULOS = /^(interesse|bant|obje[cç][õo]es|pr[óo]ximo passo)\s*:\s*/i;

function fecharFrase(s: string): string {
  const t = s.trim();
  if (t === "") return t;
  return /[.!?]$/.test(t) ? t : `${t}.`;
}

/**
 * O resumo do card (linhas rotuladas) virando UM parágrafo. Fiel ao texto: só
 * tira os rótulos, mantém "Próximo passo:" e omite "Objeções: nenhuma mencionada".
 */
export function paragrafoDoResumo(resumo: string): string {
  const partes: string[] = [];
  let proximo: string | null = null;
  for (const bruta of resumo.replace(/\r/g, "").split("\n")) {
    const linha = bruta.trim();
    if (!linha) continue;
    const m = ROTULOS.exec(linha);
    const rotulo = m?.[1]?.toLowerCase() ?? "";
    const conteudo = m ? linha.slice(m[0].length).trim() : linha;
    if (!conteudo) continue;
    if (rotulo.startsWith("pr")) {
      proximo = conteudo;
      continue;
    }
    if (rotulo.startsWith("obje") && /^nenhuma\b/i.test(conteudo)) continue;
    partes.push(fecharFrase(conteudo));
  }
  if (proximo) partes.push(`Próximo passo: ${fecharFrase(proximo)}`);
  return partes.join(" ").replace(/\s+/g, " ").trim();
}

export function textoDaNota(e: { resumo: string; quando: Date; agente: string | null }): string {
  const { data, hora } = dataEHoraDeBrasilia(e.quando);
  const quem = e.agente?.trim() || "SDR";
  return `📞 Resumo da ligação 3C de ${data} às ${hora} (${quem}): ${paragrafoDoResumo(e.resumo)}`;
}

export type DesfechoDaNota = "nota_criada" | "nota_ja_existia" | "sem_conversa" | "sem_contato" | "nota_nao_gravada";

export interface EntradaDaNota {
  organizationId: string;
  leadId: string;
  contactId: string | null;
  chamadaId: string;
  agente: string | null;
  resumo: string;
  /** Reserva para o instante da ligação (criação do pedido). */
  criadoEm: Date;
}

/** Cria a nota e, se ela nasceu agora, grava a memória no checkpoint. Nunca lança. */
export async function criarNotaDaLigacao(admin: SupabaseClient, e: EntradaDaNota): Promise<DesfechoDaNota> {
  try {
    let contato = e.contactId;
    if (!contato) {
      const { data } = await admin
        .from("crm_leads")
        .select("contact_id")
        .eq("organization_id", e.organizationId)
        .eq("id", e.leadId)
        .maybeSingle();
      contato = (data as { contact_id: string | null } | null)?.contact_id ?? null;
    }
    if (!contato) return "sem_contato";

    const { data: conversas } = await admin
      .from("conversations")
      .select("id")
      .eq("organization_id", e.organizationId)
      .eq("contact_id", contato)
      .eq("is_group", false)
      .order("last_message_at", { ascending: false, nullsFirst: false })
      .limit(1);
    const conversa = (conversas as Array<{ id: string }> | null)?.[0]?.id ?? null;
    if (!conversa) return "sem_conversa";

    const corpo = textoDaNota({
      resumo: e.resumo,
      quando: instanteDaChamada(e.chamadaId, e.criadoEm),
      agente: e.agente,
    });
    const { error } = await admin.from("conversation_notes").insert({
      id: idDaNotaDaLigacao(e.organizationId, e.chamadaId),
      organization_id: e.organizationId,
      conversation_id: conversa,
      body: corpo,
      created_by_user_id: null,
      created_by_name: AUTOR_DA_NOTA_DA_LIGACAO,
    });
    if (error) {
      if ((error as { code?: string }).code === "23505") return "nota_ja_existia";
      logger.error("[tres-c.nota] a nota da ligação não foi gravada", {
        organizationId: e.organizationId,
        chamadaId: e.chamadaId,
        error: error.message,
      });
      return "nota_nao_gravada";
    }

    await gravarMemoriaNoCheckpoint(admin, e.organizationId, contato, corpo);
    return "nota_criada";
  } catch (err) {
    logger.error("[tres-c.nota] falha inesperada na nota da ligação", {
      organizationId: e.organizationId,
      chamadaId: e.chamadaId,
      error: err instanceof Error ? err.message : String(err),
    });
    return "nota_nao_gravada";
  }
}

/** Acrescenta (nunca substitui) a memória ao resumo acumulado do contato. */
async function gravarMemoriaNoCheckpoint(
  admin: SupabaseClient,
  organizationId: string,
  contactId: string,
  corpo: string,
): Promise<void> {
  const { data } = await admin
    .from("lead_checkpoints")
    .select("commitments, objections, next_action, rolling_summary")
    .eq("organization_id", organizationId)
    .eq("contact_id", contactId)
    .order("seq", { ascending: false })
    .limit(1)
    .maybeSingle();
  const anterior = (data ?? null) as {
    commitments: unknown;
    objections: unknown;
    next_action: string | null;
    rolling_summary: string | null;
  } | null;
  const linha = linhaDaMemoriaDaLigacao(corpo);
  const acumulado = (anterior?.rolling_summary ?? "").trim();
  if (acumulado.includes(linha)) return;
  const { error } = await admin.from("lead_checkpoints").insert({
    organization_id: organizationId,
    contact_id: contactId,
    job_id: null,
    commitments: anterior?.commitments ?? [],
    objections: anterior?.objections ?? [],
    next_action: anterior?.next_action ?? null,
    rolling_summary: acumulado === "" ? linha : `${acumulado}\n\n${linha}`,
  });
  if (error) {
    logger.error("[tres-c.nota] a memória da ligação não entrou no checkpoint", {
      organizationId,
      error: error.message,
    });
  }
}
