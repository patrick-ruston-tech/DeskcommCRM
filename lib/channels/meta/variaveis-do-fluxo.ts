/**
 * AS VARIÁVEIS DE UM MODELO APROVADO, QUANDO QUEM ENVIA É UM FLUXO.
 *
 * ─── O buraco ───────────────────────────────────────────────────────────────
 *
 * O passo "modelo de mensagem" de um fluxo só mandava modelo SEM variável: o
 * motor não tinha de onde tirar o valor de `{{1}}` e recusava o passo. Para uma
 * loja, isso obrigava a um modelo por produto ("Recebemos seu pedido del
 * Cafeteira…", "…da Lavadora…") e a um ramo do fluxo por modelo — com dez produtos,
 * dez aprovações na plataforma e dez ramos. O dado que faltava já estava no
 * CRM: o nome do contato e os campos do negócio (o produto, o preço, a cidade
 * que o formulário mandou).
 *
 * ─── O contrato ─────────────────────────────────────────────────────────────
 *
 * O passo guarda, por variável (`slotKey`: `"1"`, `"2"` no corpo; `"header:1"`
 * no cabeçalho), DE ONDE sai o valor — nunca o valor. Quem resolve é o envio,
 * na hora de mandar: um passo que sai três horas depois usa o dado de agora.
 *
 * ─── O que não sai ──────────────────────────────────────────────────────────
 *
 * Variável sem origem configurada, ou cuja origem está vazia neste contato, NÃO
 * vira parâmetro em branco: o passo é recusado com o motivo, como já era com
 * qualquer variável. Mandar `Olá !` ou o marcador cru ao cliente é pior do que
 * não mandar. Sufixo de link de botão também é recusado: contato e negócio não
 * têm de onde tirá-lo.
 *
 * ─── O cabeçalho de mídia (imagem, vídeo, documento) ────────────────────────
 *
 * Contato e negócio não têm imagem, mas o MODELO tem: a plataforma só aprova
 * cabeçalho de mídia com um exemplo, e o espelho do canal guarda o link dele em
 * `example.header_handle`. É esse arquivo que o fluxo manda
 * (`midiaDoCabecalhoDoModelo`): a régua usa o D3 com foto já aprovado, sem um
 * campo novo no passo. O link vem da CDN da plataforma e é assinado, com prazo
 * no parâmetro `oe` (cerca de 30 dias). Link de storage assinado traz o prazo no
 * `exp` do `token`. Link vencido ou ausente RECUSA o passo com o motivo, nunca
 * sai pela metade. Quando a recusa é `renovavel`, o worker ressincroniza o
 * espelho da conta (`renovarEspelhoDosModelos`), que traz um link novo, e lê de
 * novo; só se nem assim houver link o passo é pulado. O botão "Sincronizar com a
 * Meta" na tela de modelos do canal faz a mesma renovação à mão.
 *
 * Puro e sem I/O: o editor, o motor e o worker importam daqui.
 */
import { z } from "zod";

import { resolverVariaveis } from "@/lib/variaveis/resolvedor";

import { slotKey } from "./build-components";
import type { ParamSlot, TemplateContract } from "./template-contract";

