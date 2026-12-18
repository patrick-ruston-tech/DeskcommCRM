/**
 * Eventos do discador 3C Plus na fonte de captação (fork).
 *
 * O 3C avisa por webhook (Configurações do sistema › Integrações › Criar
 * Webhook) dois eventos: `call-was-connected` (atendeu) e
 * `call-history-was-created` (fim da ligação, já com a TABULAÇÃO, que o 3C
 * chama de "qualificação"). Este módulo é PURO: reconhece o corpo, extrai o que
 * importa e decide, pela tabulação, para qual etapa o negócio vai e qual tarefa
 * nasce. Quem grava é `lib/webhooks/tres-c-evento.ts`.
 *
 * ═══ O formato não é documentado em público ═══
 *
 * O Help Center do 3C lista os eventos, mas não os campos. Os nomes abaixo vêm
 * de integradores (`sid`, `qualification`, `mailing_data`, `status_id`,
 * `hangup_cause`, corpo em `data.callHistory`) e ficam marcados como "a
 * confirmar com um evento real". Por isso a leitura é TOLERANTE: procura cada
 * dado em mais de um lugar e, quando não acha, devolve `null` em vez de
 * inventar. O que decide se um corpo é do 3C é a FORMA (`callHistory`, ou
 * `call` + `mailing`, ou o nome do evento), nunca um campo solto.
 */
import { normalizePhoneBR } from "@/lib/channels/phone-variants";
import { motivoDePerdaSemInteresse } from "@/lib/lgpd/sem-interesse";

export const EVENTO_CONECTOU = "call-was-connected";
export const EVENTO_HISTORICO = "call-history-was-created";
export type EventoDoTresC = typeof EVENTO_CONECTOU | typeof EVENTO_HISTORICO;

/**
 * Só a fonte cujo NOME começa com "3C" trata corpo do 3C. É o opt-in explícito
 * que deixa toda fonte que já existe (Hair, formulários) byte a byte como
 * estava: um corpo com cara de 3C numa fonte que não se chama "3C ..." segue o
 * caminho genérico de sempre.
 */
export function fonteDoTresC(nomeDaFonte: unknown): boolean {
  return typeof nomeDaFonte === "string" && /^\s*3c\b/i.test(nomeDaFonte);
}

type Obj = Record<string, unknown>;

function obj(v: unknown): Obj | null {
  if (v && typeof v === "object" && !Array.isArray(v)) return v as Obj;
  if (typeof v === "string" && v.trim().startsWith("{")) {
    try {
      const p = JSON.parse(v) as unknown;
      return p && typeof p === "object" && !Array.isArray(p) ? (p as Obj) : null;
    } catch {
      return null;
    }
  }
  return null;
}

function texto(v: unknown): string | null {
  if (typeof v === "string" && v.trim()) return v.trim();
  if (typeof v === "number" && Number.isFinite(v)) return String(v);
  return null;
}

function primeiro(...vs: unknown[]): string | null {
  for (const v of vs) {
    const t = texto(v);
    if (t) return t;
  }
  return null;
}

/**
 * Os envelopes conhecidos: o corpo pode vir cru, em `data`, em `body` ou em `body.data`.
 * O webhook real do 3C (09/12) manda o corpo DENTRO de uma chave com o nome do evento:
 * `{"call-history-was-created": {callHistory, hangupCause, qualificationList, ...}}`.
 */
function envelopes(payload: Obj): Obj[] {
  const lista: Obj[] = [payload];
  for (const nome of [EVENTO_HISTORICO, EVENTO_CONECTOU]) {
    const porNome = obj(payload[nome]);
    if (porNome) lista.push(porNome);
  }
  const body = obj(payload.body);
  const data = obj(payload.data);
  if (data) lista.push(data);
  if (body) {
    lista.push(body);
    const bodyData = obj(body.data);
    if (bodyData) lista.push(bodyData);
  }
  return lista;
}

