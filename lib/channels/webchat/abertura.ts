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
  | { status: "aberta" | "ja_aberta"; conversationId: string }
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

  await sendMessageHandler(
    admin,
    {
      organization_id: p.organizationId,
      // Texto fixo da configuração, disparado pelo clique: autoria de regra, não do modelo.
      actor: { type: "webhook_source", id: `webchat-abertura:${p.channelSessionId}`, agent_id: abertura.agent_id },
      requestId: `webchat-abertura:${conversationId}`,
    },
    { conversation_id: conversationId, type: "text", body: abertura.texto } as Parameters<
      typeof sendMessageHandler
    >[2],
  );

  return { status: "aberta", conversationId };
}