/** De onde sai o valor de UMA variável. */
export const fonteDeVariavelSchema = z.discriminatedUnion("kind", [
  /** O nome do contato como a tela mostra (nunca um identificador técnico). */
  z.strictObject({ kind: z.literal("contact_name") }),
  /** Só a primeira palavra do nome — "Olá Maria!" em vez de "Olá Maria José Pereira!". */
  z.strictObject({ kind: z.literal("contact_first_name") }),
  /** Um campo do negócio mais recente do contato (`crm_leads.custom_fields[key]`). */
  z.strictObject({
    kind: z.literal("lead_custom"),
    key: z
      .string()
      .min(1)
      .max(60)
      .regex(/^[a-z][a-z0-9_]*$/i, "Use letras, números e underscore"),
  }),
  /**
   * #3687 — um nome do CATÁLOGO, resolvido pelo MESMO resolvedor das telas
   * (`lib/variaveis/resolvedor.ts`). É ADITIVA: as três origens acima continuam
   * válidas e resolvem exatamente como antes (o mapa posicional gravado não
   * muda); esta é a forma nova que o editor oferece em "Variável do sistema".
   */
  z.strictObject({
    kind: z.literal("variavel"),
    chave: z
      .string()
      .min(1)
      .max(60)
      .regex(/^[a-z][a-z0-9_]*(?:\.[a-z0-9_]+)*$/i, "Use letras, números, underscore e ponto"),
  }),
  /**
   * Um VALOR FIXO, igual para todo contato do passo. Dois usos: o texto que o
   * fluxo já sabe por construção (o fluxo do empreendimento X escreve "X" em
   * `{{1}}`, em vez de depender de um campo que a entrada de LP não preenche) e
   * o LINK https da mídia do cabeçalho (`"header:1"`), para um modelo partilhado
   * entre produtos levar o arquivo de cada um — ver `midia-salva-do-cabecalho.ts`.
   */
  z.strictObject({
    kind: z.literal("fixed"),
    value: z.string().trim().min(1, "Escreva o texto fixo").max(2000),
  }),
]);
export type FonteDeVariavel = z.infer<typeof fonteDeVariavelSchema>;

/** `slotKey` → fonte. Chave nunca é valor: o valor é resolvido na hora do envio. */
export const variaveisDoModeloSchema = z.record(z.string().min(1).max(40), fonteDeVariavelSchema);
export type VariaveisDoModelo = z.infer<typeof variaveisDoModeloSchema>;

/** O que o envio sabe do contato na hora de mandar. */
export interface DadosParaVariaveis {
  /** `nomeDoContato` — já sem identificador técnico; `null` quando não há nome. */
  nomeDoContato: string | null;
  /** `custom_fields` do negócio mais recente do contato. */
  camposDoNegocio: Record<string, unknown>;
}

/** O cabeçalho de MÍDIA do modelo (imagem, vídeo, documento): o fluxo manda a do próprio modelo. */
export function slotDeMidiaDoCabecalho(slot: ParamSlot): boolean {
  return (
    slot.address.kind === "header" &&
    (slot.expects === "image" || slot.expects === "video" || slot.expects === "document")
  );
}

/** Folga antes do vencimento: o envio sai na fila, minutos depois de resolvido. */
const FOLGA_DO_LINK_MS = 15 * 60_000;

export type MidiaDoCabecalho =
  | { link: string }
  /**
   * `renovavel`: ressincronizar o espelho pode trazer um link válido (o da CDN
   * da plataforma venceu, ou o espelho não guardou o link). `false` quando nem a
   * plataforma resolve (link que não é https, ou link do nosso storage vencido).
   */
  | { motivo: string; renovavel: boolean };

/** `exp` (segundos) do JWT do parâmetro `token` de um link assinado de storage, ou `null`. */
function expiracaoDoToken(url: URL): number | null {
  const token = url.searchParams.get("token");
  const meio = token?.split(".")[1];
  if (!meio) return null;
  try {
    const carga = JSON.parse(atob(meio.replace(/-/g, "+").replace(/_/g, "/"))) as { exp?: unknown };
    return typeof carga.exp === "number" && Number.isFinite(carga.exp) ? carga.exp : null;
  } catch {
    return null;
  }
}

const dia = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

/**
 * A mídia de exemplo do cabeçalho do modelo, pronta para ir como `link`.
 * `null` = o modelo não tem cabeçalho de mídia. Lê só o `components` do espelho;
 * não busca nada na rede. O link sai EXATAMENTE como o espelho guarda: a
 * assinatura da CDN cobre a query, e reserializar poderia alterá-la.
 */
