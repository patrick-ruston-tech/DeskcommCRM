/**
 * TAREFA DE ALERTA: o aviso que não pode sumir por falta de dono.
 *
 * Quando o sistema descobre um problema que só uma pessoa resolve (telefone
 * inválido no cadastro, WhatsApp oficial que recusou a entrega), ele cria uma
 * tarefa para o DONO do negócio. Só que o lead recém-chegado pode ainda não ter
 * dono: a regra `dono_do_lead` recusa com `sem_dono`, e o aviso morreria
 * calado, que é o defeito que este alerta existe para fechar.
 *
 * Então: primeiro o dono do negócio; sem dono, a tarefa nasce SEM responsável
 * (`exato: null`, estado legítimo de `crm_tasks`) e aparece na lista de
 * tarefas da equipe. Nunca lança: o fato que gerou o alerta já aconteceu, e a
 * falha do alerta vai para o log.
 */
import type { Db } from "@/lib/db";

import { logger } from "@/lib/logger";
import { criarTarefaInterna, type PedidoDeTarefa, type ResultadoDaTarefa } from "@/lib/tarefas/criar-tarefa";

export type PedidoDeAlerta = Omit<PedidoDeTarefa, "atribuirA">;

export async function criarTarefaDeAlerta(
  db: Db,
  pedido: PedidoDeAlerta,
  criar: typeof criarTarefaInterna = criarTarefaInterna,
): Promise<ResultadoDaTarefa> {
  try {
    const doDono = await criar(db, { ...pedido, atribuirA: "dono_do_lead" });
    if (doDono.ok || doDono.codigo !== "sem_dono") {
      if (!doDono.ok) {
        logger.warn("[tarefa-de-alerta] tarefa não criada", {
          organization_id: pedido.organizationId,
          origem: pedido.origem,
          motivo: doDono.codigo,
        });
      }
      return doDono;
    }
    const semDono = await criar(db, { ...pedido, atribuirA: { exato: null } });
    if (!semDono.ok) {
      logger.warn("[tarefa-de-alerta] tarefa não criada", {
        organization_id: pedido.organizationId,
        origem: pedido.origem,
        motivo: semDono.codigo,
      });
    }
    return semDono;
  } catch (err) {
    logger.warn("[tarefa-de-alerta] criar tarefa lançou", {
      organization_id: pedido.organizationId,
      origem: pedido.origem,
      error: err instanceof Error ? err.message : String(err),
    });
    return { ok: false, codigo: "falha", erro: err instanceof Error ? err.message : String(err) };
  }
}
