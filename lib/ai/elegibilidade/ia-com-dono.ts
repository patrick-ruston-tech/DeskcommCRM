/**
 * O MODO "IA COM O DONO" — a IA responde uma conversa que já tem atendente,
 * sem soltar o dono (#3967, fatia 1).
 *
 * ─── O que existe hoje, e o que dói ────────────────────────────────────────
 *
 * `conversations.assignee_kind = 'user'` é VETO ABSOLUTO no gate de
 * elegibilidade (`lib/ai/elegibilidade/gate.ts` → `conversa_de_humano`). Não é
 * bug: desde a 0032, dono humano significa "o automático saiu desta conversa".
 * O problema é que o único caminho de volta é `devolverAtendimentoAoAgente`
 * (`lib/escalacao/retomada.ts`), que faz `release` do dono: a conversa sai da
 * fila do atendente, sai da carteira dele e, numa org com rodízio, volta para a
 * distribuição — quem estava acompanhando o cliente perde o acompanhamento
 * justamente quando quer usar a IA como apoio.
 *
 * ─── O estado é EXPLÍCITO, por conversa, e mora em `conversations.metadata` ─
 *
 * `ai_com_dono: true` dentro do jsonb que a linha já tem. As razões:
 *
 *   1. NÃO é `assignee_kind = 'ai'`. O CHECK `conversations_assignee_kind_
 *      coherence` (baseline, migration 0032) proíbe `'ai'` com dono preenchido,
 *      e afrouxá-lo mudaria o significado de "quem manda" em toda a base — o
 *      mesmo motivo pelo qual a issue foi recortada em fatias.
 *   2. NÃO é coluna nova. `conversations.metadata` já é o lar de marcas por
 *      conversa lidas defensivamente (`handoff_tecnico`, `devolucao_ao_rodizio`)
 *      e já viaja no payload do Inbox (`SELECT_COLS` da rota, `Conversation` em
 *      `lib/types/messaging.ts`) — o controle aparece sem inventar leitura nova
 *      e sem migration, com o CHECK intacto.
 *   3. NÃO é `bot_silenced_until`. Silêncio é a trava de "o automático está
 *      pausado"; usá-lo para dizer "pode responder" inverteria o sentido da
 *      coluna que três guards leem (`isLeadInHandoff`, worker, `before-send`).
 *
 * ─── Uma régua, dois consumidores ──────────────────────────────────────────
 *
 * `donoHumanoVetaIA` é a MESMA função no gate puro (que o drain, o turno, o
 * worker legado e o handoff consultam via os dois transportes) e no worker
 * pré-engine, que tem a sua própria guarda local. Duas cópias da regra
 * divergiriam na primeira vez que alguém acrescentasse um caso — e o caso aqui é
 * sutil: o modo só vale quando EXISTE dono humano, e nunca fura as outras
 * travas (contato travado, opt-out, silêncio, contato interno, organização,
 * canal).
 *
 * A leitura trata lixo como ausência: `metadata` é jsonb escrito por vários
 * módulos, e o custo de errar para "não havia modo" é a conversa ficar calada —
 * recuperável num clique —, enquanto o de errar para "havia" é a IA falar por
 * cima de uma pessoa sem ninguém ter pedido.
 */

/** Chave dentro de `conversations.metadata`. */
export const CHAVE_DA_IA_COM_DONO = "ai_com_dono";

/**
 * O modo está ligado? Só o booleano `true` liga — `"true"`, `1`, `"sim"` e
 * qualquer outra coisa são ausência, pela mesma régua de `force_human`.
 */
export function lerModoIaComDono(metadata: unknown): boolean {
  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) return false;
  return (metadata as Record<string, unknown>)[CHAVE_DA_IA_COM_DONO] === true;
}

/**
 * O metadata NOVO, com o modo ligado ou desligado. Preserva todo o resto do
 * jsonb: `handoff_tecnico`, `devolucao_ao_rodizio` e o que mais mora ali não
 * podem ser apagados por um interruptor.
 *
 * Desligar REMOVE a chave em vez de gravá-la como `false`: o estado de quem
 * nunca ligou o modo volta a ser byte a byte o de hoje, e um `false` explícito
 * faria a linha parecer "configurada para não" quando ninguém configurou nada.
 */
