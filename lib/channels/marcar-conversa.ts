import type { SupabaseClient } from "@supabase/supabase-js";

import { logger } from "@/lib/logger";

/**
 * O CARIMBO DA CONVERSA, E O QUE FAZER QUANDO ELE FALHA — um lugar só.
 *
 * `fn_mark_conversation_message` é quem move `last_message_at`,
 * `last_inbound_at`/`last_outbound_at`, a prévia, o contador de não lidas e
 * `contacts.last_activity_at`. Sem ela a mensagem existe e a conversa fica
 * parada: some da ordenação da Inbox, e a janela de 24h do canal oficial não
 * abre.
 *
 * ═══ Por que virou função compartilhada ═════════════════════════════════════
 *
 * Os três canais chamavam a MESMA RPC e tratavam a falha de três jeitos
 * diferentes, em ordem decrescente de utilidade:
 *
 *   • WAHA     — emitia `whatsapp.conversation_mark_failed` em `event_log`.
 *                Registro durável: sobrevive ao contêiner e é consultável.
 *   • Zernio   — `logger.warn`. Some no próximo restart.
 *   • Meta     — **ignorava o retorno inteiro.** E o comentário acima da
 *                chamada afirmava o contrário: "o erro sobe como `failed`
 *                parcial no log do chamador em vez de sumir". Sumia.
 *
 * O canal oficial era o pior dos três justamente onde a falha dói mais: é ele
 * que tem janela de 24h, e conversa sem carimbo é janela que ninguém vê fechar.
 *
 * Três cópias de uma chamada não divergem por descuido, divergem por
 * construção — cada uma foi escrita numa semana diferente. O guard único é
 * menor que três guards e não tem como ficar desalinhado.
 *
 * ═══ Por que a falha NÃO derruba a ingestão ═════════════════════════════════
 *
 * A mensagem já está gravada quando isto roda. Lançar aqui devolveria erro ao
 * provedor, que reentregaria o webhook inteiro — e a reentrega não conserta o
 * carimbo, só duplica o trabalho. Perder o carimbo é ruim; perder a mensagem, e
 * fazer o provedor martelar, é pior.
 *
 * ═══ Por que o evento não tem consumidor, e isso é deliberado ═══════════════
 *
 * `whatsapp.conversation_mark_failed` não tem handler registrado, então o dreno
 * (que filtra por `event_type` com handler) nunca o seleciona: ele fica em
 * `event_log` como REGISTRO, não como trabalho pendente. É o que se quer — há
 * um rastro consultável de toda conversa que ficou para trás, sem nada tentando
 * "consertar" automaticamente um carimbo cuja hora já passou.
 */
export async function marcarConversaComMensagem(
  admin: SupabaseClient,
  args: {
    organizationId: string;
    conversationId: string;
    direction: "inbound" | "outbound";
    preview: string;
    at: string;
    /** Nome do canal, só para o log da segunda linha de defesa. */
    canal: string;
    /**
     * LIDA SÓ COM RESPOSTA HUMANA (18/12). `false` numa SAÍDA que não foi de
     * gente (eco de fala da IA/automação, transmissão): o carimbo segue movendo
     * `last_outbound_at`, a prévia e a espera da Fila, mas o contador de não
     * lidas não é zerado — no mesmo UPDATE do banco (migration 8012). Padrão
     * `true` — o comportamento de sempre.
     */
    contaComoLeitura?: boolean;
  },
): Promise<void> {
  const preservarNaoLidas = args.direction === "outbound" && args.contaComoLeitura === false;
  const params = {
    p_conv: args.conversationId,
    p_direction: args.direction,
    p_preview: args.preview,
    p_at: args.at,
  };
  let error: { message: string; code?: string } | null;
  if (preservarNaoLidas) {
    // ATÔMICO (migration 8012): o mesmo carimbo, no mesmo UPDATE e sob a mesma
    // trava (contato → conversa, 0681), só que a saída não zera o contador.
    ({ error } = await admin.rpc("fn_mark_conversation_message_leitura" as never, {
      ...params,
      p_conta_como_leitura: false,
    } as never));
    if (error && funcaoAusente(error)) {
      // A 8012 ainda não chegou neste banco (o app pode subir antes da
      // migration). Cai no caminho anterior a ela, que é o que este app fazia.
      error = await carimboComDevolucao(admin, args, params);
    }
  } else {
    ({ error } = await admin.rpc("fn_mark_conversation_message" as never, params as never));
  }
  if (!error) return;

  const { error: erroAviso } = await admin.rpc("emit_event" as never, {
    p_event_type: "whatsapp.conversation_mark_failed",
    p_entity_kind: "conversation",
    p_entity_id: args.conversationId,
    // A prévia NÃO entra no payload: ela é o texto da mensagem do cliente, e
    // isto é registro operacional, não cópia de conteúdo. O que se precisa
    // saber para agir é qual conversa, que sentido, e o erro.
    p_payload: { direction: args.direction, canal: args.canal, erro: error.message },
    p_metadata: { severity: "warn" },
    p_organization_id: args.organizationId,
  } as never);

  if (erroAviso) {
    // Segunda linha de defesa: o próprio canal de aviso caiu. Aqui o log do
    // processo é o que sobra — é para ESTE caso que ele existe, não como rotina.
    logger.error("[canais] o carimbo falhou E o aviso também", {
      canal: args.canal,
      conversa: args.conversationId,
      erro: error.message,
      aviso: erroAviso.message,
    });
  }
}

/** A função do banco ainda não existe (PostgREST não a achou / Postgres não a conhece). */
function funcaoAusente(error: { code?: string; message?: string }): boolean {
  return error.code === "PGRST202" || error.code === "42883";
}

/**
 * O caminho de ANTES da migration 8012, só como reserva para o banco que ainda
 * não a recebeu: carimba com a função de sempre e devolve o contador lido antes.
 *
 * ⚠️ Não é atômico (janela de milissegundos): uma entrada que chegue entre a
 * leitura e o carimbo some da conta, e uma leitura humana entre o carimbo e a
 * devolução é desfeita. Por isso é só a reserva — o caminho normal é a 8012.
 */
async function carimboComDevolucao(
  admin: SupabaseClient,
  args: { organizationId: string; conversationId: string; canal: string },
  params: Record<string, unknown>,
): Promise<{ message: string; code?: string } | null> {
  let naoLidasAntes = 0;
  try {
    const { data } = await admin
      .from("conversations")
      .select("unread_count_for_assignee")
      .eq("id", args.conversationId)
      .eq("organization_id", args.organizationId)
      .maybeSingle();
    naoLidasAntes = (data as { unread_count_for_assignee?: number } | null)?.unread_count_for_assignee ?? 0;
  } catch (err) {
    logger.warn("[canais] leitura das não lidas antes do carimbo falhou", {
      canal: args.canal,
      conversa: args.conversationId,
      erro: err instanceof Error ? err.message : String(err),
    });
  }
  const { error } = await admin.rpc("fn_mark_conversation_message" as never, params as never);
  if (error || naoLidasAntes === 0) return error;
  const { error: erroDevolucao } = await admin
    .from("conversations")
    .update({ unread_count_for_assignee: naoLidasAntes })
    .eq("id", args.conversationId)
    .eq("organization_id", args.organizationId)
    .eq("unread_count_for_assignee", 0);
  if (erroDevolucao) {
    logger.warn("[canais] devolver as não lidas depois do carimbo falhou", {
      canal: args.canal,
      conversa: args.conversationId,
      erro: erroDevolucao.message,
    });
  }
  return null;
}
