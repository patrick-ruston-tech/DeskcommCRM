/**
 * O caminho de um link do NOSSO bucket de mídia — puro, sem dependência.
 *
 * Mora fora de `cabecalho-de-midia.ts` porque aquele módulo lê `./app` ao
 * carregar: quem só precisa reconhecer o link (o envio de modelo, que assina de
 * novo o link salvo) não deve arrastar a configuração do app da plataforma, nem
 * quebrar o teste que simula `./app` em parte. `cabecalho-de-midia.ts`
 * reexporta esta função, então quem a importava de lá segue igual.
 */

/** O bucket de mídia do WhatsApp no storage. */
export const BUCKET_DE_MIDIA = "whatsapp-media";
const BUCKET = BUCKET_DE_MIDIA;

/**
 * O caminho no NOSSO bucket a partir do link, ou `null` se o link não é dele.
 *
 * Aceita os três formatos do endpoint de objeto do storage (`sign`, `public`,
 * `authenticated`). Segmento `..` ou vazio derruba: o caminho precisa ser
 * literalmente o que a rota de mídia gravou.
 */
export function caminhoDoNossoStorage(link: string): string | null {
  let url: URL;
  try {
    url = new URL(link);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  const m = /^\/storage\/v1\/object\/(?:sign|public|authenticated)\/([^/]+)\/(.+)$/.exec(url.pathname);
  if (!m || m[1] !== BUCKET) return null;
  let caminho: string;
  try {
    caminho = decodeURIComponent(m[2]!);
  } catch {
    return null;
  }
  const partes = caminho.split("/");
  if (partes.some((p) => p === "" || p === "." || p === "..")) return null;
  return caminho;
}