export function metadataComModoIaComDono(
  metadata: unknown,
  ligado: boolean,
  opcoes: { agora?: Date; donoUserId?: string | null } = {},
): Record<string, unknown> {
  const base =
    metadata && typeof metadata === "object" && !Array.isArray(metadata)
      ? { ...(metadata as Record<string, unknown>) }
      : {};
  // Uma pessoa mexeu no interruptor: o modo deixa de ser "da regra" (8011).
  // Ligar à mão tira a marca automática e a recusa — a presença não pausa mais
  // esta conversa. Desligar à mão, quando há relógio (`agora`), grava a recusa
  // explícita: a regra não religa o que alguém desligou.
  delete base[CHAVE_DA_IA_COM_DONO_AUTOMATICA];
  if (ligado) {
    delete base[CHAVE_DA_RECUSA_DA_IA_COM_DONO];
    return { ...base, [CHAVE_DA_IA_COM_DONO]: true };
  }
  delete base[CHAVE_DA_IA_COM_DONO];
  // A recusa é DO DONO de agora: depois que a conversa muda de mãos, ela não
  // vale para o novo dono (a regra de presença lê `dono_user_id`).
  if (opcoes.agora) {
    base[CHAVE_DA_RECUSA_DA_IA_COM_DONO] = {
      em: opcoes.agora.toISOString(),
      dono_user_id: opcoes.donoUserId ?? null,
    };
  }
  return base;
}

/**
 * O modo está ligado E existe um dono para proteger.
 *
 * É esta a condição que os caminhos destrutivos consultam (devolução ao agente,
 * devolução ao rodízio, `pending` de fila no handoff): com o modo ligado mas SEM
 * dono, não há nada a preservar — a conversa é uma conversa normal, e segurá-la
 * aqui só a prenderia para fora do rodízio.
 */
export function modoProtegeODono(e: {
  metadata: unknown;
  assignedToUserId: string | null;
}): boolean {
  // Modo ligado PELA REGRA de presença (8011) só protege enquanto está ativo:
  // pausado (o dono voltou) ou de outro dono, a conversa segue a régua normal de
  // devolução — senão a primeira ausência travaria a devolução para sempre.
  return (e.assignedToUserId ?? null) !== null && iaComDonoAtiva(e.metadata, e.assignedToUserId);
}

/**
 * A REGRA: o dono humano veta a IA?
 *
 * `true` (veta) em tudo que é hoje, exceto quando o modo está ligado NESTA
 * conversa E existe de fato um dono humano. Ligar o modo numa conversa sem dono
 * não autoriza nada — ali não há veto de dono para desligar, e o resto da régua
 * do canal continua decidindo sozinho.
 */
export function donoHumanoVetaIA(e: { assigneeKind: string | null; iaComDono: boolean }): boolean {
  return e.assigneeKind === "user" && !e.iaComDono;
}

/*
 * ─── O modo ligado PELA REGRA de presença (migration 8011) ──────────────────
 *
 * `metadata.ia_com_dono_auto` marca a conversa em que quem ligou o modo foi a
 * regra "IA com o dono quando o dono sai" (`lib/atendimento/ia-com-dono-ausente.ts`),
 * e não uma pessoa. Com `pausado_em`, o dono voltou: o gate veta turno NOVO.
 * O guarda de envio (`iaVetadaNoEnvio`) continua lendo só `lerModoIaComDono`,
 * de propósito — o turno que já está saindo termina.
 *
 * `metadata.ia_com_dono_recusado_em` é a recusa explícita (o interruptor da
 * tela desligado por alguém): a regra não religa aquela conversa.
 */

/** Chave da marca do modo automático em `conversations.metadata`. */
export const CHAVE_DA_IA_COM_DONO_AUTOMATICA = "ia_com_dono_auto";

/** Chave da recusa explícita em `conversations.metadata`. */
export const CHAVE_DA_RECUSA_DA_IA_COM_DONO = "ia_com_dono_recusado_em";

export interface MarcaDoModoAutomatico {
  donoUserId: string | null;
  pausado: boolean;
}

/** A marca do modo automático, lida sem confiar na forma. `null` = não há marca. */
export function lerModoAutomatico(metadata: unknown): MarcaDoModoAutomatico | null {
  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) return null;
  const bruto = (metadata as Record<string, unknown>)[CHAVE_DA_IA_COM_DONO_AUTOMATICA];
  if (!bruto || typeof bruto !== "object" || Array.isArray(bruto)) return null;
  const m = bruto as Record<string, unknown>;
  return {
    donoUserId: typeof m.dono_user_id === "string" ? m.dono_user_id : null,
    pausado: m.pausado_em !== undefined && m.pausado_em !== null,
  };
}

/**
 * O modo "IA com o dono" está ATIVO para turno novo?
 *
 * Ligado à mão: o mesmo de `lerModoIaComDono`. Ligado pela regra: só enquanto
 * não está pausado E o dono da marca ainda é o dono da conversa. Quem não sabe
 * o dono (`assignedToUserId === undefined`) recebe o modo automático como
 * pausado — falha FECHADA: a IA não fala por cima de ninguém por falta de leitura.
 */
