/**
 * O consumidor de `tres_c.transcricao_pedida` no dreno do `event_log` (fork).
 * A regra mora em `tres-c-transcricao.ts`; aqui só se montam as dependências
 * reais — banco, cifra, credencial OpenAI da organização e os modelos.
 *
 * `naOrgParada: "pula"`: custa dinheiro (IA) e sai para fora (3C, OpenAI).
 */
import { generateText } from "ai";
import type pg from "pg";

import { createPool } from "@/lib/agent-engine/db/pool";
import { llmEdgeConfigFromEnv, resolveOrgLlmConfig } from "@/lib/agent-engine/edge/llm/credentials";
import { createDefaultRegistry } from "@/lib/agent-engine/edge/llm/providers";
import { audit } from "@/lib/audit";
import type { EventHandler } from "@/lib/event-log/dispatcher";
import { apiTranscriptionProvider } from "@/lib/messaging/media/transcription";
import { createAdminClient } from "@/lib/supabase/admin";
import { env } from "@/lib/env";
import { decryptWebhookSecret } from "@/lib/webhooks/secrets";
import { criarNotaDaLigacao } from "@/lib/webhooks/tres-c-nota-da-ligacao";
import {
  CHAVE_DO_CONSUMIDOR,
  EVENTO_TRANSCRICAO_DO_TRES_C,
  INSTRUCAO_DO_RESUMO,
  MODELO_DE_TRANSCRICAO,
  MODELO_DO_RESUMO,
  TETO_DO_AUDIO_BYTES,
  processarPedidoDeTranscricao,
  promptDoResumo,
  type DepsDaTranscricao,
} from "@/lib/webhooks/tres-c-transcricao";

let _pool: pg.Pool | null = null;
function pool(): pg.Pool {
  if (!_pool) _pool = createPool(process.env.SUPABASE_DB_URL ?? "");
  return _pool;
}

/** Só a credencial OpenAI CADASTRADA pela organização: a chave da instalação não paga esta conta. */
export async function chaveOpenAIDaOrganizacao(organizationId: string): Promise<string | null> {
  try {
    const cfg = llmEdgeConfigFromEnv(env);
    const c = await resolveOrgLlmConfig(pool(), cfg, organizationId, { provider: "openai" });
    return c.origemDaChave === "credencial_da_organizacao" ? c.apiKey : null;
  } catch {
    return null;
  }
}

export function depsReais(): DepsDaTranscricao {
  const admin = createAdminClient();
  return {
    admin,
    agora: () => new Date(),
    fetch,
    decifrar: (cifrado) => decryptWebhookSecret(admin, cifrado),
    chaveOpenAI: chaveOpenAIDaOrganizacao,
    transcrever: async ({ apiKey, audio, mime }) => {
      const provedor = apiTranscriptionProvider({
        apiKey,
        model: MODELO_DE_TRANSCRICAO,
        languages: ["pt"],
        maxAudioBytes: TETO_DO_AUDIO_BYTES,
      });
      const r = await provedor.transcribeMedindo!(audio, mime);
      return { texto: r.texto, custoCents: r.custoCents ?? null };
    },
    resumir: async ({ apiKey, transcricao, tabulacao }) => {
      const modelo = createDefaultRegistry().openai!(apiKey, MODELO_DO_RESUMO);
      const r = await generateText({
        model: modelo,
        system: INSTRUCAO_DO_RESUMO,
        prompt: promptDoResumo(transcricao, tabulacao),
        // Modelo de raciocínio: o teto conta o raciocínio também.
        maxOutputTokens: 4000,
      });
      return { texto: r.text ?? "", custoCents: null };
    },
    audit: (e) => audit(e),
    anotarNaConversa: (e) => criarNotaDaLigacao(admin, e),
  };
}

export const tresCTranscricaoHandler: EventHandler = {
  key: CHAVE_DO_CONSUMIDOR,
  events: [EVENTO_TRANSCRICAO_DO_TRES_C],
  naOrgParada: "pula",
  handle: (row) => processarPedidoDeTranscricao(row, depsReais()),
};
