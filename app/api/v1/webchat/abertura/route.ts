/**
 * POST /api/v1/webchat/abertura — o visitante clica no botão de um agente e ELE abre a conversa.
 *
 * Pública, com o token de visitante no `Authorization: Bearer`, como `mensagens`. O corpo traz só
 * o índice do botão e a versão do aviso aceito (LGPD: o contato só nasce com o aceite). O texto e
 * o agente saem da configuração da conexão, nunca do corpo. Ver `lib/channels/webchat/abertura`.
 */
import { z } from "zod";

import { fail, ok } from "@/lib/api/wrappers";
import { checkRateLimit } from "@/lib/ai/dispatcher/rate-limit";
import { abrirConversaPeloBotao } from "@/lib/channels/webchat/abertura";
import { conexaoPeloId, tokenDoBearer } from "@/lib/channels/webchat/conexao-pela-chave";
import { descreverErro, lerCorpoJson } from "@/lib/channels/webchat/entrada-publica";
import { lerTokenDeVisitante } from "@/lib/channels/webchat/token";
import { logger } from "@/lib/logger";
import { createAdminClient } from "@/lib/supabase/admin";

const corpoSchema = z
  .object({
    indice: z.number().int().min(0).max(4),
    aceite: z.object({ versao: z.string().trim().min(1).max(40) }),
  })
  .strict();

/** Por visitante: 5 aberturas por minuto (um clique por carga é o uso normal). */
const LIMITE_POR_VISITANTE = 5;
const JANELA_SEGUNDOS = 60;

export async function POST(req: Request) {
  try {
    const token = tokenDoBearer(req.headers);
    if (!token) return fail("unauthenticated", "Missing token.", 401);

    const visitante = lerTokenDeVisitante(token, new Date());
    if (!visitante.ok) {
      if (visitante.motivo === "segredo_ausente") {
        logger.error("webchat: INTERNAL_SECRET ausente; token de visitante não pode ser conferido", {
          rota: "abertura",
        });
        return fail("internal_error", "Internal error.", 500);
      }
      return fail("unauthenticated", "Invalid token.", 401);
    }

    const teto = await checkRateLimit(
      `webchat:abertura:visitante:${visitante.visitanteId}`,
      LIMITE_POR_VISITANTE,
      JANELA_SEGUNDOS,
    );
    if (!teto.allowed) {
      return fail("rate_limited", "Too many requests.", 429, {
        headers: { "Retry-After": String(JANELA_SEGUNDOS) },
      });
    }

    const leitura = await lerCorpoJson(req);
    if (!leitura.ok) {
      return leitura.motivo === "grande"
        ? fail("payload_too_large", "Payload too large.", 413)
        : fail("validation_failed", "Dados inválidos.", 422);
    }
    const lido = corpoSchema.safeParse(leitura.valor);
    if (!lido.success) return fail("validation_failed", "Dados inválidos.", 422);

    const admin = createAdminClient();
    const conexao = await conexaoPeloId(admin, visitante.channelSessionId);
    if (!conexao) return fail("not_found", "Not found.", 404);

    const resultado = await abrirConversaPeloBotao(admin, {
      organizationId: conexao.organizationId,
      channelSessionId: conexao.id,
      visitanteId: visitante.visitanteId,
      indice: lido.data.indice,
      config: conexao.config,
    });
    if (resultado.status === "recusada") return fail("validation_failed", "Dados inválidos.", 422);

    return ok(
      {
        status: resultado.status,
        ...(resultado.status === "aberta" && resultado.mensagem ? { mensagem: resultado.mensagem } : {}),
      },
      { status: 201 },
    );
  } catch (erro) {
    logger.error("webchat: erro na rota pública de abertura", { rota: "abertura", ...descreverErro(erro) });
    return fail("internal_error", "Internal error.", 500);
  }
}
