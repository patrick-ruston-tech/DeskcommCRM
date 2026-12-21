/**
 * A RECUSA DO WHATSAPP OFICIAL CHEGA AO FOLLOW-UP — e nunca mais em silêncio.
 *
 * ═══ O defeito (Macro, 7444, 16–21/12) ═══
 *
 * A Meta aceita o modelo (200 com `wamid`) e recusa a ENTREGA segundos depois,
 * pelo webhook de status. A rota grava o código na mensagem e emite
 * `message.failed` (`lib/messaging/falha-de-entrega.ts`), e o gatilho do banco
 * escreve `followup_message_failed` na trilha da inscrição. Fim: a inscrição
 * já tinha andado para a espera seguinte, ninguém era avisado, e a régua
 * seguia mandando o D1 e o D3 para um número sem WhatsApp. O Paulo do 20/12
 * (8 dígitos, 131026) é o caso que mostrou isso.
 *
 * ═══ O que este módulo faz, por classe de recusa ═══
 *
 * - `numero_sem_whatsapp` (131026): o número não tem WhatsApp. Não adianta
 *   insistir: o número é MARCADO no contato (só para o canal oficial que
 *   recusou, sem apagar nada), a inscrição é ENCERRADA com
 *   `cancel_reason = numero_sem_whatsapp` e nasce uma tarefa urgente para hoje.
 *   O motor também passa a recusar o próximo passo de qualquer inscrição desse
 *   contato nesse canal enquanto o número for o mesmo (`numeroRecusadoVale`).
 * - `limite_de_marketing` (131049): a Meta segura modelos de MARKETING para quem
 *   já recebeu muitos. A régua segue, e nasce uma tarefa: a pessoa existe e quer
 *   contato, só não por esse tipo de mensagem agora.
 * - `transitoria` (1, 2, 131000, 131016, 130429): falha da plataforma. Tarefa
 *   para conferir e reenviar.
 * - `recusa_da_meta` (130472 experimento, e todo o resto): tarefa com o código
 *   e o texto da Meta.
 *
 * Antes da tarefa, o REENVIO AUTOMÁTICO (`reenvio-do-oficial.ts`): no 131049 sai
 * uma vez o modelo de utilidade de reserva do passo; nas passageiras (1, 2,
 * 131000, 131016) o mesmo modelo sai de novo, até 3 vezes. Agendado o reenvio,
 * a tarefa espera: ela só nasce quando o reenvio não cabe ou se esgota.
 *
 * ═══ Uma vez só ═══
 *
 * A rota só chama isto quando a linha da mensagem acabou de virar `failed`
 * (`.neq("status", "failed")`). Mesmo assim, o primeiro passo é gravar o evento
 * `oficial_falha_de_entrega` com chave por mensagem: se a chave já existe, a
 * falha já foi tratada e nada se repete (nem tarefa, nem encerramento).
 *
 * ═══ O que NÃO faz ═══
 *
 * Não envia nada ao cliente. Não mexe no opt-out nem no consentimento. Não
 * apaga o telefone. Envio manual (sem inscrição) só alimenta a marcação do
 * 131026: quem enviou à mão já vê a falha na conversa.
 *
 * NUNCA lança: a mensagem já falhou, e o tratamento dela não pode virar 5xx no
 * webhook (a Meta reentregaria para sempre). Falha vai para o log.
 */
import type { SupabaseClient } from "@supabase/supabase-js";

import type { Db } from "@/lib/db";

import { samePhone } from "@/lib/channels/phone-variants";
import { logger } from "@/lib/logger";
import { criarTarefaDeAlerta } from "@/lib/tarefas/tarefa-de-alerta";
import type { PrioridadeDaTarefa } from "@/lib/tarefas/tipos";
import { ORIGEM_FLUXO_DE_FOLLOWUP } from "@/lib/tarefas/vocabulario-de-origem";

import { agendarReenvioDoOficial, reenvioDaMensagem, type ReenvioAnterior } from "./reenvio-do-oficial";

