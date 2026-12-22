/**
 * O VÍNCULO SÓ AGENDA (migration 8010).
 *
 * Um vínculo com `user_organizations.escopo = {"tipo":"agenda","funis":[...]}`
 * é o de quem só pode ver a PRÓPRIA agenda (e, depois, os funis listados) — o
 * corretor de uma construtora, por exemplo. O banco já nega por padrão: o
 * vínculo saiu de `fn_user_org_ids()` e de `fn_user_role_in_org()`, e só volta
 * pelas policies `*_escopo_select`. Este módulo é a metade do APP, porque rota
 * com client de serviço não passa por RLS:
 *
 *   1. `proxy.ts` barra toda tela e toda rota fora de {@link caminhoLiberadoAoEscopo}
 *      (tela → `/app/agenda`; API → 403 `escopo_restrito`);
 *   2. `loadAuthUser` esconde o vínculo restrito de toda requisição que não é
 *      liberada — e de TODA Server Action, porque o id da action não diz qual
 *      action é: o caminho da página não serve de régua;
 *   3. `requireRole` aceita o vínculo restrito como `agent` só quando ele chegou
 *      até ali, isto é, só numa rota liberada.
 *
 * Liberar uma rota nova = acrescentá-la aqui, depois de conferir que ela lê
 * pelo client da sessão (RLS) ou filtra pelo próprio usuário.
 */

import { createHmac, timingSafeEqual } from "node:crypto";

/** Header que o proxy carimba com o método HTTP (o `x-pathname` já existe). */
export const CABECALHO_DO_METODO = "x-metodo-da-requisicao";

/**
 * Header com a ASSINATURA do proxy sobre `caminho + método`. O proxy sobrescreve
 * `x-pathname` e o método — mas só nos caminhos do seu `matcher`, que pula os
 * terminados em `.js`, `.png`, `.css`... Numa rota com segmento livre no fim
 * (`/api/v1/x/<id>.js`), os dois cabeçalhos chegariam como o cliente mandou.
 * Sem o carimbo, a segunda trava do app dependeria de cabeçalho forjável.
 */
export const CABECALHO_DO_CARIMBO = "x-carimbo-do-escopo";

/** Onde o vínculo restrito cai quando pede uma tela fora da lista. */
export const PAGINA_DO_ESCOPO = "/app/agenda";

/** Código de wire da recusa de API pelo escopo. */
export const CODIGO_ESCOPO_RESTRITO = "escopo_restrito";

