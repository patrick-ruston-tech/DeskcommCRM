/**
 * O que a página do site entrega ao chat além da página, do referrer e das UTMs: os
 * identificadores de clique de anúncio da URL e os atributos que a própria página define por
 * `window.__webchat.atributos` (spec 36, F5).
 *
 * As mesmas regras valem nos três lugares por onde o dado passa: a bolha (`public/webchat.js`),
 * a janela (`public/webchat-janela.js`) e a rota de mensagens. Os dois scripts de `public/` são
 * JavaScript sem módulo e repetem as constantes; o servidor tira daqui.
 *
 * Rótulo de origem, não permissão: nada aqui decide acesso. É gravado só na primeira mensagem do
 * visitante (`messages.metadata`, ver `ingest.ts`).
 */

/** Identificadores de clique de anúncio lidos da URL da página, e nenhum outro. */
export const NOMES_DE_CLIQUE = ["gclid", "gbraid", "wbraid", "fbclid", "msclkid"] as const;
export type NomeDeClique = (typeof NOMES_DE_CLIQUE)[number];

/**
 * Teto de um identificador de clique. Identificador não é rótulo: passa INTEIRO ou não passa
 * (cortado, ele continua parecendo válido e não casa com clique nenhum). O mesmo teto de
 * `TAMANHO_MAXIMO_DO_FBCLID` (`lib/plataformas-de-anuncio/meta/fbc.ts`): os `fbclid` da Meta
 * passam de 200 caracteres.
 */
export const TAMANHO_MAXIMO_DO_CLIQUE = 512;

/** Alfabeto seguro de URL, de 1 ao teto. */
export const CLIQUE_VALIDO = new RegExp(`^[A-Za-z0-9._~-]{1,${TAMANHO_MAXIMO_DO_CLIQUE}}$`);

/** Chave de atributo da página: minúscula, começa por letra, até 40 caracteres. */
export const CHAVE_DE_ATRIBUTO = /^[a-z][a-z0-9_]{0,39}$/;

/** No máximo 15 atributos por página. */
export const LIMITE_DE_ATRIBUTOS = 15;

/** Teto do valor de um atributo (o mesmo das UTMs). */
export const TAMANHO_MAXIMO_DO_ATRIBUTO = 200;

/** Controles C0 (menos tab e quebra de linha), DEL, C1 e os de direção. */
const PROIBIDOS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u202A-\u202E\u2066-\u2069]/g;

/** O valor do atributo sem caractere de controle ou de direção, aparado. */
export function limparValorDeAtributo(valor: string): string {
  return valor.replace(PROIBIDOS, "").trim();
}

/**
 * Os cliques que servem, num objeto novo: só as chaves conhecidas, só valor inteiro e bem formado.
 * Nada válido: objeto vazio.
 */
export function cliquesValidos(bruto: unknown): Partial<Record<NomeDeClique, string>> {
  if (!bruto || typeof bruto !== "object" || Array.isArray(bruto)) return {};
  const entrada = bruto as Record<string, unknown>;
  const saida: Partial<Record<NomeDeClique, string>> = {};
  for (const nome of NOMES_DE_CLIQUE) {
    const valor = entrada[nome];
    if (typeof valor !== "string") continue;
    const limpo = valor.trim();
    if (CLIQUE_VALIDO.test(limpo)) saida[nome] = limpo;
  }
  return saida;
}

/**
 * Os atributos que servem, num objeto novo: chave no formato, valor de texto limpo e não vazio
 * (cortado no teto), no máximo `LIMITE_DE_ATRIBUTOS`. Nada válido: objeto vazio.
 */
export function atributosValidos(bruto: unknown): Record<string, string> {
  if (!bruto || typeof bruto !== "object" || Array.isArray(bruto)) return {};
  const saida: Record<string, string> = {};
  let quantos = 0;
  for (const [chave, valor] of Object.entries(bruto as Record<string, unknown>)) {
    if (quantos >= LIMITE_DE_ATRIBUTOS) break;
    if (!CHAVE_DE_ATRIBUTO.test(chave) || typeof valor !== "string") continue;
    const limpo = limparValorDeAtributo(valor).slice(0, TAMANHO_MAXIMO_DO_ATRIBUTO);
    if (limpo === "") continue;
    saida[chave] = limpo;
    quantos += 1;
  }
  return saida;
}