export type ClasseDaFalhaDoOficial =
  | "numero_sem_whatsapp"
  | "limite_de_marketing"
  | "transitoria"
  | "recusa_da_meta";

const NUMERO_SEM_WHATSAPP = new Set(["131026"]);
const LIMITE_DE_MARKETING = new Set(["131049"]);
const TRANSITORIAS = new Set(["1", "2", "131000", "131016", "130429"]);

export function classificarFalhaDoOficial(codigo: string | null | undefined): ClasseDaFalhaDoOficial {
  const c = (codigo ?? "").trim();
  if (NUMERO_SEM_WHATSAPP.has(c)) return "numero_sem_whatsapp";
  if (LIMITE_DE_MARKETING.has(c)) return "limite_de_marketing";
  if (TRANSITORIAS.has(c)) return "transitoria";
  return "recusa_da_meta";
}

/** O evento da trilha que diz "esta falha foi vista e tratada". */
export const EVENTO_DA_FALHA_DO_OFICIAL = "oficial_falha_de_entrega";
/** O evento da trilha quando a inscrição morre pelo número sem WhatsApp. */
export const EVENTO_DO_NUMERO_SEM_WHATSAPP = "cancelled_numero_sem_whatsapp";
/** O `cancel_reason` que a fila mostra. */
export const MOTIVO_DO_NUMERO_SEM_WHATSAPP = "numero_sem_whatsapp";
/** A chave em `contacts.source_metadata` que guarda a recusa do número. */
export const CHAVE_DA_MARCA = "oficial_sem_whatsapp";
/** Por quanto tempo a recusa do número vale sem nova tentativa. */
export const VALIDADE_DA_MARCA_MS = 180 * 24 * 60 * 60 * 1000;

/** Os status de inscrição que ainda podem mandar alguma coisa. */
export const STATUS_VIVOS = [
  "active",
  "waiting_reply",
  "paused_handoff",
  "dormente",
  "coletando",
  "paused_manual",
] as const;

export interface MarcaDoNumero {
  telefone: string;
  codigo: string;
  channel_session_id: string;
  em: string;
}

/**
 * A recusa gravada ainda vale para ESTE envio? Só quando é o mesmo número (o
 * cliente pode corrigir o telefone e voltar), o mesmo canal oficial que recusou
 * e dentro da validade. Puro.
 */
export function numeroRecusadoVale(
  marca: unknown,
  telefoneAtual: string | null | undefined,
  canalDoEnvio: string | null | undefined,
  agora: Date,
): boolean {
  if (!marca || typeof marca !== "object") return false;
  const m = marca as Partial<MarcaDoNumero>;
  if (!m.telefone || !m.channel_session_id || !m.em) return false;
  if (!telefoneAtual || !canalDoEnvio) return false;
  if (m.channel_session_id !== canalDoEnvio) return false;
  if (!samePhone(m.telefone, telefoneAtual)) return false;
  const em = Date.parse(m.em);
  if (Number.isNaN(em)) return false;
  return agora.getTime() - em < VALIDADE_DA_MARCA_MS;
}

/** Os quatro últimos dígitos, para texto que uma pessoa lê. */
export function finalDoTelefone(telefone: string | null | undefined): string {
  const d = (telefone ?? "").replace(/\D/g, "");
  return d.length >= 4 ? `***${d.slice(-4)}` : "número desconhecido";
}

export interface DadosDoAlerta {
  codigo: string;
  tituloDaMeta: string | null;
  modelo: string | null;
  telefone: string | null;
  /** Por que o reenvio automático não foi feito (vai no fim da descrição). */
  notaDoReenvio?: string | null;
}

