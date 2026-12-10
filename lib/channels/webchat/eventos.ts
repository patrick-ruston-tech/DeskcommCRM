/**
 * As respostas da conversa, entregues ao visitante por stream (spec 36, F1).
 *
 * A conversa sai do TOKEN de visitante: a organização e a conexão vêm da linha da conexão, e
 * a conversa é a de `channel = 'webchat'`, da conexão, com `provider_conversation_id` igual ao
 * visitante. Nada disso vem de parâmetro do pedido.
 *
 * A entrega é pelo ESTADO da mensagem, sem cursor: a cada leitura saem as mensagens de saída de
 * texto, imagem e documento com `status = 'sent'` (ainda não entregues), em ordem de `created_at` e `id`. Depois de
 * escrever cada uma no stream, ela vira `delivered`, e só onde ainda está `sent`. Assim uma
 * mensagem que chega `sent` atrasada, depois de outra mais nova, sai na leitura seguinte, e
 * nada que está `sending` ou `queued` é tocado (é do worker de envio).
 *
 * Nota interna não entra aqui: ela mora em `conversation_notes`, fora de `messages`. Mensagem
 * `system` tem `type` próprio e fica de fora pelo mesmo filtro.
 *
 * ─── Anexo: imagem e documento ────────────────────────────────────────────
 *
 * Saída de `image` ou `document` (o material da empresa que a IA manda, ou o arquivo que o
 * atendente anexa) sai com `anexo: { tipo, nome, mime, url }`. A `url` é uma URL ASSINADA do
 * Storage, de vida curta, gerada na hora de emitir: o servidor não baixa o arquivo, só assina.
 * O custo por stream continua o de antes (uma assinatura por anexo entregue, não por leitura).
 * O caminho só é assinado se estiver sob `<organização>/<conversa>/` desta própria conversa:
 * o cliente é de service role e ignoraria a RLS do Storage. Sem caminho (apagado pela retenção)
 * ou com caminho fora da conversa, a mensagem sai com `anexo_indisponivel: true` e sem URL; o
 * stream não quebra por causa dela.
 *
 * O cliente é de service role: toda consulta filtra `organization_id` e `conversation_id` à mão.
 */
import type { SupabaseClient } from "@supabase/supabase-js";

import { logger } from "@/lib/logger";
import { urlAssinadaParaDownload } from "@/lib/messaging/media/download-com-nome";
import { VALIDADE_DO_LINK_DE_MIDIA_S } from "@/lib/messaging/media/link-temporario";
import { nomeOriginalDaMensagem } from "@/lib/messaging/media/nome-de-arquivo";
import { isMediaPathOwnedBy } from "@/lib/messaging/media/upload-validation";

const DURACAO_DO_STREAM_MS = 60_000;
const INTERVALO_DE_LEITURA_MS = 2_000;
const LIMITE_POR_LEITURA = 50;
/** O bucket das mídias de mensagem (o mesmo da rota `/api/v1/messages/[id]/media`). */
const BUCKET_DE_MIDIA = "whatsapp-media";
/** Os tipos de saída que a janela sabe mostrar. Vídeo, áudio e contato o adapter já recusa. */
const TIPOS_ENTREGUES = ["text", "image", "document"];

export interface ConversaDoVisitanteParams {
  organizationId: string;
  channelSessionId: string;
  visitanteId: string;
}

/**
 * A conversa deste visitante nesta conexão, ou `null` enquanto ela ainda não existe. Se houver
 * mais de uma (o visitante voltou depois de o contato ser anonimizado, e a ingestão abriu conversa
 * nova), vale a MAIS RECENTE: é a que a ingestão usa para o contato vivo. A leitura é ordenada e
 * cortada em 1, sem `maybeSingle` que quebraria com duas.
 */
export async function conversaDoVisitante(
  admin: SupabaseClient,
  p: ConversaDoVisitanteParams,
): Promise<string | null> {
  const { data, error } = await admin
    .from("conversations")
    .select("id")
    .eq("organization_id", p.organizationId)
    .eq("channel", "webchat")
    .eq("channel_session_id", p.channelSessionId)
    .eq("provider_conversation_id", p.visitanteId)
    .order("created_at", { ascending: false })
    .limit(1);
  if (error) throw new Error("webchat_conversa_lookup_failed");
  const linhas = (data ?? []) as Array<{ id: string }>;
  return linhas[0]?.id ?? null;
}

/** A mídia de uma saída, como está na linha. Ainda sem URL: a assinatura é na hora de emitir. */
export interface MidiaDaSaida {
  tipo: "imagem" | "documento";
  caminho: string | null;
  mime: string | null;
  nome: string | null;
}

