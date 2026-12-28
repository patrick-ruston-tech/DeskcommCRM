/**
 * O REENVIO DO WHATSAPP OFICIAL, do lado do worker.
 *
 * Quem decide reenviar é o webhook de status (`lib/followup/reenvio-do-oficial.ts`):
 * a Meta recusou a ENTREGA de um modelo do follow-up pelo limite de marketing
 * (131049, sai o modelo de UTILIDADE de reserva, uma vez) ou por falha passageira
 * dela (1, 2, 131000, 131016, até 3 tentativas com espera crescente). O webhook
 * agenda um `followup_turn` com `mode: 'reenvio_oficial'`, e este módulo o executa.
 *
 * ═══ Por que não é um passo do fluxo ═══
 *
 * Quando a recusa chega, a inscrição já andou para a espera seguinte, e o envio
 * de fluxo recusa mensagem de passo que já passou (`fn_followup_job_current`).
 * Essa trava fica como está: o reenvio é um envio AVULSO de modelo, pela mesma
 * cadeia de guardas de todo envio (bloqueio, opt-out, LGPD, horário, pessoa no
 * comando). O fluxo não anda nem para por causa dele.
 *
 * ═══ Quando NÃO reenvia ═══
 *
 * Conferido na hora de enviar, não na hora da falha (a espera pode ser de minutos):
 * - a inscrição acabou (cancelada, morta, apagada): o motivo dela vale, nada sai;
 * - o cliente escreveu depois da falha: a conversa está viva, nada sai;
 * - uma pessoa da equipe falou na conversa, assumiu o atendimento (inscrição
 *   pausada, conversa em atendimento humano) ou o atendimento mudou: nada sai e
 *   nasce uma TAREFA — quem está atendendo decide;
 * - o modelo não pode sair (não aprovado, variável vazia): TAREFA com o motivo;
 * - a cadeia de guardas vetou o envio: TAREFA.
 *
 * Este módulo é só a ordem das conferências; o acesso ao banco e ao envio vem
 * pelas portas (`PortasDoReenvio`), que `followup-turn.ts` monta.
 */
import { z } from 'zod';

import { variaveisDoModeloSchema } from '@/lib/channels/meta/variaveis-do-fluxo';

export const MODO_DO_REENVIO_OFICIAL = 'reenvio_oficial' as const;

/**
 * A inscrição de um envio fixo do follow-up, para a opção "enviar mesmo com a
 * conversa atribuída" (`send_when_assigned`). O passo comum a leva em
 * `followup_enrollment_id`; o reenvio automático do oficial, em
 * `reenvio.enrollment_id`. Sem inscrição, a opção não vale (`null`).
 */
export function inscricaoDoEnvio(payload: Record<string, unknown> | null | undefined): string | null {
  if (!payload) return null;
  if (typeof payload.followup_enrollment_id === 'string') return payload.followup_enrollment_id;
  const reenvio = payload.reenvio as { enrollment_id?: unknown } | null | undefined;
  if (payload.mode === MODO_DO_REENVIO_OFICIAL && reenvio && typeof reenvio.enrollment_id === 'string') {
    return reenvio.enrollment_id;
  }
  return null;
}

/** O que o webhook grava no payload do job (`payload.reenvio`). */
export const reenvioOficialSchema = z.object({
  enrollment_id: z.string().uuid(),
  node_id: z.string().min(1),
  /** `meta_templates.id` do modelo que sai agora. */
  template_id: z.string().uuid(),
  template_values: variaveisDoModeloSchema.optional(),
  /** Por que reenvia: `limite_de_marketing` (reserva de utilidade) ou `transitoria`. */
  motivo: z.enum(['limite_de_marketing', 'transitoria']),
  /** Quantas tentativas por falha passageira este reenvio já soma (1 a 3). */
  tentativa: z.number().int().min(0).max(10),
  /** O modelo de utilidade de reserva já foi usado nesta cadeia de reenvios? */
  usou_reserva: z.boolean(),
  /** A mensagem cuja falha originou o reenvio (a chave de idempotência dele). */
  message_id_original: z.string().min(1),
  /** Quando a recusa chegou — o marco de "alguém falou depois da falha". */
  falhou_em: z.string().min(1),
  lead_id: z.string().uuid().nullable().optional(),
});
export type ReenvioOficial = z.infer<typeof reenvioOficialSchema>;

/** Status em que a inscrição ainda quer o contato (o reenvio pode sair). */
const SEGUE = new Set(['active', 'waiting_reply', 'dormente', 'coletando', 'completed']);
/** Status em que uma pessoa tomou a frente: nada sai, a equipe recebe a tarefa. */
const PESSOA_NO_COMANDO = new Set(['paused_handoff', 'paused_manual']);

export type PassoDoReenvio =
  | { tipo: 'modelo_aprovado'; body: string; modelo: { name: string; language: string; values: Record<string, string> } }
  | { tipo: 'recusado'; motivo: string };

