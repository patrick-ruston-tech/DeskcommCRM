/**
 * A MÍDIA REAL DO CABEÇALHO DE UM MODELO APROVADO, NA HORA DE ENVIAR.
 *
 * ─── O buraco (medido em produção, 21/12/2026) ──────────────────────────────
 *
 * O passo de modelo com cabeçalho de mídia mandava, como `link` do parâmetro, a
 * mídia de EXEMPLO do espelho (`components[].example.header_handle`, CDN
 * `scontent.whatsapp.net`). A plataforma recusa esse link na entrega com 131053
 * "Media upload error": o mesmo modelo, com um link https comum, saiu e foi
 * entregue. O link de exemplo serve à aprovação do modelo, não ao envio — e é
 * assinado por ~30 dias, o que já obrigava a ressincronizar o espelho.
 *
 * ─── O contrato ─────────────────────────────────────────────────────────────
 *
 * A mídia do cabeçalho sai, nesta ordem de preferência:
 *   1. o LINK FIXO do passo (`{"header:1": {"kind": "fixed", "value": "https://…"}}`):
 *      um modelo partilhado entre produtos (a confirmação de cadastro que leva o
 *      book de CADA empreendimento) escolhe o arquivo por fluxo;
 *   2. o link SALVO no modelo (`meta_templates.saved_values["header:1"]`), o
 *      mesmo que a aba Modelos e o painel da janela fechada já pré-preenchem;
 *   3. só então a mídia de exemplo do espelho (`midiaDoCabecalhoDoModelo`), que
 *      fica como último recurso para quem nunca salvou nada — com o mesmo
 *      aviso de prazo de sempre.
 *
 * Link do NOSSO storage (bucket `whatsapp-media`, `{org}/templates/…`, o que a
 * aba Modelos sobe) é aceito mesmo com a assinatura vencida: quem assina de novo
 * é o envio (`sendTemplate` → `renovarLinksDoNossoStorage`), com a service role,
 * na hora de mandar. Um link assinado por 7 dias guardado em `saved_values`
 * morreria no oitavo dia; o caminho dentro dele não morre.
 *
 * Puro e sem I/O, menos `renovarLinksDoNossoStorage`, que recebe o assinador.
 */
import { nomeDoArquivoDoLink, slotKey } from "./build-components";
import { caminhoDoNossoStorage } from "./cabecalho-de-midia";
import type { ParamSlot, TemplateContract } from "./template-contract";
import {
  linkHttpsValido,
  midiaDoCabecalhoDoModelo,
  slotDeMidiaDoCabecalho,
  type MidiaDoCabecalho,
} from "./variaveis-do-fluxo";

/** A chave do slot do cabeçalho de mídia: é UM slot inteiro, sempre `{{1}}`. */
export const CHAVE_DA_MIDIA_DO_CABECALHO = "header:1";

/** `saved_values["header:1"]` como `{ link }`, ou `null` quando não há link https salvo. */
export function midiaSalvaDoCabecalho(
  savedValues: unknown,
  chave: string = CHAVE_DA_MIDIA_DO_CABECALHO,
): MidiaDoCabecalho | null {
  if (!savedValues || typeof savedValues !== "object" || Array.isArray(savedValues)) return null;
  const link = linkHttpsValido((savedValues as Record<string, unknown>)[chave]);
  return link === null ? null : { link };
}

function temCabecalhoDeMidia(components: unknown): boolean {
  if (!Array.isArray(components)) return false;
  return components.some(
    (c) =>
      typeof c === "object" &&
      c !== null &&
      String((c as { type?: unknown }).type ?? "").toUpperCase() === "HEADER" &&
      ["IMAGE", "VIDEO", "DOCUMENT"].includes(String((c as { format?: unknown }).format ?? "").toUpperCase()),
  );
}

/**
 * A mídia do cabeçalho pronta para o envio: o link salvo no modelo vence a mídia
 * de exemplo. `null` = o modelo não tem cabeçalho de mídia.
 */