export interface SaidaParaEntregar {
  id: string;
  texto: string;
  em: string;
  /** Só em saída de `image` ou `document`. */
  midia?: MidiaDaSaida;
}

/** O anexo como sai no evento: a URL já assinada. */
export interface AnexoDoEvento {
  tipo: "imagem" | "documento";
  nome: string | null;
  mime: string | null;
  url: string;
}

/** O `data` de um `event: mensagem`. Texto puro continua só com `id`, `texto` e `em`. */
export interface EventoDeSaida {
  id: string;
  texto: string;
  em: string;
  anexo?: AnexoDoEvento;
  anexo_indisponivel?: true;
}

export interface LerSaidasNovasParams {
  organizationId: string;
  conversationId: string;
  limite: number;
}

/**
 * As saídas de texto, imagem e documento ainda não entregues (`status = 'sent'`), em ordem de
 * `created_at` e `id`. Sending e queued ficam de fora: ainda estão com o worker de envio.
 * Delivered também: já saíram.
 */
export async function lerSaidasNovas(
  admin: SupabaseClient,
  p: LerSaidasNovasParams,
): Promise<SaidaParaEntregar[]> {
  const { data, error } = await admin
    .from("messages")
    .select("id, type, body, created_at, media_storage_path, media_mime, metadata")
    .eq("organization_id", p.organizationId)
    .eq("conversation_id", p.conversationId)
    .eq("direction", "outbound")
    .in("type", TIPOS_ENTREGUES)
    .eq("status", "sent")
    .order("created_at", { ascending: true })
    .order("id", { ascending: true })
    .limit(p.limite);
  if (error) throw new Error("webchat_leitura_de_saidas_falhou");

  const linhas = (data ?? []) as Array<{
    id: string;
    type: string;
    body: string | null;
    created_at: string;
    media_storage_path?: string | null;
    media_mime?: string | null;
    metadata?: unknown;
  }>;
  return linhas.map((l) => {
    const saida: SaidaParaEntregar = { id: l.id, texto: l.body ?? "", em: l.created_at };
    if (l.type === "image" || l.type === "document") {
      const caminho = l.media_storage_path ?? null;
      saida.midia = {
        tipo: l.type === "image" ? "imagem" : "documento",
        caminho,
        mime: l.media_mime ?? null,
        // O nome que o atendente ou o material deu (#4457); sem ele, o fim do caminho.
        nome: nomeOriginalDaMensagem(l.metadata) ?? (caminho ? caminho.split("/").pop() || null : null),
      };
    }
    return saida;
  });
}

export interface MontarEventoParams {
  organizationId: string;
  conversationId: string;
}

/**
 * O `data` do evento de uma saída. Texto: igual a antes. Imagem e documento: assina o caminho
 * por `VALIDADE_DO_LINK_DE_MIDIA_S` e põe a URL no `anexo`. Documento com nome sai com
 * `download=<nome>`, para o arquivo salvo levar o nome certo, e não o basename aleatório do bucket.
 *
 * Nunca lança: caminho ausente, fora desta conversa ou falha de assinatura viram
 * `anexo_indisponivel`, e a legenda ainda sai.
 */
export async function montarEvento(
  admin: SupabaseClient,
  p: MontarEventoParams,
  saida: SaidaParaEntregar,
): Promise<EventoDeSaida> {
  const evento: EventoDeSaida = { id: saida.id, texto: saida.texto, em: saida.em };
  const midia = saida.midia;
  if (!midia) return evento;

  const caminho = midia.caminho;
  if (caminho === null || caminho === "") {
    evento.anexo_indisponivel = true;
    return evento;
  }
  // Posse antes de assinar: o cliente é de service role e assinaria o objeto de qualquer org.
  if (!isMediaPathOwnedBy(caminho, p.organizationId, p.conversationId)) {
    logger.warn("webchat: anexo com caminho fora da conversa não foi assinado", { rota: "eventos" });
    evento.anexo_indisponivel = true;
    return evento;
  }

  const nome = midia.nome;
  try {
    const { data, error } = await admin.storage
      .from(BUCKET_DE_MIDIA)
      .createSignedUrl(
        caminho,
        VALIDADE_DO_LINK_DE_MIDIA_S,
        midia.tipo === "documento" && nome !== null ? { download: nome } : undefined,
      );
    if (error || !data?.signedUrl) throw new Error("sem_url");
    evento.anexo = {
      tipo: midia.tipo,
      nome,
      mime: midia.mime,
      url:
        midia.tipo === "documento" && nome !== null
          ? urlAssinadaParaDownload(data.signedUrl, nome)
          : data.signedUrl,
    };
  } catch {
    logger.error("webchat: não consegui assinar o anexo da resposta", { rota: "eventos" });
    evento.anexo_indisponivel = true;
  }
  return evento;
}