/** Título, descrição e prioridade da tarefa. Puro: é o texto que a equipe lê. */
export function textoDoAlerta(
  classe: ClasseDaFalhaDoOficial,
  d: DadosDoAlerta,
): { titulo: string; descricao: string; prioridade: PrioridadeDaTarefa } {
  const modelo = d.modelo ? `"${d.modelo}"` : "do follow-up";
  const motivo = d.tituloDaMeta ? ` Motivo informado pela Meta: ${d.tituloDaMeta}.` : "";
  const reenvio = d.notaDoReenvio ? ` Reenvio automático não feito: ${d.notaDoReenvio}` : "";
  switch (classe) {
    case "numero_sem_whatsapp":
      return {
        titulo: "WhatsApp recusou o número de {{contact.name}}: sem WhatsApp",
        descricao:
          `A mensagem ${modelo} não foi entregue: o número ${finalDoTelefone(d.telefone)} não tem WhatsApp (código ${d.codigo}).` +
          " A régua automática deste contato foi encerrada. Ligue, mande e-mail ou corrija o telefone no cadastro.",
        prioridade: "urgent",
      };
    case "limite_de_marketing":
      return {
        titulo: "Mensagem de marketing não entregue a {{contact.name}} (limite da Meta)",
        descricao:
          `A Meta segurou a mensagem ${modelo} (código ${d.codigo}): ela limita quantas mensagens de marketing uma pessoa recebe.` +
          " O número existe e a régua segue. Faça o contato por ligação ou espere a pessoa responder." + reenvio,
        prioridade: "high",
      };
    case "transitoria":
      return {
        titulo: "Falha temporária do WhatsApp ao falar com {{contact.name}}",
        descricao:
          `A mensagem ${modelo} falhou por um erro temporário da Meta (código ${d.codigo}).${motivo}` +
          " Confira a conversa e reenvie se a pessoa ainda não foi atendida." + reenvio,
        prioridade: "high",
      };
    case "recusa_da_meta":
      return {
        titulo: "WhatsApp não entregou a mensagem a {{contact.name}}",
        descricao:
          `A Meta recusou a entrega da mensagem ${modelo} (código ${d.codigo}).${motivo}` +
          " Confira a conversa e faça o contato por outro caminho.",
        prioridade: "high",
      };
  }
}

export interface FalhaDoOficial {
  organizationId: string;
  /** A conexão do número oficial que recusou. */
  channelSessionId: string;
  messageId: string;
  contactId: string | null;
  /** O telefone do contato como estava no envio (embed da linha). */
  telefone: string | null;
  codigo: string | null;
  tituloDaMeta: string | null;
  requestId?: string;
}

export type DesfechoDaFalha =
  | "sem_contato"
  | "fora_do_fluxo"
  | "ja_tratada"
  | "reenvio_agendado"
  | "tarefa_ja_aberta"
  | "tarefa_criada"
  | "tarefa_nao_criada"
  | "erro";

/** O `followup_node_id` da tarefa do alerta: marca a classe, não um nó do grafo. */
export function marcadorDaTarefa(classe: ClasseDaFalhaDoOficial): string {
  return `falha_oficial:${classe}`;
}

interface Vinculo {
  enrollment_id: string;
  node_id: string;
  /** O job do envio que falhou (a trilha grava `payload.job_id`). */
  job_id: string | null;
}

interface Inscricao {
  id: string;
  status: string;
  current_node_id: string | null;
  lead_id: string | null;
  version_id: string | null;
}

function jobDaTrilha(payload: unknown): string | null {
  if (!payload || typeof payload !== "object") return null;
  const jobId = (payload as { job_id?: unknown }).job_id;
  return typeof jobId === "string" && jobId !== "" ? jobId : null;
}

/** Grava a marca da recusa no contato, só se o telefone dele ainda é o que falhou. */
async function marcarNumero(admin: SupabaseClient, f: FalhaDoOficial, agora: Date): Promise<void> {
  if (!f.contactId || !f.telefone) return;
  const { data, error } = await admin
    .from("contacts")
    .select("phone_number, source_metadata")
    .eq("organization_id", f.organizationId)
    .eq("id", f.contactId)
    .maybeSingle();
  if (error) throw new Error(error.message);
  const contato = data as { phone_number: string | null; source_metadata: unknown } | null;
  if (!contato?.phone_number || !samePhone(contato.phone_number, f.telefone)) return;
  const atual =
    contato.source_metadata && typeof contato.source_metadata === "object"
      ? (contato.source_metadata as Record<string, unknown>)
      : {};
  const marca: MarcaDoNumero = {
    telefone: contato.phone_number,
    codigo: f.codigo ?? "",
    channel_session_id: f.channelSessionId,
    em: agora.toISOString(),
  };
  const { error: errUpdate } = await admin
    .from("contacts")
    .update({ source_metadata: { ...atual, [CHAVE_DA_MARCA]: marca } })
    .eq("organization_id", f.organizationId)
    .eq("id", f.contactId);
  if (errUpdate) throw new Error(errUpdate.message);
}