export function midiaDoCabecalhoParaEnvio(
  components: unknown,
  savedValues: unknown,
  agora: Date,
): MidiaDoCabecalho | null {
  if (!temCabecalhoDeMidia(components)) return null;
  return midiaSalvaDoCabecalho(savedValues) ?? midiaDoCabecalhoDoModelo(components, agora);
}

/** O nome do arquivo que sai no documento — mora no montador, reexportado aqui. */
export { nomeDoArquivoDoLink };

/** Assina de novo um caminho do bucket `whatsapp-media`; `null` quando não dá. */
export type AssinadorDoNossoStorage = (caminho: string, download?: string) => Promise<string | null>;

export const VALIDADE_DO_LINK_RENOVADO_S = 24 * 60 * 60;

/** O assinador de produção: service role, 24 h, com o nome do arquivo quando houver. */
export const assinadorDoStorageDeModelos: AssinadorDoNossoStorage = async (caminho, download) => {
  const { createAdminClient } = await import("@/lib/supabase/admin");
  const { data, error } = await createAdminClient()
    .storage.from("whatsapp-media")
    .createSignedUrl(caminho, VALIDADE_DO_LINK_RENOVADO_S, download ? { download } : undefined);
  if (error) return null;
  return data?.signedUrl?.trim() || null;
};

/**
 * Troca, nos valores de mídia, cada link do nosso storage por um recém-assinado.
 * Devolve uma CÓPIA; a entrada não muda. Link que não é nosso passa intocado.
 *
 * POSSE antes de assinar: o assinador é de service role e assinaria QUALQUER
 * objeto do bucket. Só é renovado o arquivo que esta organização subiu PARA
 * ENVIO: `{org}/templates/` (aba Modelos) e `{org}/followups/` (mídia do passo
 * do fluxo). Mídia de conversa (`{org}/{conversa}/…`), de outra org, ou envio
 * sem org conhecida passa como veio — vencido, a plataforma o recusa, como
 * recusaria sem este passo. Um link fixo nunca vira chave para reabrir mídia
 * recebida de cliente nem arquivo de outra organização.
 * Se a assinatura falhar, o link original segue — a plataforma dirá o motivo,
 * em vez de o envio falhar aqui por um link que talvez ainda valha.
 */
export async function renovarLinksDoNossoStorage(
  contrato: TemplateContract,
  values: Record<string, string>,
  assinar: AssinadorDoNossoStorage,
  organizationId: string | null,
): Promise<Record<string, string>> {
  const saida = { ...values };
  if (!organizationId) return saida;
  for (const slot of contrato.slots) {
    if (!slotDeMidiaDoCabecalho(slot) && !ehSlotDeMidia(slot)) continue;
    const chave = slotKey(slot.address, slot.key);
    const atual = saida[chave];
    if (!atual) continue;
    const caminho = caminhoDoNossoStorage(atual.trim());
    if (caminho === null || !caminhoRenovavel(caminho, organizationId)) continue;
    const download = downloadDoLink(atual);
    let novo: string | null = null;
    try {
      novo = await assinar(caminho, download ?? undefined);
    } catch {
      novo = null;
    }
    if (novo) saida[chave] = novo;
  }
  return saida;
}

/** As pastas do bucket que guardam arquivo subido para ENVIO, por organização. */
const PASTAS_RENOVAVEIS = ["templates", "followups"] as const;

/** O caminho é de arquivo de envio DESTA organização? */
export function caminhoRenovavel(caminho: string, organizationId: string): boolean {
  return PASTAS_RENOVAVEIS.some((pasta) => caminho.startsWith(`${organizationId}/${pasta}/`));
}

function ehSlotDeMidia(slot: ParamSlot): boolean {
  return slot.expects === "image" || slot.expects === "video" || slot.expects === "document";
}

function downloadDoLink(link: string): string | null {
  try {
    const v = new URL(link).searchParams.get("download")?.trim() ?? "";
    return v === "" || v === "true" ? null : v;
  } catch {
    return null;
  }
}
