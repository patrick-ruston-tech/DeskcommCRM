import type { Pool } from "pg";
import type { Logger } from "@/lib/agent-engine/obs/logger";
import { claimOfJob } from "@/lib/agent-engine/queue/claim";
import { cancelJob, failJob, type JobRow } from "@/lib/agent-engine/queue/queue";
import { registrarRetornoNaoEnviado } from "@/lib/agent-engine/agent/human-cases";
import { avisarReenvioPerdido, ehReenvioDoOficial } from "@/lib/agent-engine/agent/aviso-da-equipe-do-followup";
import { avisarRespostaDeCasoObsoleto } from "@/lib/atendimento/aviso-caso-obsoleto";
import { descartarFollowupObsoleto } from "@/lib/atendimento/descartar-followup-obsoleto";
import { StaleServiceBoundaryError } from "@/lib/atendimento/fronteira";

/** Disposição usada pelo catch real do worker, sem iniciar seus loops no teste.
 * O lease original protege toda escrita; nunca cancela o trabalho de outro ciclo.
 */
export async function disporJobAposFalha(
  pool: Pool,
  job: JobRow,
  workerId: string,
  error: unknown,
  terminal: boolean,
  log: Pick<Logger, "warn">,
): Promise<void> {
  if (
    error instanceof StaleServiceBoundaryError &&
    job.kind === "case_reply_turn" &&
    typeof job.payload.case_id === "string"
  ) {
    await avisarRespostaDeCasoObsoleto(pool, job.organization_id, job.payload.case_id);
    await registrarRetornoNaoEnviado(
      pool,
      job.organization_id,
      job.payload.case_id,
      "o atendimento mudou antes do envio (fronteira do atendimento vencida)",
    );
  }
  // O REENVIO AUTOMÁTICO do WhatsApp oficial é avulso: a falha original ficou
  // sem tarefa à espera dele. Descartado (o atendimento mudou, uma pessoa
  // assumiu) ou morto, ele não pode sumir calado — nem cair no aviso de
  // "retorno combinado descartado", que conta outra história.
  if (ehReenvioDoOficial(job)) {
    const reason = error instanceof Error ? error.message : String(error);
    if (error instanceof StaleServiceBoundaryError || terminal) {
      const cancelado = await cancelJob(
        pool,
        job.id,
        workerId,
        error instanceof StaleServiceBoundaryError ? "service_boundary_stale" : (reason.split("\n", 1)[0] ?? "").slice(0, 300),
        claimOfJob(job)?.acquired_at,
      );
      if (cancelado) {
        await avisarReenvioPerdido(
          pool,
          job,
          log,
          error instanceof StaleServiceBoundaryError
            ? "o atendimento desta conversa mudou (uma pessoa assumiu ou a conversa foi encerrada) antes do reenvio."
            : "o envio deu erro e não será tentado de novo.",
        );
      }
      return;
    }
    const falhou = await failJob(pool, job.id, workerId, error, claimOfJob(job)?.acquired_at);
    if (falhou?.status === "dead") {
      await avisarReenvioPerdido(pool, job, log, "o envio falhou em todas as tentativas da fila.");
    }
    return;
  }
  if (error instanceof StaleServiceBoundaryError && job.kind === "followup_turn") {
    await descartarFollowupObsoleto(pool, job, workerId, log);
  } else if (terminal) {
    const reason = error instanceof Error ? error.message : String(error);
    await cancelJob(pool, job.id, workerId, (reason.split("\n", 1)[0] ?? "").slice(0, 300), claimOfJob(job)?.acquired_at);
  } else {
    await failJob(pool, job.id, workerId, error, claimOfJob(job)?.acquired_at);
  }
}