export function midiaDoCabecalhoDoModelo(components: unknown, agora: Date): MidiaDoCabecalho | null {
  if (!Array.isArray(components)) return null;
  const cabecalho = components.find(
    (c): c is { format?: unknown; example?: { header_handle?: unknown } } =>
      typeof c === "object" &&
      c !== null &&
      String((c as { type?: unknown }).type ?? "").toUpperCase() === "HEADER" &&
      ["IMAGE", "VIDEO", "DOCUMENT"].includes(String((c as { format?: unknown }).format ?? "").toUpperCase()),
  );
  if (cabecalho === undefined) return null;
  const handles = cabecalho.example?.header_handle;
  const bruto = Array.isArray(handles) && typeof handles[0] === "string" ? handles[0].trim() : "";
  let url: URL;
  try {
    url = new URL(bruto);
  } catch {
    return { motivo: "o cabeçalho é mídia e o modelo não guarda o link da mídia de exemplo", renovavel: true };
  }
  if (url.protocol !== "https:") {
    return { motivo: "o cabeçalho é mídia e o link de exemplo do modelo não é https", renovavel: false };
  }
  const limite = agora.getTime() + FOLGA_DO_LINK_MS;
  const oe = url.searchParams.get("oe");
  if (oe !== null && /^[0-9a-f]+$/i.test(oe)) {
    const venceEm = parseInt(oe, 16) * 1000;
    if (venceEm <= limite) {
      return {
        motivo:
          `o link da mídia do cabeçalho venceu em ${dia(venceEm)}; ` +
          'sincronize os modelos do canal ("Sincronizar com a Meta") para o espelho trazer um link novo',
        renovavel: true,
      };
    }
    return { link: bruto };
  }
  // Sem `oe`: link assinado do nosso storage (conexão por parceiro) traz o prazo no JWT.
  const exp = expiracaoDoToken(url);
  if (exp !== null && exp * 1000 <= limite) {
    return {
      motivo: `o link assinado da mídia do cabeçalho venceu em ${dia(exp * 1000)}; envie a mídia do modelo de novo`,
      renovavel: false,
    };
  }
  return { link: bruto };
}

/** Variável que um fluxo consegue preencher: texto, no corpo ou no cabeçalho. */
export function variavelPreenchivelPeloFluxo(slot: ParamSlot): boolean {
  return (
    slot.expects === "text" && (slot.address.kind === "body" || slot.address.kind === "header")
  );
}

/**
 * A plataforma recusa parâmetro com quebra de linha, tabulação ou mais de quatro
 * espaços seguidos — o valor vem do formulário de quem quer que seja.
 */
export function valorParaParametro(bruto: string): string {
  return bruto.replace(/\s+/g, " ").trim().slice(0, 200);
}

/**
 * Nome de GENTE, para saudar. A tela aceita telefone formatado como rótulo do
 * contato (`nomeDoContato`), e a entrada por formulário grava o telefone no nome
 * quando o nome não veio — "Olá +5511987654321!" é pior que não mandar.
 */
function nomeParaSaudar(nome: string | null): string | null {
  return nome !== null && /\p{L}/u.test(nome) ? nome : null;
}

/** `https://` com host, ou `null`. A única forma de link que a plataforma busca. */
export function linkHttpsValido(valor: unknown): string | null {
  if (typeof valor !== "string") return null;
  const bruto = valor.trim();
  try {
    const u = new URL(bruto);
    return u.protocol === "https:" && u.hostname.length > 0 ? bruto : null;
  } catch {
    return null;
  }
}

/** O valor bruto de uma origem para este contato — `null` quando ela está vazia. A campanha reusa. */
export function valorDaFonte(fonte: FonteDeVariavel, dados: DadosParaVariaveis): string | null {
  switch (fonte.kind) {
    case "fixed":
      return fonte.value;
    case "contact_name":
      return nomeParaSaudar(dados.nomeDoContato);
    case "contact_first_name":
      return nomeParaSaudar(dados.nomeDoContato)?.trim().split(/\s+/)[0] ?? null;
    case "lead_custom": {
      const v = dados.camposDoNegocio[fonte.key];
      if (typeof v === "string") return v;
      if (typeof v === "number" && Number.isFinite(v)) return String(v);
      return null;
    }
    case "variavel": {
      // O resolvedor ÚNICO (#3687), com a política do fluxo: sem valor, vazio —
      // e o passo é recusado com o motivo, como em qualquer variável. O nome já
      // passou por `nomeParaSaudar`: telefone no lugar do nome não saúda.
      const resolvido = resolverVariaveis(
        `{{${fonte.chave}}}`,
        {
          nome: nomeParaSaudar(dados.nomeDoContato),
          camposDoNegocio: dados.camposDoNegocio,
        },
        { fonte: "fluxo", quandoVazio: "vazio" },
      );
      return resolvido.texto.trim() === "" ? null : resolvido.texto;
    }
  }
}