function nomeDoEvento(payload: Obj): string | null {
  for (const nome of [EVENTO_HISTORICO, EVENTO_CONECTOU]) if (obj(payload[nome])) return nome;
  for (const e of envelopes(payload)) {
    const n = primeiro(e.event, e.event_name, e.eventName, e.webhook_event, e.type);
    if (n && /^call-(was-connected|history-was-created)$/.test(n)) return n;
  }
  return null;
}

function historicoDe(payload: Obj): Obj | null {
  for (const e of envelopes(payload)) {
    const h = obj(e.callHistory) ?? obj(e.call_history);
    if (h) return h;
  }
  return null;
}

/** Texto da causa do desligamento (`hangupCause.text`, irmão do `callHistory` no evento real). */
function causaEmTextoDe(payload: Obj): string | null {
  for (const e of envelopes(payload)) {
    const c = obj(e.hangupCause) ?? obj(e.hangup_cause);
    const t = c ? primeiro(c.text, c.name) : null;
    if (t) return t;
  }
  return null;
}

function chamadaDe(payload: Obj): Obj | null {
  for (const e of envelopes(payload)) {
    const c = obj(e.call);
    if (c) return c;
  }
  return null;
}

function mailingDe(payload: Obj, base: Obj | null): Obj | null {
  const candidatos: unknown[] = [];
  if (base) candidatos.push(base.mailing_data, base.mailing, base.mailingData);
  for (const e of envelopes(payload)) candidatos.push(e.mailing_data, e.mailing, e.mailingData);
  for (const c of candidatos) {
    const m = obj(c);
    if (!m) continue;
    // `mailing.data` (socket) guarda as colunas da lista; o resto é o próprio mailing.
    const dados = obj(m.data);
    return dados ? { ...m, ...dados } : m;
  }
  return null;
}

/** O corpo tem a forma de um evento do 3C? */
export function isTresCPayload(payload: unknown): boolean {
  const p = obj(payload);
  if (!p) return false;
  if (nomeDoEvento(p)) return true;
  if (historicoDe(p)) return true;
  const chamada = chamadaDe(p);
  return chamada !== null && mailingDe(p, chamada) !== null;
}

export interface QualificacaoDoTresC {
  id: string | null;
  nome: string | null;
  nota: string | null;
}

export interface EventoLidoDoTresC {
  evento: EventoDoTresC;
  /** Id único da chamada no 3C. Sem ele não há idempotência, e o evento é recusado. */
  chamadaId: string | null;
  /** `cv-<id do CV>`, a coluna `identifier` da lista do 3C. */
  identificador: string | null;
  /** E.164, só para a busca de reserva. */
  telefone: string | null;
  qualificacao: QualificacaoDoTresC;
  statusId: string | null;
  causaDoDesligamento: string | null;
  agente: string | null;
  campanha: string | null;
  /** Id da campanha no 3C (o filtro da fonte aceita id ou nome). */
  campanhaId: string | null;
  /** Data de retorno ou de visita, quando a tabulação a traz. ISO ou "AAAA-MM-DD". */
  dataInformada: string | null;
  /**
   * Endereço da gravação da conversa com o agente, quando o evento o traz. A
   * Biblioteca de Dados do 3C documenta `recording` como URL da API
   * (`https://<empresa>.3c.plus/api/v1/calls/<id>/recording`); `recording_url`
   * e `recordings[]` são lidos por tolerância. NUNCA vai para log.
   */
  gravacao: string | null;
  /** `recorded` do 3C: `false` = a ligação não foi gravada (configuração da empresa). */
  gravada: boolean | null;
  /**
   * Segundos de conversa (`speaking_time`, ou `speaking_with_agent_time`). É o
   * que a ligação gravada no negócio mostra como duração (fork 8004).
   */
  falouS: number | null;
  /** Quando a ligação começou (`call_date`, ISO). */
  ligouEm: string | null;
}

