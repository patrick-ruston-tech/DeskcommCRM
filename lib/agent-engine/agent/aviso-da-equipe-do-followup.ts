/**
 * A TAREFA que o worker abre para a equipe quando o follow-up não consegue falar
 * com o cliente: o reenvio automático do WhatsApp oficial que não saiu (ou que a
 * fila descartou), e o passo de modelo que não pôde sair (`{{1}}` vazio).
 *
 * - UMA tarefa aberta por inscrição e motivo (`followup_node_id` = marcador): o
 *   job reprocessado depois de uma queda não empilha outra igual.
 * - O módulo de tarefas é carregado só aqui (import dinâmico): o worker não o
 *   paga no boot.
 * - Sem tarefa, o aviso vai para a Central: ele não pode sumir.
 * - Nunca lança: quem chama já está num caminho de desfecho.
 */
import type pg from 'pg';

import type { JobRow } from '../queue/queue';
import { avisoDoReenvio, reenvioOficialSchema, MODO_DO_REENVIO_OFICIAL } from './reenvio-do-oficial';

type Registro = { warn(msg: string, fields?: Record<string, unknown>): void };

type Consultavel = Pick<pg.Pool, 'query'>;

export interface AvisoDaEquipe {
  organizationId: string;
  contactId: string;
  leadId: string | null;
  enrollmentId: string;
  /** `crm_tasks.followup_node_id`: marca o motivo, não um nó do grafo. */
  marcador: string;
  origem: string;
  tituloNaCentral: string;
  titulo: string;
  descricao: string;
}

export type DesfechoDoAviso = 'tarefa_criada' | 'tarefa_ja_aberta' | 'aviso_na_central' | 'perdido';

export async function avisarEquipeDoFollowup(
  pool: Consultavel,
  log: Registro,
  a: AvisoDaEquipe,
): Promise<DesfechoDoAviso> {
  try {
    const { rows } = await pool.query<{ id: string }>(
      `select id from crm_tasks
        where organization_id = $1 and followup_enrollment_id = $2 and followup_node_id = $3
          and status in ('pending', 'in_progress')
        limit 1`,
      [a.organizationId, a.enrollmentId, a.marcador],
    );
    if (rows.length > 0) return 'tarefa_ja_aberta';
  } catch (err) {
    log.warn('aviso da equipe: a busca da tarefa aberta falhou, segue criando', {
      marcador: a.marcador,
      error: err instanceof Error ? err.message.slice(0, 160) : 'erro desconhecido',
    });
  }
  try {
    const [{ criarTarefaDeAlerta }, { criarPorta }] = await Promise.all([
      import('@/lib/tarefas/tarefa-de-alerta'),
      import('@/lib/db'),
    ]);
    const tarefa = await criarTarefaDeAlerta(criarPorta(pool as pg.Pool), {
      organizationId: a.organizationId,
      titulo: a.titulo,
      descricao: a.descricao,
      venceEmDias: 0,
      prioridade: 'high',
      leadId: a.leadId,
      contactId: a.contactId,
      origem: `followup:${a.enrollmentId}:${a.origem}`,
      sourceKind: 'followup',
      followupEnrollmentId: a.enrollmentId,
      followupNodeId: a.marcador,
    });
    if (tarefa.ok) return 'tarefa_criada';
    log.warn('aviso da equipe: tarefa não criada', { marcador: a.marcador, motivo: tarefa.codigo });
  } catch (err) {
    log.warn('aviso da equipe: criar a tarefa lançou', {
      marcador: a.marcador,
      error: err instanceof Error ? err.message.slice(0, 160) : 'erro desconhecido',
    });
  }
  try {
    await pool.query(
      `insert into agent_inbox_items (organization_id, kind, severity, title, body, ref_kind, ref_id)
       values ($1, 'followup_dead', 'warn', $2, $3, 'followup_enrollment', $4)`,
      [a.organizationId, a.tituloNaCentral, a.descricao, a.enrollmentId],
    );
    return 'aviso_na_central';
  } catch (err) {
    log.warn('aviso da equipe: a Central também falhou', {
      marcador: a.marcador,
      error: err instanceof Error ? err.message.slice(0, 160) : 'erro desconhecido',
    });
    return 'perdido';
  }
}

/** O job é um reenvio automático do oficial? */
export function ehReenvioDoOficial(job: Pick<JobRow, 'kind' | 'payload'>): boolean {
  return job.kind === 'followup_turn' && job.payload?.mode === MODO_DO_REENVIO_OFICIAL;
}

/**
 * O reenvio que a FILA descartou (atendimento mudou antes de ele rodar) ou que
 * morreu esgotando as tentativas do job: a falha original ficou sem tarefa à
 * espera dele, então a tarefa nasce aqui. Nunca lança.
 */
export async function avisarReenvioPerdido(
  pool: Consultavel,
  job: Pick<JobRow, 'kind' | 'payload' | 'organization_id' | 'contact_id'>,
  log: Registro,
  porque: string,
): Promise<DesfechoDoAviso | null> {
  if (!ehReenvioDoOficial(job) || !job.contact_id) return null;
  const lido = reenvioOficialSchema.safeParse(job.payload.reenvio);
  if (!lido.success) {
    log.warn('aviso da equipe: reenvio perdido com payload ilegível', { organization_id: job.organization_id });
    return null;
  }
  const r = lido.data;
  return avisarEquipeDoFollowup(pool, log, {
    organizationId: job.organization_id,
    contactId: job.contact_id,
    leadId: r.lead_id ?? null,
    enrollmentId: r.enrollment_id,
    marcador: 'falha_oficial:reenvio',
    origem: 'reenvio_oficial',
    tituloNaCentral: 'O reenvio automático do WhatsApp oficial não saiu',
    ...avisoDoReenvio(r, porque),
  });
}