/** Para o motivo de recusa, que aparece na linha do tempo da inscrição. */
export function descreverFonte(fonte: FonteDeVariavel): string {
  switch (fonte.kind) {
    case "contact_name":
      return "nome do contato";
    case "contact_first_name":
      return "primeiro nome do contato";
    case "lead_custom":
      return `campo "${fonte.key}" do negócio`;
    case "variavel":
      return `variável \`{{${fonte.chave}}}\``;
    case "fixed":
      return `valor fixo "${fonte.value}"`;
  }
}

function rotuloDaVariavel(slot: ParamSlot): string {
  return slot.address.kind === "header" ? `{{${slot.key}}} do cabeçalho` : `{{${slot.key}}}`;
}

export type ResolucaoDasVariaveis =
  { ok: true; values: Record<string, string> } | { ok: false; problemas: string[] };

/**
 * Os valores de TODAS as variáveis do contrato, ou a lista do que impede o envio.
 * Modelo sem variável devolve `{ ok: true, values: {} }` — o caso de sempre.
 */
export function resolverVariaveisDoModelo(
  contrato: TemplateContract,
  variaveis: VariaveisDoModelo | undefined,
  dados: DadosParaVariaveis,
  /** A mídia do próprio modelo (`midiaDoCabecalhoDoModelo`), para o cabeçalho de mídia. */
  midiaDoCabecalho: MidiaDoCabecalho | null = null,
): ResolucaoDasVariaveis {
  const values: Record<string, string> = {};
  const problemas: string[] = [];
  for (const slot of contrato.slots) {
    const rotulo = rotuloDaVariavel(slot);
    if (slotDeMidiaDoCabecalho(slot)) {
      // O link FIXO do passo vence a mídia do modelo (salva ou de exemplo): é o
      // caminho para um modelo partilhado levar o arquivo de cada produto.
      const fixo = variaveis?.[slotKey(slot.address, slot.key)];
      const linkFixo = fixo?.kind === "fixed" ? linkHttpsValido(fixo.value) : null;
      if (fixo?.kind === "fixed" && linkFixo === null) {
        problemas.push(`${rotulo} tem um link fixo que não é https`);
        continue;
      }
      if (linkFixo !== null) {
        values[slotKey(slot.address, slot.key)] = linkFixo;
      } else if (midiaDoCabecalho !== null && "link" in midiaDoCabecalho) {
        values[slotKey(slot.address, slot.key)] = midiaDoCabecalho.link;
      } else {
        problemas.push(midiaDoCabecalho?.motivo ?? "o cabeçalho é mídia e o modelo não tem mídia de exemplo");
      }
      continue;
    }
    if (!variavelPreenchivelPeloFluxo(slot)) {
      problemas.push(`${rotulo} não é texto, e o fluxo só preenche texto`);
      continue;
    }
    const chave = slotKey(slot.address, slot.key);
    const fonte = variaveis?.[chave];
    if (!fonte) {
      problemas.push(`${rotulo} sem origem escolhida no passo`);
      continue;
    }
    const bruto = valorDaFonte(fonte, dados);
    const valor = bruto === null ? "" : valorParaParametro(bruto);
    if (!valor) {
      problemas.push(`${rotulo} vazio neste contato (${descreverFonte(fonte)})`);
      continue;
    }
    values[chave] = valor;
  }
  return problemas.length > 0 ? { ok: false, problemas } : { ok: true, values };
}
