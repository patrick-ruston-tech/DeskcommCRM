/**
 * O app da Meta DESTE CANAL, para o número que não usa o app da instalação.
 *
 * ─── Por que isto existe ────────────────────────────────────────────────────
 *
 * `lib/channels/meta/app.ts` guarda UM app por instalação, e esse é o desenho
 * certo para o Tech Provider: um app aprovado atende N contas de N empresas.
 * Só que a aprovação (acesso avançado) é da Meta e demora, e sem ela o app da
 * instalação não alcança a conta de WhatsApp de OUTRA empresa: a Graph API
 * recusa com erro 200.
 *
 * A porta que não depende da análise é o app criado na conta da própria empresa
 * dona do número ("direct developer"): o token dele já entra pela aba API
 * Oficial, e o envio, o registro do webhook e os modelos já usam o token do
 * canal. O que prendia a instalação a um app só era a ASSINATURA da entrega: a
 * Meta assina cada POST com a chave secreta do app que está inscrito na conta, e
 * a rota conferia sempre com a chave da instalação. Entrega assinada por outro
 * app morria em `401 invalid_signature`, com o canal "conectado" na tela.
 *
 * Este arquivo é a exceção por canal: `channel_sessions.meta_app_secret_encrypted`
 * (migration 8001). Preenchida, a entrega daquele canal é conferida com ELA;
 * vazia, vale o app da instalação, como sempre.
 *
 * ─── O token de verificação continua sendo o da instalação ──────────────────
 *
 * O handshake (GET) confere o token que o próprio CRM manda à Meta ao registrar
 * o webhook do número (`webhook-da-sessao.ts`), e esse é o da instalação seja
 * qual for o app. Não há token de verificação por canal, e não faz falta.
 *
 * ─── Canal com chave própria só aceita a chave própria ──────────────────────
 *
 * Não é "qualquer uma das duas serve". Se o canal tem chave e ela não decifra
 * (chave mestra trocada, linha corrompida), a entrega é RECUSADA: cair para a
 * chave da instalação seria conferir com um segredo que não é o do app inscrito
 * e daria o mesmo 401, só que escondendo o motivo. O aviso vai ao log.
 *
 * ─── Banco sem a coluna ─────────────────────────────────────────────────────
 *
 * Código novo sobre banco anterior à 8001 é o piso de rollback do repositório.
 * A leitura devolve `null` (vale o app da instalação) e nada muda de resposta.
 * Só quem tenta GRAVAR uma chave nesse banco recebe o motivo, com a instrução.
 */
import type { SupabaseClient } from "@supabase/supabase-js";

import { logger } from "@/lib/logger";
import { createAdminClient } from "@/lib/supabase/admin";
import { decryptWebhookSecret, encryptWebhookSecret } from "@/lib/webhooks/secrets";

import { appDaMeta } from "./app";

/** A coluna da 8001. Num lugar só: quem lê e quem grava usam a mesma grafia. */
export const COLUNA_DA_CHAVE_DO_APP_DO_CANAL = "meta_app_secret_encrypted";

function texto(v: unknown): string {
  return typeof v === "string" ? v.trim() : "";
}

/**
 * A coluna não existe neste banco (migration 8001 não aplicada).
 *
 * 42703 é o Postgres recusando a instrução; PGRST204 é o PostgREST recusando
 * antes, pelo cache de schema, numa escrita. São o mesmo fato (precedente:
 * `registrarOrigemDaConexao`).
 */
export function ehColunaDaChaveDoAppAusente(
  error: { code?: string | null; message?: string | null } | null | undefined,
): boolean {
  if (!error) return false;
  const codigo = error.code ?? "";
  if (codigo !== "42703" && codigo !== "PGRST204") return false;
  return (error.message ?? "").includes(COLUNA_DA_CHAVE_DO_APP_DO_CANAL);
}

/**
 * A chave CIFRADA do app deste canal, ou `null`.
 *
 * `null` cobre os três casos em que vale o app da instalação: o canal não tem
 * chave própria, o banco não tem a coluna, ou a leitura falhou. Nunca lança: é
 * chamada a cada entrega da Meta, e um throw ali é 500 no webhook.
 *
 * Consulta PRÓPRIA e só com esta coluna, pelo motivo de `lerOrigemDaConexao`:
 * num banco sem ela, um select que a citasse junto do resto derrubaria a sessão
 * inteira por causa de um extra.
 */
