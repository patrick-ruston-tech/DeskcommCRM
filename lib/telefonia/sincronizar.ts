/**
 * O RESULTADO DA LIGAÇÃO DA API4COM sem depender do webhook (fork, 8004).
 *
 * O webhook da API4COM é um só por CONTA, e a conta da Ruston já manda o dela
 * para o n8n do Sales Hub: apontá-lo para cá quebraria o Sales Hub. Por isso o
 * resultado também é buscado no CDR (`GET /calls`), pelo `metadata.voice_call_id`
 * que mandamos ao discar — o mesmo elo que o widget do Kommo usava.
 *
 * Quem chama: a consulta de status do botão (enquanto a tela está aberta) e a
 * varredura `recover-stuck-calls` (a cada 5 min, para quem fechou a tela).
 */
import type { SupabaseClient } from "@supabase/supabase-js";

import { logger } from "@/lib/logger";

import { acharCdrDaLigacao, buscarCdrsNaApi4com, cdrEncerrado, resultadoDoCdr, type FinalDaLigacao } from "./api4com";
import { carregarConta, type ContaApi4com } from "./conta";
import { COLUNAS_DA_LIGACAO, encerrarLigacaoApi4com, type LinhaDaLigacao } from "./registrar-ligacao";

/**
 * O filtro é pelo `started_at` do CDR, que nasce segundos depois do pedido: a
 * janela é curta (relógio e fila) para não varrer a conta compartilhada inteira.
 */
const ANTES_S = 120;
const DEPOIS_S = 600;
/** Sem CDR depois disso, a ligação é encerrada como "não completou". */
export const DESISTIR_SEM_CDR_S = 45 * 60;
/** Teto absoluto: API4COM fora do ar ou CDR que nunca fecha não prendem a linha para sempre. */
export const DESISTIR_DE_VEZ_S = 6 * 3600;

const SEM_RESULTADO: FinalDaLigacao = {
  atendida: false,
  rotulo: "sem resultado (a API4COM não fechou a ligação em 6 h)",
  fim: "failed",
  duracaoS: 0,
  gravacao: null,
  causa: "SEM_RESULTADO",
  inicioS: null,
  fimS: null,
};

const SEM_REGISTRO: FinalDaLigacao = {
  atendida: false,
  rotulo: "não completou (sem registro na API4COM)",
  fim: "failed",
  duracaoS: 0,
  gravacao: null,
  causa: "SEM_CDR",
  inicioS: null,
  fimS: null,
};

export type Sincronia = "encerrada" | "em_andamento" | "sem_conta" | "indisponivel";

export async function sincronizarLigacao(
  admin: SupabaseClient,
  linha: LinhaDaLigacao,
  conta?: ContaApi4com | null,
  agora: Date = new Date(),
): Promise<Sincronia> {
  if (linha.status === "ended") return "encerrada";
  const c = conta ?? (await carregarConta(admin, linha.organization_id));
  const criadaS = Math.floor(Date.parse(linha.created_at) / 1000);
  const agoraS = Math.floor(agora.getTime() / 1000);
  if (!c) {
    // Conta removida ou desligada depois do pedido: sem como ler o CDR.
    if (agoraS - criadaS > DESISTIR_SEM_CDR_S) {
      await encerrarLigacaoApi4com(admin, linha, { ...SEM_REGISTRO, fimS: agoraS }, agora);
      return "encerrada";
    }
    return "sem_conta";
  }
  const cdrs = await buscarCdrsNaApi4com({
    base: c.base,
    token: c.token,
    deS: criadaS - ANTES_S,
    ateS: Math.min(agoraS + 60, criadaS + DEPOIS_S),
  });
  const cdr = cdrs ? acharCdrDaLigacao(cdrs, linha.id, linha.organization_id) : null;
  if (cdr && cdrEncerrado(cdr)) {
    await encerrarLigacaoApi4com(admin, linha, resultadoDoCdr(cdr), agora);
    return "encerrada";
  }
  if (agoraS - criadaS > DESISTIR_DE_VEZ_S) {
    await encerrarLigacaoApi4com(admin, linha, { ...SEM_RESULTADO, fimS: agoraS }, agora);
    return "encerrada";
  }
  if (cdrs === null) return "indisponivel";
  if (!cdr && agoraS - criadaS > DESISTIR_SEM_CDR_S) {
    await encerrarLigacaoApi4com(admin, linha, { ...SEM_REGISTRO, fimS: agoraS }, agora);
    return "encerrada";
  }
  return "em_andamento";
}

/** A varredura: ligações da API4COM ainda abertas há mais de 2 min, por organização. */
export async function sincronizarPendentesApi4com(
  admin: SupabaseClient,
  agora: Date = new Date(),
  limite = 50,
): Promise<{ vistas: number; encerradas: number }> {
  const corte = new Date(agora.getTime() - 2 * 60 * 1000).toISOString();
  const { data, error } = await admin
    .from("voice_calls")
    .select(COLUNAS_DA_LIGACAO)
    .eq("provider", "api4com")
    .neq("status", "ended")
    .lt("created_at", corte)
    .order("created_at", { ascending: true })
    .limit(limite);
  if (error) throw new Error(`pendentes da API4COM: ${error.message}`);
  const linhas = (data ?? []) as LinhaDaLigacao[];
  const contas = new Map<string, ContaApi4com | null>();
  let encerradas = 0;
  for (const l of linhas) {
    if (!contas.has(l.organization_id)) contas.set(l.organization_id, await carregarConta(admin, l.organization_id));
    try {
      if ((await sincronizarLigacao(admin, l, contas.get(l.organization_id), agora)) === "encerrada") encerradas++;
    } catch (err) {
      logger.error("[telefonia] sincronizar ligação falhou", {
        organization_id: l.organization_id,
        voice_call_id: l.id,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
  return { vistas: linhas.length, encerradas };
}