/**
 * Lê o evento. Devolve `null` se o corpo não é do 3C.
 *
 * Campos a confirmar com evento real: `sid`/`id`/`call_id`/`telephony_id`
 * (id da chamada), `mailing_data.identifier`, `number`/`phone`,
 * `qualification{id,name,note}` ou `qualification_name`, `status_id`,
 * `hangup_cause`, `agent`, `campaign`, `schedule`/`scheduled_to`.
 */
export function lerEventoDoTresC(payload: unknown): EventoLidoDoTresC | null {
  const p = obj(payload);
  if (!p || !isTresCPayload(p)) return null;
  const historico = historicoDe(p);
  const chamada = chamadaDe(p);
  const nome = nomeDoEvento(p);
  const evento: EventoDoTresC =
    nome === EVENTO_CONECTOU || nome === EVENTO_HISTORICO
      ? nome
      : historico
        ? EVENTO_HISTORICO
        : EVENTO_CONECTOU;
  const base = historico ?? chamada ?? p;
  const mailing = mailingDe(p, base);

  const q = obj(base.qualification);
  const qualificacao: QualificacaoDoTresC = {
    id: primeiro(q?.id, base.qualification_id),
    nome: primeiro(q?.name, q?.nome, base.qualification_name, typeof base.qualification === "string" ? base.qualification : null),
    nota: primeiro(q?.note, q?.observation, base.qualification_note, base.note),
  };

  const agente = obj(base.agent) ?? obj(p.agent);
  const campanha = obj(base.campaign) ?? obj(p.campaign);
  const telefoneCru = primeiro(
    base.number,
    base.phone,
    base.phone_number,
    mailing?.phone,
    mailing?.areacodephone,
    mailing?.number,
  );

  return {
    evento,
    chamadaId: primeiro(base.sid, base.call_id, base.id, base._id, base.telephony_id),
    identificador: primeiro(mailing?.identifier, base.identifier, p.identifier),
    telefone: telefoneCru ? normalizePhoneBR(telefoneCru) : null,
    qualificacao,
    statusId: primeiro(base.status_id, base.status),
    causaDoDesligamento: primeiro(causaEmTextoDe(p), base.hangup_cause, base.hangupCause),
    agente: primeiro(agente?.name, agente?.id, base.agent_name, base.agent_id),
    campanha: primeiro(campanha?.name, campanha?.id, base.campaign_name, base.campaign_id),
    campanhaId: primeiro(campanha?.id, base.campaign_id),
    dataInformada: primeiro(
      q?.schedule,
      q?.scheduled_to,
      base.schedule,
      base.scheduled_to,
      base.schedule_date,
      base.callback_date,
      base.return_date,
    ),
    gravacao: urlDaGravacao(base),
    gravada:
      typeof base.recorded === "boolean"
        ? base.recorded
        : base.recorded === "true"
          ? true
          : base.recorded === "false"
            ? false
            : null,
    falouS: segundos(base.speaking_time ?? base.speaking_with_agent_time),
    ligouEm: primeiro(base.call_date, base.created_at),
  };
}

function segundos(v: unknown): number | null {
  const n = typeof v === "number" ? v : typeof v === "string" && v.trim() ? Number(v) : NaN;
  return Number.isFinite(n) && n >= 0 ? Math.round(n) : null;
}