export interface PortasDoReenvio {
  /** `followup_enrollments.status`, ou `null` se a inscrição não existe mais. */
  statusDaInscricao(): Promise<string | null>;
  /** O atendimento de origem continua o mesmo (a fronteira do job ainda vale)? */
  atendimentoAindaEoMesmo(): Promise<boolean>;
  /** O que aconteceu na conversa depois da falha. */
  depoisDaFalha(desde: Date): Promise<{ clienteEscreveu: boolean; equipeFalou: boolean }>;
  /** O modelo pronto para sair nesta conexão, ou a recusa com o motivo. `null` = não existe. */
  resolverModelo(): Promise<PassoDoReenvio | null>;
  /** O envio pela cadeia de guardas. `deferred` = o job já foi reagendado. */
  enviar(passo: Extract<PassoDoReenvio, { tipo: 'modelo_aprovado' }>): Promise<'sent' | 'deferred' | 'skipped'>;
  /** Rastro na linha do tempo da inscrição. Nunca lança. */
  registrar(evento: EventoDoReenvio, detalhe: Record<string, unknown>): Promise<void>;
  /** A tarefa para a equipe. Nunca lança. */
  avisarEquipe(aviso: { titulo: string; descricao: string }): Promise<void>;
}

export type EventoDoReenvio = 'oficial_reenvio_enviado' | 'oficial_reenvio_nao_enviado';

export type DesfechoDoReenvio =
  | 'enviado'
  | 'adiado'
  | 'inscricao_encerrada'
  | 'cliente_escreveu'
  | 'tarefa_pessoa_no_comando'
  | 'tarefa_atendimento_mudou'
  | 'tarefa_equipe_falou'
  | 'tarefa_modelo_recusado'
  | 'tarefa_envio_vetado';

function rotulo(r: ReenvioOficial): string {
  return r.motivo === 'limite_de_marketing'
    ? 'o modelo de utilidade de reserva (a Meta segurou o de marketing pelo limite)'
    : `a nova tentativa ${r.tentativa} de 3 (falha temporária da Meta)`;
}

/** Texto da tarefa quando o reenvio não sai. Puro. */
export function avisoDoReenvio(r: ReenvioOficial, porque: string): { titulo: string; descricao: string } {
  return {
    titulo: 'Mensagem do follow-up não entregue a {{contact.name}}: reenvio automático não saiu',
    descricao:
      `O WhatsApp não entregou a mensagem do follow-up, e ${rotulo(r)} não foi enviado: ${porque}` +
      ' Confira a conversa e faça o contato.',
  };
}

export async function executarReenvioDoOficial(r: ReenvioOficial, p: PortasDoReenvio): Promise<DesfechoDoReenvio> {
  const naoSaiu = async (
    desfecho: DesfechoDoReenvio,
    porque: string,
    comTarefa: boolean,
  ): Promise<DesfechoDoReenvio> => {
    await p.registrar('oficial_reenvio_nao_enviado', {
      desfecho,
      motivo: r.motivo,
      tentativa: r.tentativa,
      message_id_original: r.message_id_original,
    });
    if (comTarefa) await p.avisarEquipe(avisoDoReenvio(r, porque));
    return desfecho;
  };

  const status = await p.statusDaInscricao();
  if (status !== null && PESSOA_NO_COMANDO.has(status)) {
    return naoSaiu('tarefa_pessoa_no_comando', 'uma pessoa da equipe assumiu este atendimento.', true);
  }
  if (status === null || !SEGUE.has(status)) {
    // Cancelada (resposta, opt-out, número sem WhatsApp), morta ou apagada: o
    // motivo da inscrição já está na linha do tempo e vale mais que o reenvio.
    return naoSaiu('inscricao_encerrada', 'o follow-up deste contato foi encerrado.', false);
  }
  if (!(await p.atendimentoAindaEoMesmo())) {
    return naoSaiu('tarefa_atendimento_mudou', 'o atendimento desta conversa mudou depois da falha.', true);
  }
  const falhouEm = new Date(r.falhou_em);
  const depois = await p.depoisDaFalha(Number.isNaN(falhouEm.getTime()) ? new Date(0) : falhouEm);
  if (depois.equipeFalou) {
    return naoSaiu('tarefa_equipe_falou', 'alguém da equipe já falou com o cliente depois da falha.', true);
  }
  if (depois.clienteEscreveu) {
    // O cliente escreveu: a janela abriu e a conversa segue pelo caminho normal.
    return naoSaiu('cliente_escreveu', 'o cliente escreveu depois da falha.', false);
  }

  const passo = await p.resolverModelo();
  if (passo === null || passo.tipo === 'recusado') {
    const motivo = passo?.motivo ?? 'o modelo escolhido não existe mais nesta conta.';
    return naoSaiu('tarefa_modelo_recusado', motivo, true);
  }

  const envio = await p.enviar(passo);
  if (envio === 'deferred') return 'adiado';
  if (envio === 'skipped') {
    return naoSaiu('tarefa_envio_vetado', 'as regras de envio deste contato barraram a mensagem.', true);
  }
  await p.registrar('oficial_reenvio_enviado', {
    motivo: r.motivo,
    tentativa: r.tentativa,
    modelo: passo.modelo.name,
    message_id_original: r.message_id_original,
  });
  return 'enviado';
}

/**
 * Texto da tarefa quando um PASSO de modelo do fluxo não pôde sair (variável
 * vazia, modelo não aprovado): a inscrição encerra com o motivo, e a equipe
 * precisa saber — antes encerrava calada (o `{{1}}` vazio da Macro). Puro.
 */
export function avisoDoPassoRecusado(motivo: string): { titulo: string; descricao: string } {
  const porque = motivo.trim().replace(/\.?$/, '.');
  return {
    titulo: 'Follow-up de {{contact.name}} parado: a mensagem não pôde sair',
    descricao:
      `A mensagem do follow-up não foi enviada. ${porque}` +
      ' O follow-up deste contato foi encerrado. Complete o que falta no cadastro (por exemplo, o empreendimento) e faça o contato.',
  };
}