export async function lerChaveCifradaDoAppDoCanal(
  admin: SupabaseClient,
  input: { organizationId: string; channelSessionId: string },
): Promise<string | null> {
  const { organizationId, channelSessionId } = input;
  if (!organizationId || !channelSessionId) return null;
  try {
    const { data, error } = await admin
      .from("channel_sessions")
      .select(COLUNA_DA_CHAVE_DO_APP_DO_CANAL)
      .eq("organization_id", organizationId)
      .eq("id", channelSessionId)
      .maybeSingle();
    if (error) {
      if (!ehColunaDaChaveDoAppAusente(error as { code?: string; message?: string })) {
        logger.warn("[meta.app-do-canal] leitura da chave do canal falhou; vale o app da instalação", {
          codigo: (error as { code?: string }).code ?? null,
        });
      }
      return null;
    }
    const cifrado = texto((data as Record<string, unknown> | null)?.[COLUNA_DA_CHAVE_DO_APP_DO_CANAL]);
    return cifrado || null;
  } catch (err) {
    logger.warn("[meta.app-do-canal] leitura da chave do canal lançou; vale o app da instalação", {
      error: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}

/**
 * Memo de processo da chave JÁ DECIFRADA, para a rajada de entregas não pagar
 * uma ida ao banco por evento (mesma razão do memo de `appDaMeta`).
 *
 * A chave do mapa é o próprio CIFRADO, e isso dispensa invalidação: a cifra é
 * aleatória, então trocar a chave do canal produz outro cifrado e a entrada
 * velha deixa de ser consultada. O TTL e o teto só limitam por quanto tempo e
 * em que quantidade o texto claro fica na memória.
 *
 * No `globalThis` pelo motivo escrito em `app.ts`: o Turbopack instancia o
 * mesmo módulo mais de uma vez no processo.
 */
const TTL_MS = 30_000;
const TETO_DE_ENTRADAS = 200;

declare global {
  // eslint-disable-next-line no-var
  var __memoDaChaveDoAppDoCanal: Map<string, { valor: string; expiraEm: number }> | undefined;
}

function memo(): Map<string, { valor: string; expiraEm: number }> {
  globalThis.__memoDaChaveDoAppDoCanal ??= new Map();
  return globalThis.__memoDaChaveDoAppDoCanal;
}

/** Para teste: o memo é de processo e atravessaria os casos. */
export function esquecerChavesDeAppDeCanal(): void {
  memo().clear();
}

/**
 * A chave secreta que confere a assinatura das entregas DESTA sessão.
 *
 * - canal sem chave própria → a da instalação (`appDaMeta`), como sempre;
 * - canal com chave própria → ela, e só ela;
 * - canal com chave própria que não decifra → `null`. Quem chama recusa a
 *   entrega (`verifyMetaSignature` devolve `false` para segredo vazio).
 *
 * Nunca lança.
 */
export async function chaveQueAssinaAsEntregas(sessao: {
  id: string;
  appSecretCifrado?: string | null;
}): Promise<string | null> {
  const cifrado = texto(sessao.appSecretCifrado);
  if (!cifrado) return (await appDaMeta()).appSecret;

  const guardado = memo().get(cifrado);
  if (guardado && guardado.expiraEm > Date.now()) return guardado.valor;

  let claro = "";
  try {
    claro = texto(await decryptWebhookSecret(createAdminClient(), cifrado));
  } catch (err) {
    logger.warn("[meta.app-do-canal] a cifra lançou ao abrir a chave do canal", {
      channel_session_id: sessao.id,
      error: err instanceof Error ? err.message : String(err),
    });
  }
  if (!claro) {
    logger.warn("[meta.app-do-canal] a chave do app deste canal não decifrou; a entrega será recusada", {
      channel_session_id: sessao.id,
    });
    return null;
  }

  const m = memo();
  if (m.size >= TETO_DE_ENTRADAS) m.clear();
  m.set(cifrado, { valor: claro, expiraEm: Date.now() + TTL_MS });
  return claro;
}

export type PatchDaChaveDoApp =
  | {
      ok: true;
      /** Chaves a mesclar na linha do canal. Vazio = nada a escrever. */
      patch: Record<string, string | null>;
      /** O canal fica com chave própria depois desta gravação? */
      appProprio: boolean;
    }
  | { ok: false; motivo: "cifra_indisponivel" };

/**
 * O que a gravação do canal precisa escrever na coluna da chave do app.
 *
 * A chave e o token andam JUNTOS: o token pertence a um app, e é a chave desse
 * mesmo app que assina as entregas. Então toda gravação de credencial decide a
 * coluna:
 *
 * - veio chave → grava a cifra dela;
 * - não veio chave, e o canal tinha uma → APAGA. Token novo sem chave é token
 *   do app da instalação (é o que o Embedded Signup sempre entrega), e a chave
 *   antiga faria toda entrega morrer em 401;
 * - não veio chave, e o canal não tinha (ou é canal novo, ou o banco não tem a
 *   coluna) → patch vazio. É o que mantém a escrita idêntica à de antes para
 *   todo canal que não usa o recurso, inclusive em banco anterior à 8001.
 */
export async function patchDaChaveDoAppDoCanal(
  admin: SupabaseClient,
  input: {
    organizationId: string;
    /** `null` = canal que ainda vai ser criado. */
    channelSessionId: string | null;
    /** Texto claro vindo do formulário; vazio ou ausente = sem chave própria. */
    appSecret?: string | null;
  },
): Promise<PatchDaChaveDoApp> {
  const claro = texto(input.appSecret);
  if (claro) {
    const cifrado = await encryptWebhookSecret(admin, claro);
    if (!cifrado) return { ok: false, motivo: "cifra_indisponivel" };
    return { ok: true, patch: { [COLUNA_DA_CHAVE_DO_APP_DO_CANAL]: cifrado }, appProprio: true };
  }

  if (!input.channelSessionId) return { ok: true, patch: {}, appProprio: false };

  const anterior = await lerChaveCifradaDoAppDoCanal(admin, {
    organizationId: input.organizationId,
    channelSessionId: input.channelSessionId,
  });
  return anterior
    ? { ok: true, patch: { [COLUNA_DA_CHAVE_DO_APP_DO_CANAL]: null }, appProprio: false }
    : { ok: true, patch: {}, appProprio: false };
}