export function iaComDonoAtiva(metadata: unknown, assignedToUserId?: string | null): boolean {
  if (!lerModoIaComDono(metadata)) return false;
  const auto = lerModoAutomatico(metadata);
  if (auto === null) return true;
  if (auto.pausado) return false;
  if (assignedToUserId === undefined) return false;
  return auto.donoUserId !== null && auto.donoUserId === assignedToUserId;
}

/**
 * O canal em TESTE (pre_go_live) aceita a IA com o dono AUTOMÁTICA sem a lista
 * de testadores? (opção "C" da Macro, 18/12)
 *
 * A lista de teste é por NÚMERO e libera a IA em qualquer conversa sem dono
 * humano — inclusive a que reabre sem dono, a transferida e a devolvida. Para
 * a regra de presença valer num canal ainda fechado ao público sem abrir o
 * número para tudo isso, a organização liga
 * `settings.atendimento.ia_com_dono_ausente.libera_canal_em_teste = true`: aí o
 * modo automático ATIVO (dono ausente, marca do dono atual, sem pausa) conta
 * como autorização positiva NAQUELA conversa e só nela. Saiu das mãos do dono,
 * pausou ou a regra desligou: volta a valer só a lista.
 *
 * Lido aqui (pura, sem dependência) e não em `lib/atendimento/ia-com-dono-ausente`
 * porque o gate não pode importar logger nem roteamento.
 */
export function regraLiberaCanalEmTeste(orgSettings: unknown): boolean {
  if (!orgSettings || typeof orgSettings !== "object" || Array.isArray(orgSettings)) return false;
  const at = (orgSettings as Record<string, unknown>).atendimento;
  if (!at || typeof at !== "object" || Array.isArray(at)) return false;
  const c = (at as Record<string, unknown>).ia_com_dono_ausente;
  if (!c || typeof c !== "object" || Array.isArray(c)) return false;
  const cfg = c as Record<string, unknown>;
  return cfg.ativo === true && cfg.libera_canal_em_teste === true;
}

/** O modo automático está ATIVO nesta conversa (não só ligado à mão)? */
export function modoAutomaticoAtivo(metadata: unknown, assignedToUserId?: string | null): boolean {
  return lerModoAutomatico(metadata) !== null && iaComDonoAtiva(metadata, assignedToUserId);
}

/**
 * A marca automática é do dono atual (pausada ou não)? Pré-filtro barato do
 * sink: só então vale ler a configuração da organização.
 */
export function modoAutomaticoDoDonoAtual(metadata: unknown, assignedToUserId: string | null | undefined): boolean {
  if (!lerModoIaComDono(metadata)) return false;
  const auto = lerModoAutomatico(metadata);
  return auto !== null && auto.donoUserId !== null && auto.donoUserId === (assignedToUserId ?? null);
}

/** Tolerância da pausa NO ENVIO: o turno que já estava saindo quando o dono voltou termina. */
export const TOLERANCIA_DA_PAUSA_NO_ENVIO_MS = 5 * 60 * 1000;

/**
 * No ENVIO (o sink do pre_go_live em `app/api/v1/messages/_handler.ts` e o
 * resgate do watchdog): esta mensagem DA IA pode sair num canal em teste fora
 * da lista, pela regra de presença?
 *
 *   - só fala da IA (`ehIa`): automação, mensagem agendada e integração seguem
 *     barradas pela lista — a exceção é da resposta da IA, não do número;
 *   - só com a marca automática DO DONO ATUAL e a organização com
 *     `libera_canal_em_teste`;
 *   - pausada (o dono voltou): só nos primeiros minutos, para o turno que já
 *     estava saindo terminar. Turno NOVO quem barra é o gate.
 */
export function envioDaIaLiberadoNoCanalEmTeste(e: {
  ehIa: boolean;
  /** Status da conversa: só `claimed`. A pesquisa de satisfação do encerramento sai como `ai_agent`. */
  status: string | null | undefined;
  assigneeKind: string | null | undefined;
  assignedToUserId: string | null | undefined;
  metadata: unknown;
  orgSettings: unknown;
  agora: Date;
}): boolean {
  if (!e.ehIa || e.status !== "claimed" || e.assigneeKind !== "user") return false;
  if (!regraLiberaCanalEmTeste(e.orgSettings)) return false;
  if (!modoAutomaticoDoDonoAtual(e.metadata, e.assignedToUserId)) return false;
  if (!lerModoAutomatico(e.metadata)?.pausado) return true;
  const bruto = (e.metadata as Record<string, Record<string, unknown>>)[CHAVE_DA_IA_COM_DONO_AUTOMATICA]?.pausado_em;
  const pausadoEm = typeof bruto === "string" ? new Date(bruto).getTime() : NaN;
  if (Number.isNaN(pausadoEm)) return false;
  return e.agora.getTime() - pausadoEm <= TOLERANCIA_DA_PAUSA_NO_ENVIO_MS;
}