/** O negócio da tarefa: o da inscrição, ou o mais recente do contato. */
async function negocioDaTarefa(
  admin: SupabaseClient,
  f: FalhaDoOficial,
  inscricao: Inscricao | null,
): Promise<string | null> {
  if (inscricao?.lead_id) return inscricao.lead_id;
  if (!f.contactId) return null;
  const { data } = await admin
    .from("crm_leads")
    .select("id")
    .eq("organization_id", f.organizationId)
    .eq("contact_id", f.contactId)
    .order("updated_at", { ascending: false })
    .limit(1)
    .maybeSingle();
  return (data as { id: string } | null)?.id ?? null;
}

export interface DepsDaFalha {
  porta: Db;
  agora?: () => Date;
  criarTarefa?: typeof criarTarefaDeAlerta;
}

export async function tratarFalhaDoOficial(
  admin: SupabaseClient,
  deps: DepsDaFalha,
  f: FalhaDoOficial,
): Promise<DesfechoDaFalha> {
  const agora = (deps.agora ?? (() => new Date()))();
  const criarTarefa = deps.criarTarefa ?? criarTarefaDeAlerta;
  const codigo = f.codigo ?? "";
  const classe = classificarFalhaDoOficial(codigo);
  try {
    if (!f.contactId) return "sem_contato";

    // 1. A marca do número vale para qualquer envio (fluxo ou à mão): é ela que
    //    impede o próximo passo de bater no mesmo número sem WhatsApp.
    if (classe === "numero_sem_whatsapp") await marcarNumero(admin, f, agora);

    // 2. A mensagem é de um follow-up? O gatilho do banco já ligou a mensagem
    //    à inscrição na trilha de envio (`followup_delivery_events`).
    const { data: vinculos, error: errVinculo } = await admin
      .from("followup_delivery_events")
      .select("enrollment_id, node_id, payload")
      .eq("organization_id", f.organizationId)
      .eq("payload->>message_id", f.messageId)
      .in("event_type", ["followup_message_queued", "followup_message_sent", "followup_message_failed"])
      .order("created_at", { ascending: false })
      .limit(1);
    if (errVinculo) throw new Error(errVinculo.message);
    const linha = ((vinculos ?? []) as { enrollment_id: string; node_id: string; payload?: unknown }[])[0];
    let vinculo: Vinculo | null = linha
      ? { enrollment_id: linha.enrollment_id, node_id: linha.node_id, job_id: jobDaTrilha(linha.payload) }
      : null;
    // A mensagem que falhou pode ser um REENVIO automático: ele sai fora do passo
    // e não entra na trilha, então o vínculo vem do job dele.
    let anterior: ReenvioAnterior | null = null;
    if (!vinculo) {
      const doReenvio = await reenvioDaMensagem(admin, f.organizationId, f.messageId);
      if (doReenvio) {
        vinculo = {
          enrollment_id: doReenvio.reenvio.enrollment_id,
          node_id: doReenvio.reenvio.node_id,
          job_id: doReenvio.jobId,
        };
        anterior = doReenvio.reenvio;
      }
    }
    if (!vinculo) return "fora_do_fluxo";

    const { data: inscricaoLida, error: errInscricao } = await admin
      .from("followup_enrollments")
      .select("id, status, current_node_id, lead_id, version_id")
      .eq("organization_id", f.organizationId)
      .eq("id", vinculo.enrollment_id)
      .maybeSingle();
    if (errInscricao) throw new Error(errInscricao.message);
    const inscricao = inscricaoLida as Inscricao | null;

    // 3. Uma vez só: a chave por mensagem decide quem trata.
    const { error: errEvento } = await admin.from("followup_enrollment_events").insert({
      organization_id: f.organizationId,
      enrollment_id: vinculo.enrollment_id,
      node_id: vinculo.node_id,
      event_type: EVENTO_DA_FALHA_DO_OFICIAL,
      payload: { message_id: f.messageId, codigo, titulo: f.tituloDaMeta, classe },
      idempotency_key: `falha-oficial:${f.messageId}`,
    });
    if (errEvento) {
      if ((errEvento as { code?: string }).code === "23505") return "ja_tratada";
      throw new Error(errEvento.message);
    }

    // 4. Número sem WhatsApp: a inscrição morre aqui, com o motivo.
    if (classe === "numero_sem_whatsapp" && inscricao && (STATUS_VIVOS as readonly string[]).includes(inscricao.status)) {
      const { data: mudou, error: errUpdate } = await admin
        .from("followup_enrollments")
        .update({
          status: "cancelled",
          cancel_reason: MOTIVO_DO_NUMERO_SEM_WHATSAPP,
          next_eval_at: null,
          claimed_until: null,
          completed_at: agora.toISOString(),
          updated_at: agora.toISOString(),
        })
        .eq("organization_id", f.organizationId)
        .eq("id", inscricao.id)
        .in("status", [...STATUS_VIVOS])
        .select("id");
      if (errUpdate) throw new Error(errUpdate.message);
      if ((mudou ?? []).length > 0) {
        const { error: errCancel } = await admin.from("followup_enrollment_events").insert({
          organization_id: f.organizationId,
          enrollment_id: inscricao.id,
          node_id: inscricao.current_node_id,
          event_type: EVENTO_DO_NUMERO_SEM_WHATSAPP,
          payload: { reason: MOTIVO_DO_NUMERO_SEM_WHATSAPP, codigo, message_id: f.messageId, previous_status: inscricao.status },
          idempotency_key: `numero-sem-whatsapp:${inscricao.id}`,
        });
        if (errCancel && (errCancel as { code?: string }).code !== "23505") {
          logger.warn("[falha-do-oficial] evento do encerramento não gravado", {
            organization_id: f.organizationId,
            enrollment_id: inscricao.id,
            error: errCancel.message,
          });
        }
      }
    }

    // 5. O reenvio automático, quando cabe. Agendado, a tarefa espera por ele.
    let notaDoReenvio: string | null = null;
    if (classe === "limite_de_marketing" || classe === "transitoria") {
      // Erro de banco no agendamento NÃO pode engolir o aviso: a chave
      // `falha-oficial:<id>` já foi gravada, e a reentrega cairia em `ja_tratada`.
      // Sem reenvio, segue para a tarefa com o motivo.
      const vinculoDoReenvio = vinculo;
      const contatoDoReenvio = f.contactId;
      const reenvio = await agendarReenvioDoOficial(admin, {
        organizationId: f.organizationId,
        contactId: contatoDoReenvio,
        messageId: f.messageId,
        codigo,
        enrollmentId: vinculoDoReenvio.enrollment_id,
        nodeId: vinculoDoReenvio.node_id,
        versionId: inscricao?.version_id ?? null,
        leadId: inscricao?.lead_id ?? null,
        jobIdDoEnvio: vinculoDoReenvio.job_id,
        anterior,
        agora,
      }).catch((err: unknown) => {
        logger.warn("[falha-do-oficial] agendamento do reenvio falhou", {
          organization_id: f.organizationId,
          message_id: f.messageId,
          error: err instanceof Error ? err.message : String(err),
        });
        return { agendado: false as const, porque: "não foi possível agendar o reenvio." };
      });
      if (reenvio.agendado) {
        logger.info("[falha-do-oficial] reenvio automático agendado", {
          organization_id: f.organizationId,
          enrollment_id: vinculo.enrollment_id,
          message_id: f.messageId,
          codigo,
          motivo: reenvio.decisao?.motivo ?? null,
          tentativa: reenvio.decisao?.tentativa ?? null,
        });
        return "reenvio_agendado";
      }
      notaDoReenvio = reenvio.porque;
    }

    // 6. O alerta visível: a tarefa.
    const { data: msg } = await admin
      .from("messages")
      .select("template_name")
      .eq("organization_id", f.organizationId)
      .eq("id", f.messageId)
      .maybeSingle();
    const texto = textoDoAlerta(classe, {
      codigo,
      tituloDaMeta: f.tituloDaMeta,
      modelo: (msg as { template_name: string | null } | null)?.template_name ?? null,
      telefone: f.telefone,
      notaDoReenvio,
    });
    // Uma tarefa ABERTA por inscrição e classe. No 131049 a régua segue, e o
    // próximo modelo de marketing tende a bater no mesmo limite: sem isto, cada
    // passo empilharia mais uma tarefa igual para o mesmo contato.
    const marcador = marcadorDaTarefa(classe);
    const { data: abertas, error: errAbertas } = await admin
      .from("crm_tasks")
      .select("id")
      .eq("organization_id", f.organizationId)
      .eq("followup_enrollment_id", vinculo.enrollment_id)
      .eq("followup_node_id", marcador)
      .in("status", ["pending", "in_progress"])
      .limit(1);
    if (errAbertas) throw new Error(errAbertas.message);
    if ((abertas ?? []).length > 0) return "tarefa_ja_aberta";

    const leadId = await negocioDaTarefa(admin, f, inscricao);
    const tarefa = await criarTarefa(deps.porta, {
      organizationId: f.organizationId,
      titulo: texto.titulo,
      descricao: texto.descricao,
      venceEmDias: 0,
      prioridade: texto.prioridade,
      leadId,
      contactId: f.contactId,
      origem: `followup:${vinculo.enrollment_id}:falha_oficial`,
      // A tarefa aparece como "Criada por um fluxo de follow-up" e fica presa à
      // inscrição. O "nó" é um marcador da classe (não existe no grafo): é o
      // que a busca acima usa, e nenhuma condição `task_status` o cita.
      sourceKind: ORIGEM_FLUXO_DE_FOLLOWUP,
      followupEnrollmentId: vinculo.enrollment_id,
      followupNodeId: marcador,
      ...(f.requestId ? { requestId: f.requestId } : {}),
    });
    logger.info("[falha-do-oficial] falha de entrega tratada", {
      organization_id: f.organizationId,
      enrollment_id: vinculo.enrollment_id,
      message_id: f.messageId,
      codigo,
      classe,
      tarefa: tarefa.ok ? "criada" : tarefa.codigo,
    });
    if (tarefa.ok) return "tarefa_criada";

    // A tarefa não nasceu: o aviso não pode morrer aqui (a mensagem já está
    // `failed` e a reentrega da Meta não volta a entrar). Vai para a Central.
    logger.error("[falha-do-oficial] tarefa do alerta não criada", {
      organization_id: f.organizationId,
      enrollment_id: vinculo.enrollment_id,
      message_id: f.messageId,
      motivo: tarefa.codigo,
    });
    const { error: errAviso } = await admin.from("agent_inbox_items").insert({
      organization_id: f.organizationId,
      kind: "followup_dead",
      severity: "warn",
      title: "O WhatsApp oficial não entregou uma mensagem do follow-up",
      body: `${texto.descricao} (A tarefa automática não pôde ser criada: ${tarefa.codigo}.)`,
      ref_kind: "followup_enrollment",
      ref_id: vinculo.enrollment_id,
    });
    if (errAviso) {
      logger.error("[falha-do-oficial] aviso na Central também falhou", {
        organization_id: f.organizationId,
        enrollment_id: vinculo.enrollment_id,
        error: errAviso.message,
      });
    }
    return "tarefa_nao_criada";
  } catch (err) {
    logger.error("[falha-do-oficial] tratamento da falha não concluído", {
      organization_id: f.organizationId,
      message_id: f.messageId,
      codigo,
      error: err instanceof Error ? err.message : String(err),
    });
    return "erro";
  }
}