export interface EscopoDoVinculo {
  tipo: "agenda";
  /** Funis (crm_pipelines.id) liberados. Vazio = só agenda. */
  funis: string[];
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** O jsonb do banco → escopo válido, ou `null` (sem restrição). */
export function normalizarEscopo(valor: unknown): EscopoDoVinculo | null {
  if (!valor || typeof valor !== "object" || Array.isArray(valor)) return null;
  const v = valor as { tipo?: unknown; funis?: unknown };
  if (v.tipo !== "agenda") return null;
  const funis = Array.isArray(v.funis)
    ? v.funis.filter((f): f is string => typeof f === "string" && UUID.test(f))
    : [];
  return { tipo: "agenda", funis };
}

/** HMAC de `caminho 
 método` com o segredo interno da instalação. */
export function carimboDoEscopo(segredo: string, caminho: string, metodo: string): string {
  return createHmac("sha256", `escopo-8010:${segredo}`)
    .update(`${caminho}
${(metodo || "GET").toUpperCase()}`)
    .digest("hex");
}

/** O carimbo recebido confere com caminho + método? Sem segredo, nunca. */
export function carimboConfere(
  segredo: string,
  caminho: string,
  metodo: string,
  recebido: string | null | undefined,
): boolean {
  if (!segredo || !recebido) return false;
  const esperado = Buffer.from(carimboDoEscopo(segredo, caminho, metodo));
  const veio = Buffer.from(recebido);
  return esperado.length === veio.length && timingSafeEqual(esperado, veio);
}

/** Telas liberadas (GET e as requisições de RSC da própria tela). */
const PAGINAS: ReadonlyArray<RegExp> = [
  /^\/app\/agenda\/?$/,
  /^\/app\/settings\/profile\/?$/,
  /^\/app\/settings\/security\/?$/,
];

const SEG_UUID = "[0-9a-fA-F-]{36}";

/**
 * Rotas de API liberadas, por método. Todas leem pela sessão (RLS) ou filtram
 * pelo próprio usuário — conferido rota a rota na 8010.
 */
const APIS: ReadonlyArray<{ metodos: ReadonlyArray<string>; caminho: RegExp }> = [
  // A própria agenda (leitura).
  { metodos: ["GET"], caminho: /^\/api\/v1\/agenda\/agendamentos\/?$/ },
  { metodos: ["GET"], caminho: new RegExp(`^/api/v1/agenda/agendamentos/${SEG_UUID}/?$`) },
  { metodos: ["GET"], caminho: /^\/api\/v1\/agenda\/horarios-livres\/?$/ },
  { metodos: ["GET"], caminho: /^\/api\/v1\/agenda\/excecoes\/?$/ },
  { metodos: ["GET"], caminho: /^\/api\/v1\/agenda\/tipos\/?$/ },
  { metodos: ["GET"], caminho: /^\/api\/v1\/agenda\/configuracao\/?$/ },
  { metodos: ["GET"], caminho: /^\/api\/v1\/agenda\/pessoas\/?$/ },
  { metodos: ["GET"], caminho: /^\/api\/v1\/agenda\/painel-do-dia\/?$/ },
  { metodos: ["GET"], caminho: /^\/api\/v1\/agenda\/datas-dos-negocios\/?$/ },
  // A PRÓPRIA conexão com o Google e o Outlook.
  { metodos: ["GET"], caminho: /^\/api\/v1\/agenda\/(google|microsoft)\/connect\/?$/ },
  { metodos: ["GET"], caminho: /^\/api\/v1\/agenda\/(google|microsoft)\/callback\/?$/ },
  { metodos: ["GET", "PATCH"], caminho: /^\/api\/v1\/agenda\/(google|microsoft)\/calendarios\/?$/ },
  { metodos: ["POST"], caminho: /^\/api\/v1\/agenda\/google\/calendarios\/atualizar\/?$/ },
  { metodos: ["DELETE"], caminho: /^\/api\/v1\/agenda\/(google|microsoft)\/desconectar\/?$/ },
  // Sessão, shell e aviso no aparelho.
  { metodos: ["GET"], caminho: /^\/api\/v1\/auth\/(realtime-token|interface|support)\/?$/ },
  { metodos: ["GET"], caminho: /^\/api\/v1\/system\/version\/?$/ },
  { metodos: ["GET", "PUT", "DELETE"], caminho: /^\/api\/v1\/notifications\/push\/?$/ },
];

/**
 * A régua única: `"pagina"`, `"api"` ou `null` (fora da lista). Caminho fora
 * de `/app`, `/onboarding` e `/api` não é desta régua — quem decide é o
 * chamador (o proxy deixa passar login, troca de senha, callbacks de auth).
 */
export function caminhoLiberadoAoEscopo(
  pathname: string,
  metodo: string,
): "pagina" | "api" | null {
  const m = (metodo || "GET").toUpperCase();
  if (pathname.startsWith("/api/")) {
    return APIS.some((a) => a.metodos.includes(m) && a.caminho.test(pathname)) ? "api" : null;
  }
  if (m !== "GET" && m !== "HEAD") return null;
  return PAGINAS.some((p) => p.test(pathname)) ? "pagina" : null;
}

/**
 * Server Action (POST com `next-action`) disparada de uma TELA liberada passa
 * pelo proxy: sair do sistema, salvar o perfil, a senha e o MFA moram nessas
 * telas. É seguro porque `loadAuthUser` esconde o vínculo restrito de TODA
 * action — a action roda como se a pessoa não tivesse aquela organização, e a
 * RLS corta o resto.
 */
export function acaoEmTelaLiberada(pathname: string, metodo: string, temNextAction: boolean): boolean {
  if (!temNextAction || (metodo || "").toUpperCase() !== "POST") return false;
  return PAGINAS.some((p) => p.test(pathname));
}

/** Caminhos que o escopo governa (o resto passa: login, auth, páginas públicas). */
export function caminhoGovernadoPeloEscopo(pathname: string): boolean {
  return (
    pathname === "/app" ||
    pathname.startsWith("/app/") ||
    pathname.startsWith("/api/") ||
    pathname === "/onboarding" ||
    pathname.startsWith("/onboarding/")
  );
}

/**
 * A requisição ATUAL pode enxergar o vínculo restrito? Lê os headers que o
 * proxy carimba (`x-pathname`, {@link CABECALHO_DO_METODO}) — ele os
 * SOBRESCREVE, então o cliente não os forja. Server Action (`next-action`)
 * nunca: o id da action não diz qual action é. Fora de requisição (script,
 * teste sem mock): não.
 */
export async function requisicaoEnxergaOEscopo(): Promise<boolean> {
  try {
    const { headers } = await import("next/headers");
    const h = await headers();
    if (h.get("next-action")) return false;
    const caminho = h.get("x-pathname");
    if (!caminho) return false;
    const metodo = h.get(CABECALHO_DO_METODO) ?? "";
    // Sem o carimbo do proxy, o caminho pode ter vindo do cliente: nega.
    const { env } = await import("@/lib/env");
    if (!carimboConfere(env.INTERNAL_SECRET, caminho, metodo, h.get(CABECALHO_DO_CARIMBO))) {
      return false;
    }
    return caminhoLiberadoAoEscopo(caminho, metodo) !== null;
  } catch {
    return false;
  }
}
