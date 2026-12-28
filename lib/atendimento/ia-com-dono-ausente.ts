/**
 * IA COM O DONO QUANDO O DONO SAI — a regra de presença (migration 8011).
 *
 * ─── O pedido ───────────────────────────────────────────────────────────────
 *
 * A vendedora tem conversas `claimed`. Com ela FORA (sem atividade real na tela
 * há N minutos, ou fora do plantão/jornada que já existe), a IA do canal
 * responde essas conversas SEM tirá-las da fila dela — é o modo "IA com o dono"
 * (#3967), ligado pela regra. Com ela DE VOLTA, a IA se cala na hora: o gate
 * veta turno novo, e o turno que já está saindo termina.
 *
 * ─── O sinal ────────────────────────────────────────────────────────────────
 *
 * `attendant_availability.last_heartbeat_at` NÃO serve sozinho: a aba em segundo
 * plano bate do mesmo jeito (decisão do `lib/atendimento/presenca.ts`), e uma aba
 * esquecida aberta diria "presente" a noite inteira. O sinal daqui é
 * `last_activity_at` — a aba só o carimba visível E com interação recente
 * (`hooks/atendimento/useSinalDePresenca.ts`) — mais a última mensagem manual
 * da pessoa, que é atividade inequívoca e cobre a aba antiga que ainda não
 * carregou o emissor novo.
 *
 * ─── Histerese ──────────────────────────────────────────────────────────────
 *
 * Ausente só depois de `minutos` (padrão 10) sem atividade; presente NA HORA —
 * a batida ativa e a mensagem manual pausam o modo sem esperar o cron.
 *
 * ─── Expediente ─────────────────────────────────────────────────────────────
 *
 * Não há expediente novo: o "dentro do expediente" é o plantão que já existe
 * (`estaDePlantao`: a chave `is_available` + a jornada publicada, ou "online a
 * qualquer hora"). Fora dele a pessoa conta como ausente mesmo com a tela aberta.
 *
 * ─── Configuração (por organização, desligada por padrão) ───────────────────
 *
 * `organizations.settings.atendimento.ia_com_dono_ausente`:
 *   { "ativo": true, "minutos": 10, "usuarios": ["<user_id>", ...] }
 * `usuarios` ausente = todo dono humano com linha em `attendant_availability`
 * (quem nunca abriu a tela não tem sinal; para cobri-lo, liste-o em `usuarios`). Desligar = `ativo: false`
 * (ou apagar a chave): o cron limpa a marca de todas as conversas na rodada seguinte.
 */
import type { SupabaseClient } from "@supabase/supabase-js";

import { logger } from "@/lib/logger";
import { estaDePlantao } from "@/lib/routing/eligibility";

/** Folha em `settings.atendimento`. */
export const CHAVE_DA_CONFIG = "ia_com_dono_ausente";

export const MINUTOS_PADRAO = 10;
const MINUTOS_MIN = 3;
const MINUTOS_MAX = 240;

export interface ConfigIaComDonoAusente {
  minutos: number;
  /** `null` = todo dono humano da organização. */
  usuarios: string[] | null;
}

/** Lê a configuração sem confiar na forma. `null` = desligada. */
export function lerConfigIaComDonoAusente(settings: unknown): ConfigIaComDonoAusente | null {
  if (!settings || typeof settings !== "object" || Array.isArray(settings)) return null;
  const atendimento = (settings as Record<string, unknown>).atendimento;
  if (!atendimento || typeof atendimento !== "object" || Array.isArray(atendimento)) return null;
  const bruto = (atendimento as Record<string, unknown>)[CHAVE_DA_CONFIG];
  if (!bruto || typeof bruto !== "object" || Array.isArray(bruto)) return null;
  const c = bruto as Record<string, unknown>;
  if (c.ativo !== true) return null;
  const n = typeof c.minutos === "number" && Number.isFinite(c.minutos) ? Math.round(c.minutos) : MINUTOS_PADRAO;
  const minutos = Math.min(MINUTOS_MAX, Math.max(MINUTOS_MIN, n));
  const usuarios = Array.isArray(c.usuarios)
    ? c.usuarios.filter((u): u is string => typeof u === "string" && u.length > 0)
    : null;
  return { minutos, usuarios };
}

/** O usuário está coberto pela configuração? */
export function regraValeParaUsuario(config: ConfigIaComDonoAusente, userId: string): boolean {
  return config.usuarios === null || config.usuarios.includes(userId);
}