function urlDaGravacao(base: Obj): string | null {
  const candidatos: unknown[] = [base.recording, base.recording_url, base.recordingUrl];
  if (Array.isArray(base.recordings)) {
    for (const r of base.recordings) candidatos.push(typeof r === "string" ? r : obj(r)?.url);
  }
  for (const c of candidatos) {
    const t = texto(c);
    if (t && /^https:\/\//i.test(t)) return t;
  }
  return null;
}

// ─── A decisão por tabulação ────────────────────────────────────────────────

/**
 * As categorias de desfecho. `conectou` diz se houve conversa com o lead.
 *
 * - `visita_agendada`: Visita Agendada + tarefa de confirmar a visita.
 * - `retorno`: o lead pediu retorno; Em Atendimento + tarefa na data dita.
 * - `em_atendimento`: conectou, BANT incompleto (ou 3 de 4, que vai ao
 *   Gabriel); Em Atendimento + retorno em 1 dia útil.
 * - `sem_interesse`: Perdido, sem tarefa.
 * - `nao_atendeu`: não atendeu, caixa postal, ocupado, falha; vai para
 *   "1ª a 5ª Tentativa" sem tarefa (o próprio discador volta a ligar).
 * - `numero_invalido`: fica onde está, sem tarefa; só registro.
 * - `nao_mapeada`: tabulação que este mapa não conhece; só registro.
 */
export type CategoriaDaTabulacao =
  | "visita_agendada"
  | "retorno"
  | "em_atendimento"
  | "sem_interesse"
  | "nao_atendeu"
  | "numero_invalido"
  | "nao_mapeada";

export const CONECTOU: Record<CategoriaDaTabulacao, boolean> = {
  visita_agendada: true,
  retorno: true,
  em_atendimento: true,
  sem_interesse: true,
  nao_atendeu: false,
  numero_invalido: false,
  nao_mapeada: false,
};

/** A etapa de destino, pelo NOME (as etapas do funil espelham o CV). */
export const ETAPA_DA_CATEGORIA: Record<CategoriaDaTabulacao, string | null> = {
  visita_agendada: "Visita Agendada",
  retorno: "Em Atendimento",
  em_atendimento: "Em Atendimento",
  sem_interesse: "Perdido",
  nao_atendeu: "1ª a 5ª Tentativa",
  numero_invalido: null,
  nao_mapeada: null,
};

/**
 * O mapa de etapas da FONTE (`field_map.etapas`, `{ categoria: nome da etapa }`)
 * sobrepõe `ETAPA_DA_CATEGORIA` categoria a categoria. Existe porque os nomes
 * padrão espelham o funil do CV, e o funil de cada organização tem os seus:
 * na Macro, "1ª a 5ª Tentativa" não existe (é "Em contato"), e 48 ligações de
 * 18/12 caíram em erro por isso. `null` explícito = não move nessa categoria.
 */
export function etapasDoFieldMap(fieldMap: unknown): Partial<Record<CategoriaDaTabulacao, string | null>> | null {
  const mapa = obj(fieldMap)?.etapas;
  const m = obj(mapa);
  if (!m) return null;
  const out: Partial<Record<CategoriaDaTabulacao, string | null>> = {};
  for (const cat of Object.keys(ETAPA_DA_CATEGORIA) as CategoriaDaTabulacao[]) {
    if (!(cat in m)) continue;
    const v = m[cat];
    out[cat] = v === null ? null : texto(v);
  }
  return Object.keys(out).length > 0 ? out : null;
}

/**
 * LIGAÇÃO FORA DO FILTRO QUE AINDA ASSIM É DESTA ORGANIZAÇÃO (fork 8004).
 *
 * O webhook do 3C é da EMPRESA do 3C inteira (vários clientes), por isso o
 * filtro de campanha. Mas a SDR desta organização também disca pela campanha
 * "MANUAL", que é de todo mundo. `field_map.registrar_ligacoes` diz quais
 * dessas ligações ficam REGISTRADAS no negócio (só registro: não move etapa,
 * não cria tarefa): campanha na lista E agente na lista. Lista ausente = não
 * restringe por ela; as duas ausentes = nada é registrado.
 */
export interface RegraDeRegistro {
  campanhas: string[] | null;
  agentes: string[] | null;
}
export function regraDeRegistroDoFieldMap(fieldMap: unknown): RegraDeRegistro | null {
  const r = obj(obj(fieldMap)?.registrar_ligacoes);
  if (!r) return null;
  const lista = (v: unknown) => {
    if (!Array.isArray(v)) return null;
    const l = v.map((x) => texto(x)).filter((x): x is string => !!x);
    return l.length > 0 ? l : null;
  };
  const regra = { campanhas: lista(r.campanhas), agentes: lista(r.agentes) };
  // A lista de agentes é OBRIGATÓRIA: campanha como "MANUAL" é comum a todos os
  // clientes da conta 3C, e sem o agente uma ligação de outro cliente para um
  // número que exista aqui entraria nesta organização.
  return regra.agentes ? regra : null;
}
export function registrarForaDoFiltro(
  lido: Pick<EventoLidoDoTresC, "campanha" | "campanhaId" | "agente">,
  regra: RegraDeRegistro | null | undefined,
): boolean {
  if (!regra || !regra.agentes) return false;
  const tem = (lista: string[] | null, valores: (string | null)[]) =>
    !lista || valores.some((v) => !!v && lista.some((x) => normalizarRotulo(x) === normalizarRotulo(v)));
  return tem(regra.campanhas, [lido.campanhaId, lido.campanha]) && tem(regra.agentes, [lido.agente]);
}

/** A etapa de destino da categoria: a da fonte, se ela definiu; senão o padrão. */
export function etapaDaCategoria(
  categoria: CategoriaDaTabulacao,
  daFonte: Partial<Record<CategoriaDaTabulacao, string | null>> | null | undefined,
): string | null {
  if (daFonte && categoria in daFonte) return daFonte[categoria] ?? null;
  return ETAPA_DA_CATEGORIA[categoria];
}

/**
 * A ligação conta como ATENDIDA no negócio? Pela tabulação, quando ela diz que
 * conectou; sem tabulação (ligação manual do 3C quase sempre vem sem), por
 * 20 s ou mais de conversa — caixa postal e "alô?" ficam abaixo disso.
 */
export const FALA_MINIMA_DE_ATENDIDA_S = 20;
export function ligacaoAtendida(categoria: CategoriaDaTabulacao, falouS: number | null): boolean {
  if (CONECTOU[categoria]) return true;
  if (categoria === "nao_atendeu" || categoria === "numero_invalido") return false;
  return (falouS ?? 0) >= FALA_MINIMA_DE_ATENDIDA_S;
}

export function normalizarRotulo(t: string): string {
  return t
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

/**
 * As tabulações esperadas, por palavra-chave (sem acento e sem caixa). A ordem
 * importa: "visita agendada" antes de "agendad" (retorno), "não atendeu"
 * antes de "atendeu". Os códigos curtos são os do guia SDR v2 (AT, NA, RT, VA,
 * SI, NI, QG). A lista real da campanha "Macro · Tabatinga retomada" está A
 * CONFIRMAR no 3C.
 */
const REGRAS: ReadonlyArray<readonly [RegExp, CategoriaDaTabulacao]> = [
  // "Não qualificada" (tabulação de sistema do 3C, id -2) NÃO é "conectou, BANT
  // incompleto": sem esta regra o "qualificad" do em_atendimento a pegava e
  // criava a tarefa "Completar o BANT". Fica só registro.
  [/nao qualificad|desqualificad/, "nao_mapeada"],
  [/^(ni)$|numero (invalido|errado|inexistente|nao existe)|nao existe|telefone (invalido|errado)|engano/, "numero_invalido"],
  [/^(va)$|visita|agend\w* (visita|plantao|loja)/, "visita_agendada"],
  [/^(si)$|sem interesse|nao tem interesse|desinteress|nao quer|ja comprou|tirar da lista|remover da lista|nao ligar/, "sem_interesse"],
  [/^(na)$|nao atend|nao conect|desconect|sem conex|caixa postal|secretaria eletronica|ocupado|sem resposta|nao responde|chamada (perdida|falhou)|falha|desligou|mudo|ninguem atendeu|limite de tempo excedido|abandon|\bamd\b/, "nao_atendeu"],
  [/^(rt)$|retorn|ligar (depois|mais tarde|outro dia|amanha)|pediu (contato|retorno)|callback|reagend|agendamento|agendad/, "retorno"],
  [/^(qg|at)$|bant|qualificad|interessad|atendeu|conversou|em atendimento|conect|contato (efetivo|realizado)|passar|gabriel/, "em_atendimento"],
];

/**
 * Status do 3C quando não há tabulação. [A CONFIRMAR com evento real]: os
 * números de `status_id` não estão publicados; usa-se a causa do desligamento
 * e palavras do próprio status.
 */
const STATUS_SEM_CONEXAO = /not.?answer|no.?answer|busy|failed|abandon|\bamd\b|voicemail|cancel|nao atend|ocupado|caixa|unallocated|unassigned|barred|rejected|unavailable/;

export function categoriaDaTabulacao(lido: Pick<EventoLidoDoTresC, "qualificacao" | "statusId" | "causaDoDesligamento">): CategoriaDaTabulacao {
  const nome = lido.qualificacao.nome ? normalizarRotulo(lido.qualificacao.nome) : "";
  if (nome) {
    for (const [regra, categoria] of REGRAS) if (regra.test(nome)) return categoria;
    return "nao_mapeada";
  }
  const status = normalizarRotulo(`${lido.statusId ?? ""} ${lido.causaDoDesligamento ?? ""}`);
  if (status && STATUS_SEM_CONEXAO.test(status)) return "nao_atendeu";
  return "nao_mapeada";
}

/**
 * Filtro de campanha da fonte (`field_map.campanhas`, id ou nome). O webhook do
 * 3C é da EMPRESA inteira: sem este filtro, ligações de outras campanhas
 * casariam pelo telefone com negócios desta fonte. Lista vazia ou ausente = sem filtro.
 */
export function campanhasDoFieldMap(fieldMap: unknown): string[] | null {
  const lista = obj(fieldMap)?.campanhas;
  if (!Array.isArray(lista)) return null;
  const limpas = lista.map((c) => texto(c)).filter((c): c is string => !!c);
  return limpas.length > 0 ? limpas : null;
}

export function campanhaPermitida(lido: Pick<EventoLidoDoTresC, "campanha" | "campanhaId">, filtro: string[] | null): boolean {
  if (!filtro || filtro.length === 0) return true;
  const aceitas = new Set(filtro.map((c) => normalizarRotulo(c)));
  return [lido.campanhaId, lido.campanha].some((v) => !!v && aceitas.has(normalizarRotulo(v)));
}

// ─── A tarefa ───────────────────────────────────────────────────────────────

/** Fuso da operação (Macro, SP). Sem horário de verão desde 2019: UTC−3 fixo. */
const OFFSET_SP_HORAS = 3;
const HORA_PADRAO_SP = 10;

function diaUtilSeguinte(base: Date): Date {
  // Trabalha no "relógio de SP": desloca, anda os dias, volta.
  const sp = new Date(base.getTime() - OFFSET_SP_HORAS * 3_600_000);
  sp.setUTCDate(sp.getUTCDate() + 1);
  while (sp.getUTCDay() === 0 || sp.getUTCDay() === 6) sp.setUTCDate(sp.getUTCDate() + 1);
  return new Date(Date.UTC(sp.getUTCFullYear(), sp.getUTCMonth(), sp.getUTCDate(), HORA_PADRAO_SP + OFFSET_SP_HORAS));
}

/** "AAAA-MM-DD" vira 10h de SP; data e hora completas valem como vieram. */
function lerData(v: string | null): Date | null {
  if (!v) return null;
  const soDia = /^(\d{4})-(\d{2})-(\d{2})$/.exec(v.trim());
  if (soDia) {
    return new Date(Date.UTC(+soDia[1]!, +soDia[2]! - 1, +soDia[3]!, HORA_PADRAO_SP + OFFSET_SP_HORAS));
  }
  const br = /^(\d{2})\/(\d{2})\/(\d{4})(?:\s+(\d{2}):(\d{2}))?$/.exec(v.trim());
  if (br) {
    const hora = br[4] !== undefined ? +br[4] : HORA_PADRAO_SP;
    const min = br[5] !== undefined ? +br[5] : 0;
    return new Date(Date.UTC(+br[3]!, +br[2]! - 1, +br[1]!, hora + OFFSET_SP_HORAS, min));
  }
  const t = Date.parse(v);
  return Number.isNaN(t) ? null : new Date(t);
}

export interface TarefaDoTresC {
  titulo: string;
  descricao: string;
  venceEm: string;
  prioridade: "medium" | "high";
}

/** O marcador que torna a tarefa idempotente: a mesma chamada não cria duas. */
export function marcadorDaChamada(chamadaId: string): string {
  return `[3C ${chamadaId}]`;
}

/**
 * A tarefa da SDR para a categoria, ou `null` quando não há próximo passo
 * dela (perdido, não atendeu, número inválido, tabulação não mapeada).
 *
 * `{{contact.name}}` é interpolado por `criarTarefaInterna`.
 */
export function tarefaDaCategoria(
  categoria: CategoriaDaTabulacao,
  lido: Pick<EventoLidoDoTresC, "chamadaId" | "qualificacao" | "dataInformada">,
  agora: Date,
): TarefaDoTresC | null {
  const marcador = marcadorDaChamada(lido.chamadaId ?? "sem-id");
  const tabulacao = lido.qualificacao.nome ?? "sem tabulação";
  const nota = lido.qualificacao.nota ? `\nNota da ligação: ${lido.qualificacao.nota}` : "";
  const informada = lerData(lido.dataInformada);
  const descricaoBase = `Tabulação no 3C: ${tabulacao}.${nota}\n${marcador}`;
  switch (categoria) {
    case "visita_agendada": {
      // Confirmar na véspera da visita; sem a data da visita, no próximo dia útil.
      let vence = informada ? new Date(informada.getTime() - 86_400_000) : diaUtilSeguinte(agora);
      if (vence.getTime() <= agora.getTime()) vence = new Date(agora.getTime() + 3_600_000);
      return {
        titulo: "Confirmar a visita de {{contact.name}} (WhatsApp com a localização)",
        descricao: `Visita agendada na ligação. Mande a localização do plantão e confirme na véspera.${informada ? "" : " A data da visita não veio do 3C: confira na nota."}\n${descricaoBase}`,
        venceEm: vence.toISOString(),
        prioridade: "high",
      };
    }
    case "retorno": {
      const vence = informada && informada.getTime() > agora.getTime() ? informada : diaUtilSeguinte(agora);
      return {
        titulo: "Retornar a ligação para {{contact.name}}",
        descricao: `O lead pediu retorno${informada ? "" : " (sem data no 3C: ficou para o próximo dia útil)"}.\n${descricaoBase}`,
        venceEm: vence.toISOString(),
        prioridade: "medium",
      };
    }
    case "em_atendimento":
      return {
        titulo: "Completar o BANT de {{contact.name}} e convidar para a visita",
        descricao: `Conectou, mas o BANT ficou incompleto. Retome a conversa (com 3 de 4, fale com o Gabriel antes).\n${descricaoBase}`,
        venceEm: diaUtilSeguinte(agora).toISOString(),
        prioridade: "medium",
      };
    default:
      return null;
  }
}

/** O motivo de perda gravado no `sem_interesse` (vocabulário canônico do funil). */
export const MOTIVO_DA_PERDA_DO_TRES_C = "other";

/**
 * O motivo de perda de uma categoria: no `sem_interesse`, o rótulo de "sem
 * interesse" do próprio funil (o mesmo helper do fluxo LGPD); sem esse rótulo,
 * ou nas demais categorias, o canônico "other".
 */
export function motivoDaPerdaDoTresC(categoria: CategoriaDaTabulacao, settingsDoFunil: unknown): string {
  return categoria === "sem_interesse" ? motivoDePerdaSemInteresse(settingsDoFunil) : MOTIVO_DA_PERDA_DO_TRES_C;
}
