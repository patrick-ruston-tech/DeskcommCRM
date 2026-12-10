/**
 * Abertura pelo botão do chat no site (chat de teste da Macro, 10/12).
 *
 * A janela mostra um botão por agente (`config.aberturas`). O clique NÃO grava mensagem do
 * visitante: cria o contato e a conversa (os mesmos caminhos da ingestão), prende a conversa no
 * agente escolhido pela passagem determinística (`transferirAgenteDaConversa`, que valida o
 * agente contra o roteador ativo da conexão) e grava a abertura como SAÍDA, pela porta de envio
 * de todo o sistema (`sendMessageHandler`). O texto é fixo, escrito por quem configurou: nenhum
 * modelo é chamado aqui. Quando o visitante responder, o turno normal do agente segue a conversa.
 *
 * Idempotente por conversa: conversa que já tem qualquer mensagem não abre de novo.
 */
import type { SupabaseClient } from "@supabase/supabase-js";

import { sendMessageHandler } from "@/app/api/v1/messages/_handler";
import {
  TransferenciaDeAgenteRecusada,
  transferirAgenteDaConversa,
} from "@/lib/agent-engine/agent/transferir-agente";
import { getRequestPool } from "@/lib/agent-engine/db/request-pool";
import { logger } from "@/lib/logger";

import type { ConfiguracaoDoChat } from "./config";
import { garantirConversaDoVisitante } from "./ingest";

export type AberturaDoChat = NonNullable<ConfiguracaoDoChat["aberturas"]>[number];

/** A configuração que pode sair para a página: das aberturas, só os rótulos dos botões. */
export function configuracaoPublica(
  config: ConfiguracaoDoChat,
): Omit<ConfiguracaoDoChat, "aberturas"> & { aberturas?: string[] } {
  const { aberturas, ...resto } = config;
  return aberturas ? { ...resto, aberturas: aberturas.map((a) => a.botao) } : resto;
}

/** A abertura do botão `indice`, ou `null` quando a conexão não tem esse botão. */
export function escolherAbertura(config: ConfiguracaoDoChat, indice: number): AberturaDoChat | null {
  const lista = config.aberturas ?? [];
  if (!Number.isInteger(indice) || indice < 0 || indice >= lista.length) return null;
  return lista[indice] ?? null;
}

export type ResultadoDaAbertura =
  | {
      status: "aberta" | "ja_aberta";
      conversationId: string;
      /**
       * A abertura recém-gravada, no MESMO formato do evento do fluxo (`{ id, texto, em }`).
       * A janela a mostra na hora: o sinal ao vivo disparado de dentro desta rota pública se
       * perdia e a abertura só chegava na varredura de 30 s, depois de o visitante digitar.
       * O fluxo depois traz a mesma linha, e a janela a ignora pelo `id`.
       */
      mensagem?: { id: string; texto: string; em: string };
    }
  | { status: "recusada"; motivo: "sem_abertura" | "agente_indisponivel" };

export async function abrirConversaPeloBotao(
  admin: SupabaseClient,
  p: {
    organizationId: string;
    channelSessionId: string;
    visitanteId: string;
    indice: number;
    config: ConfiguracaoDoChat;
  },
): Promise<ResultadoDaAbertura> {
  const abertura = escolherAbertura(p.config, p.indice);
  if (!abertura) return { status: "recusada", motivo: "sem_abertura" };

  const { conversationId } = await garantirConversaDoVisitante(admin, p);

  const { data: existentes, error } = await admin
    .from("messages")
    .select("id")
    .eq("organization_id", p.organizationId)
    .eq("conversation_id", conversationId)
    .limit(1);
  if (error) throw new Error("webchat_abertura_lookup_failed");
  if ((existentes ?? []).length > 0) return { status: "ja_aberta", conversationId };

  try {
    await transferirAgenteDaConversa(getRequestPool(), {
      organizationId: p.organizationId,
      conversationId,
      agenteDestinoId: abertura.agent_id,
      // O vocabulário é fechado no banco: a configuração da conexão é a regra que escolheu.
      motivo: "regra_de_automacao",
    });
  } catch (erro) {
    if (!(erro instanceof TransferenciaDeAgenteRecusada)) throw erro;
    if (erro.codigo !== "ja_esta_no_agente") {
      logger.warn("webchat: abertura pelo botão recusada pela passagem de agente", {
        organization_id: p.organizationId,
        channel_session_id: p.channelSessionId,
        codigo: erro.codigo,
      });
      return { status: "recusada", motivo: "agente_indisponivel" };
    }
  }

  // O histórico que o agente lê só traz as ENVIADAS desde `service_started_at`
  // (get-lead-context), e o campo só nascia na primeira mensagem do visitante,
  // DEPOIS da abertura: o modelo nunca via a abertura e se apresentava de novo
  // (print do Gabriel, 10/12). O episódio passa a começar na criação da conversa;
  // a primeira recebida mantém o valor (`coalesce` em fn_service_begin).
  await getRequestPool().query(
    `update conversations set service_started_at = coalesce(service_started_at, created_at)
      where id = $1 and organization_id = $2`,
    [conversationId, p.organizationId],
  );

  const enviada = await sendMessageHandler(
    admin,
    {
      organization_id: p.organizationId,
      // Texto fixo da configuração, disparado pelo clique. A AUTORIA é do agente
      // (`textoEscritoPelaIA`): a linha sai `sent_via = 'ai'` com o nome dele, e o
      // modelo lê a abertura como fala SUA no histórico, não como "Automação".
      actor: {
        type: "webhook_source",
        id: `webchat-abertura:${p.channelSessionId}`,
        agent_id: abertura.agent_id,
        textoEscritoPelaIA: true,
      },
      requestId: `webchat-abertura:${conversationId}`,
    },
    { conversation_id: conversationId, type: "text", body: abertura.texto } as Parameters<
      typeof sendMessageHandler
    >[2],
  );

  return {
    status: "aberta",
    conversationId,
    mensagem: { id: enviada.id, texto: abertura.texto, em: enviada.sent_at },
  };
}