export interface FatosDePresenca {
  /** `attendant_availability.is_available` (linha ausente = `false`). */
  isAvailable: boolean;
  schedule: unknown;
  onlineAnyTime: boolean;
  /** `attendant_availability.last_activity_at`. */
  ultimaAtividadeEm: Date | string | null;
  /** A última mensagem manual da pessoa (dentro da janela), se houver. */
  ultimaMensagemManualEm: Date | string | null;
}

function instante(v: Date | string | null): number | null {
  if (v === null) return null;
  const t = v instanceof Date ? v.getTime() : new Date(v).getTime();
  return Number.isNaN(t) ? null : t;
}

export type MotivoDaAusencia = "fora_do_plantao" | "sem_atividade";

/**
 * Por que o dono está AUSENTE agora? `null` = presente. (a regra, pura)
 *
 * Ausente = fora do plantão/jornada, OU sem atividade real há `minutos`.
 * Atividade com relógio do cliente adiantado (instante no futuro) conta como
 * recente: a pergunta é "houve atividade?", não "quando exatamente".
 */
export function motivoDaAusencia(f: FatosDePresenca, agora: Date, minutos: number): MotivoDaAusencia | null {
  const schedule =
    f.schedule && typeof f.schedule === "object" && !Array.isArray(f.schedule)
      ? (f.schedule as { timezone?: string; windows?: Array<{ dow: number; start: string; end: string }> })
      : null;
  const plantao = estaDePlantao(
    {
      isAvailable: f.isAvailable,
      schedule: schedule ? { timezone: schedule.timezone ?? "America/Sao_Paulo", windows: schedule.windows ?? [] } : null,
      onlineAnyTime: f.onlineAnyTime,
    },
    agora,
  );
  if (!plantao) return "fora_do_plantao";
  const ultima = Math.max(instante(f.ultimaAtividadeEm) ?? -Infinity, instante(f.ultimaMensagemManualEm) ?? -Infinity);
  if (ultima === -Infinity) return "sem_atividade";
  return agora.getTime() - ultima > minutos * 60 * 1000 ? "sem_atividade" : null;
}

/** O dono está AUSENTE agora? */
export function donoAusente(f: FatosDePresenca, agora: Date, minutos: number): boolean {
  return motivoDaAusencia(f, agora, minutos) !== null;
}

/**
 * O dono voltou: pausa o modo automático em todas as conversas dele, NA HORA.
 * Chamado pela batida de presença ativa e pela mensagem manual. Nunca lança —
 * o cron faz o mesmo na rodada seguinte se esta chamada falhar.
 */
export async function pausarIaComDonoDoDono(
  admin: Pick<SupabaseClient, "rpc" | "from">,
  organizationId: string,
  userId: string,
): Promise<number> {
  try {
    const { data: org } = await admin.from("organizations").select("settings").eq("id", organizationId).maybeSingle();
    const config = lerConfigIaComDonoAusente((org as { settings?: unknown } | null)?.settings);
    if (config === null || !regraValeParaUsuario(config, userId)) return 0;
    // Fora do plantão/jornada a pessoa conta como AUSENTE mesmo com a tela
    // aberta (ver o cabeçalho): pausar aqui brigaria com o cron, que religaria
    // no minuto seguinte e reenfileiraria a mesma mensagem. Só pausa de plantão.
    const { data: disp } = await admin
      .from("attendant_availability")
      .select("is_available, schedule, online_any_time")
      .eq("organization_id", organizationId)
      .eq("user_id", userId)
      .maybeSingle();
    const d = disp as { is_available: boolean | null; schedule: unknown; online_any_time: boolean | null } | null;
    const foraDoPlantao =
      motivoDaAusencia(
        {
          isAvailable: d?.is_available === true,
          schedule: d?.schedule ?? null,
          onlineAnyTime: d?.online_any_time === true,
          ultimaAtividadeEm: new Date(),
          ultimaMensagemManualEm: null,
        },
        new Date(),
        config.minutos,
      ) === "fora_do_plantao";
    if (foraDoPlantao) return 0;
    const { data, error } = await admin.rpc("fn_ia_com_dono_auto_pausar", { p_org: organizationId, p_user: userId });
    if (error) throw new Error(error.message);
    const n = typeof data === "number" ? data : 0;
    if (n > 0) {
      logger.info("ia-com-dono-ausente: dono voltou, modo pausado", {
        organization_id: organizationId,
        user_id: userId,
        conversas: n,
      });
    }
    return n;
  } catch (err) {
    logger.warn("ia-com-dono-ausente: pausa falhou (o cron repete)", {
      organization_id: organizationId,
      user_id: userId,
      erro: err instanceof Error ? err.message : String(err),
    });
    return 0;
  }
}
