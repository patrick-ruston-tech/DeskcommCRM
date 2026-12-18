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
 * no parâmetro `oe`. Link vencido ou ausente RECUSA o passo com o motivo, nunca
 * sai pela metade. Ver o modelo na tela do canal ressincroniza o espelho e
 * renova o link.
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

export type MidiaDoCabecalho = { link: string } | { motivo: string };

/**
 * A mídia de exemplo do cabeçalho do modelo, pronta para ir como `link`.
 * `null` = o modelo não tem cabeçalho de mídia. Lê só o `components` do espelho;
 * não busca nada na rede.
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
    return { motivo: "o cabeçalho é mídia e o modelo não guarda o link da mídia de exemplo" };
  }
  if (url.protocol !== "https:") {
    return { motivo: "o cabeçalho é mídia e o link de exemplo do modelo não é https" };
  }
  const oe = url.searchParams.get("oe");
  if (oe !== null && /^[0-9a-f]+$/i.test(oe)) {
    const venceEm = parseInt(oe, 16) * 1000;
    if (venceEm - FOLGA_DO_LINK_MS <= agora.getTime()) {
      return {
        motivo:
          `o link da mídia do cabeçalho venceu em ${new Date(venceEm).toISOString().slice(0, 10)}; ` +
          "abra os modelos do canal para o espelho renovar o link",
      };
    }
  }
  return { link: url.toString() };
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

/** O valor bruto de uma origem para este contato — `null` quando ela está vazia. A campanha reusa. */
export function valorDaFonte(fonte: FonteDeVariavel, dados: DadosParaVariaveis): string | null {
  switch (fonte.kind) {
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
      if (midiaDoCabecalho !== null && "link" in midiaDoCabecalho) {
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