export interface MarcarEntregueParams {
  organizationId: string;
  conversationId: string;
  id: string;
  agora: Date;
}

/**
 * Marca UMA mensagem como `delivered`, e só se ela ainda está `sent`. Se o worker ou outro
 * processo já a mexeu, o UPDATE não casa e nada muda.
 */
export async function marcarEntregue(admin: SupabaseClient, p: MarcarEntregueParams): Promise<void> {
  const { error } = await admin
    .from("messages")
    .update({ status: "delivered", delivered_at: p.agora.toISOString() })
    .eq("organization_id", p.organizationId)
    .eq("conversation_id", p.conversationId)
    .eq("id", p.id)
    .eq("status", "sent");
  if (error) throw new Error("webchat_marcar_entregue_falhou");
}

export interface AbrirFluxoParams {
  admin: SupabaseClient;
  organizationId: string;
  channelSessionId: string;
  visitanteId: string;
  sinal?: AbortSignal;
  /** Relógio em milissegundos. Padrão: `Date.now`. Injetável para o teste. */
  relogio?: () => number;
  /** Espera entre leituras. Padrão: `setTimeout`. Injetável para o teste. */
  esperar?: (ms: number) => Promise<void>;
  duracaoMs?: number;
  intervaloMs?: number;
}

/**
 * O stream `text/event-stream` da janela do visitante. Abre com um comentário (força o envio dos
 * cabeçalhos), lê o banco a cada `intervaloMs`, emite cada saída `sent` como `event: mensagem` e
 * a marca `delivered` logo depois de escrevê-la. Fecha ao passar de `duracaoMs`; a janela reabre
 * e recebe o que ainda estiver `sent`. Antes de a conversa existir, fica aberto e vazio.
 *
 * Desconexão normal (cancelamento ou aborto) não registra erro. Erro de leitura registra sem
 * detalhe do banco.
 */
export function abrirFluxoDeEventos(p: AbrirFluxoParams): ReadableStream<Uint8Array> {
  const relogio = p.relogio ?? (() => Date.now());
  const duracaoMs = p.duracaoMs ?? DURACAO_DO_STREAM_MS;
  const intervaloMs = p.intervaloMs ?? INTERVALO_DE_LEITURA_MS;
  const esperar =
    p.esperar ?? ((ms: number) => new Promise<void>((resolver) => setTimeout(resolver, ms)));
  const codificador = new TextEncoder();
  let parado = false;
  p.sinal?.addEventListener("abort", () => {
    parado = true;
  });

  return new ReadableStream<Uint8Array>({
    async start(controller) {
      // Nada sai depois de encerrado. Um enfileirar que falha aqui é desconexão, não erro.
      const emitir = (texto: string): boolean => {
        if (parado) return false;
        try {
          controller.enqueue(codificador.encode(texto));
          return true;
        } catch {
          parado = true;
          return false;
        }
      };
      const inicio = relogio();
      let conversaId: string | null = null;

      // Comentário SSE: o cabeçalho sai já, sem esperar a primeira mensagem.
      emitir(": conectado\n\n");
      try {
        while (!parado && relogio() - inicio < duracaoMs) {
          if (conversaId === null) {
            conversaId = await conversaDoVisitante(p.admin, {
              organizationId: p.organizationId,
              channelSessionId: p.channelSessionId,
              visitanteId: p.visitanteId,
            });
          }
          if (conversaId !== null) {
            const novas = await lerSaidasNovas(p.admin, {
              organizationId: p.organizationId,
              conversationId: conversaId,
              limite: LIMITE_POR_LEITURA,
            });
            for (const m of novas) {
              const evento = await montarEvento(
                p.admin,
                { organizationId: p.organizationId, conversationId: conversaId },
                m,
              );
              if (parado) break;
              if (!emitir(`event: mensagem\ndata: ${JSON.stringify(evento)}\n\n`)) {
                break;
              }
              await marcarEntregue(p.admin, {
                organizationId: p.organizationId,
                conversationId: conversaId,
                id: m.id,
                agora: new Date(relogio()),
              }).catch(() => {
                logger.error("webchat: não consegui marcar a resposta como entregue", { rota: "eventos" });
              });
            }
          }
          if (parado) break;
          await esperar(intervaloMs);
        }
      } catch {
        if (!parado) logger.error("webchat: falha ao ler as respostas do visitante", { rota: "eventos" });
      }
      try {
        controller.close();
      } catch {
        // Já fechado pelo cancelamento do leitor.
      }
    },
    cancel() {
      parado = true;
    },
  });
}
