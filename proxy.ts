import { createServerClient, type CookieOptions } from "@supabase/ssr";
import { cookieSecure } from "@/lib/supabase/cookie-secure";
import { NextResponse, type NextRequest } from "next/server";
import { env } from "@/lib/env";
import { fetchDoServidor } from "@/lib/supabase/fetch-do-servidor";
import { urlDoSupabaseNoServidor } from "@/lib/supabase/url-do-servidor";
import { isPublicPath } from "@/lib/auth/public-paths";
import { CAMINHO_DO_TUNEL, recusaDoTunelDoSentry } from "@/lib/sentry/tunel";
import { respostaDePonte } from "@/lib/auth/ponte-de-volta";
import { navegacaoDeFora } from "@/lib/auth/navegacao-de-fora";
import { safeNext } from "@/lib/auth/safe-next";
import { marcaDaSaida } from "@/lib/branding/saida";
import { validarIdentidade } from "@/lib/supabase/identidade-validada";
import { CABECALHO_SEM_CSS, PARAMETRO_SEM_CSS } from "@/lib/branding/sem-css-personalizado";
import {
  CABECALHO_DO_CARIMBO,
  CABECALHO_DO_METODO,
  CODIGO_ESCOPO_RESTRITO,
  PAGINA_DO_ESCOPO,
  caminhoGovernadoPeloEscopo,
  acaoEmTelaLiberada,
  caminhoLiberadoAoEscopo,
  carimboDoEscopo,
} from "@/lib/auth/escopo";
import {
  verifyImpersonateCookieEdge,
  IMPERSONATE_COOKIE_NAME_EDGE,
} from "@/lib/impersonate/cookie-edge";

const COOKIE_NAME = "sb-deskcomm-auth";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function proxy(request: NextRequest) {
  // Saída de emergência do CSS personalizado. ANTES do `NextResponse.next`: ele
  // copia os cabeçalhos da requisição no momento em que é criado, e o que for
  // posto depois não chega aos Server Components. Sempre gravado, para um
  // cabeçalho forjado pelo cliente não valer.
  request.headers.set(
    CABECALHO_SEM_CSS,
    request.nextUrl.searchParams.has(PARAMETRO_SEM_CSS) ? "1" : "0",
  );
  // O caminho atual, para os Server Components (o `next` do desafio de MFA em
  // `exigirProvaDeMfa`). Mesma regra: antes do `next`, e sempre gravado.
  request.headers.set("x-pathname", request.nextUrl.pathname);
  // Migration 8010: o método vai junto do caminho para a régua do vínculo só
  // agenda (`lib/auth/escopo.ts`). SOBRESCRITO aqui: o cliente não o forja.
  request.headers.set(CABECALHO_DO_METODO, request.method);
  // E assinado: só o proxy conhece o segredo, então caminho e método que não
  // passaram por aqui (fora do `matcher`) não liberam o vínculo restrito.
  request.headers.set(
    CABECALHO_DO_CARIMBO,
    carimboDoEscopo(env.INTERNAL_SECRET, request.nextUrl.pathname, request.method),
  );
  // O id da requisição (#3971): o que veio do navegador, se for um UUID, ou um
  // novo. Mesma regra: antes do `next`, para chegar a quem lê `x-request-id`
  // (Server Actions, `requestIdOf(req)`) e daí ao audit log.
  const recebido = request.headers.get("x-request-id");
  const requestId = recebido && UUID.test(recebido) ? recebido : crypto.randomUUID();
  request.headers.set("x-request-id", requestId);
  const response = NextResponse.next({ request: { headers: request.headers } });

  const { pathname, search } = request.nextUrl;
  // Sob `/api/`, o `X-Request-Id` da RESPOSTA é de `ok()`/`fail()`: é o id que a
  // rota grava no log e no audit. Cabeçalho posto aqui VENCE o da rota — o Next
  // só acrescenta o da rota quando o do middleware não existe — e o `ID:` que a
  // tela mostra deixava de existir no log. Fora de `/api/`, ninguém mais o põe.
  if (!pathname.startsWith("/api/")) {
    response.headers.set("x-request-id", requestId);
  }
  // Recupera retornos de OAuth social já emitidos antes da landing pública existir.
  // Apenas a navegação é tratada: o vínculo de conta segue protegido pelos guards canônicos.
  // Passa adiante só o SINAL `connected=1` — nunca o `connect_token` nem o valor recebido.
  if (
    request.method === "GET" &&
    pathname === "/app/connections" &&
    request.nextUrl.searchParams.has("connected") &&
    request.nextUrl.searchParams.has("connect_token")
  ) {
    const landing = NextResponse.redirect(new URL("/auth/social-return?connected=1", request.url));
    landing.headers.set("Cache-Control", "no-store");
    landing.headers.set("Referrer-Policy", "no-referrer");
    return landing;
  }

  // EPIC-11: the admin surface is reached by PATH (`/admin/*`) — the self-host kit
  // points `NEXT_PUBLIC_ADMIN_URL` at the same host as the app and maps no `admin.`
  // sub-domain. The host-based branch below stays a NOOP today and only exists as
  // documentation of the intended deploy topology.
  const host = request.headers.get("host") ?? "";
  const isAdminSurface = host.startsWith("admin.") || pathname.startsWith("/admin");

  // O túnel do Sentry é público (sem sessão), mas só para o projeto do DSN
  // desta instalação, com teto de tamanho e de frequência. Ver `lib/sentry/tunel.ts`.
  if (pathname === CAMINHO_DO_TUNEL) {
    const recusa = await recusaDoTunelDoSentry(request, env.SENTRY_DSN);
    if (recusa) return recusa;
  }

  // Caminho público SEM sessão segue como sempre. Com o cookie de sessão, o
  // caminho público ainda passa pelo portão do vínculo só agenda (8010): várias
  // rotas "públicas" aceitam sessão OU token e resolvem a org por conta própria.
  const publico = isPublicPath(pathname);
  if (publico && !temCookieDeSessao(request)) {
    return response;
  }

  const supabase = createServerClient(
    // #1082: base na URL pública, endereço interno só no transporte (ver
    // `lib/supabase/fetch-do-servidor.ts`). O middleware não gera link, mas
    // segue a mesma regra dos outros dois clients — um desenho só.
    env.NEXT_PUBLIC_SUPABASE_URL,
    env.NEXT_PUBLIC_SUPABASE_ANON_KEY,
    {
      global: {
        fetch: fetchDoServidor(
          urlDoSupabaseNoServidor(env.SUPABASE_SERVER_URL, env.NEXT_PUBLIC_SUPABASE_URL),
          env.NEXT_PUBLIC_SUPABASE_URL,
        ),
      },
      cookies: {
        getAll() {
          return request.cookies.getAll();
        },
        setAll(cookiesToSet: { name: string; value: string; options: CookieOptions }[]) {
          cookiesToSet.forEach(({ name, value, options }) => {
            request.cookies.set(name, value);
            response.cookies.set(name, value, options);
          });
        },
      },
      cookieOptions: {
        name: COOKIE_NAME,
        sameSite: "strict",
        httpOnly: true,
        secure: cookieSecure(),
        path: "/",
      },
    },
  );

  // Validate JWT server-side (NEVER use getSession on backend per CLAUDE.md).
  //
  // #4326 item 1: esta chamada era uma ida ao GoTrue por aba, por fetch e por
  // navegação — o proxy roda ANTES do handler, que desde o #3696 já lê a mesma
  // validação de um cache curto. `validarIdentidade` usa a MESMA chave
  // (`sessao:<hash dos cookies>`), então proxy e handler dividem a entrada:
  // dentro da janela, uma ida ao `/auth/v1/user` serve as duas pontas. O teto
  // do proxy para antes da margem de renovação do auth-js: é este `getUser()`
  // que renova e devolve o cookie novo. Sem sessão reconhecível o caminho é o
  // de antes.
  // A autorização segue por requisição — o RPC de platform admin abaixo não
  // entra nesse cache.
  const {
    data: { user },
  } = await validarIdentidade(() => supabase.auth.getUser(), request.cookies.getAll());

  if (!user && publico) {
    return response;
  }

  if (user && caminhoGovernadoPeloEscopo(pathname)) {
    const recusa = await portaoDoEscopo(supabase, user.id, request, requestId);
    if (recusa) return recusa;
  }
  if (publico) {
    return response;
  }

  if (!user) {
    // API routes must respond with JSON envelope (contract: {error:{code,message}})
    // — never redirect HTML to JSON consumers. UI routes redirect to /login as before.
    if (pathname.startsWith("/api/")) {
      return new NextResponse(
        JSON.stringify({
          error: {
            code: "unauthenticated",
            message: "Authentication required",
          },
        }),
        {
          status: 401,
          headers: {
            "content-type": "application/json",
            "x-request-id": requestId,
          },
        },
      );
    }
    // Abertura "de fora" (ícone do app instalado no Android, link vindo de outro
    // app ou site): sob SameSite=Strict o navegador RETÉM o cookie de sessão
    // nessa navegação, e um 302 não rompe a cadeia — a pessoa caía no /login a
    // cada abertura, com a sessão viva no banco. A ponte devolve um documento
    // nosso que refaz a mesma navegação como same-origin: se há sessão, o cookie
    // viaja; se não há, este ramo roda de novo (agora same-origin) e cai no
    // redirect normal. Mesmo mecanismo de `lib/auth/ponte-de-volta.ts`.
    if (navegacaoDeFora(request)) {
      const marca = await marcaDaSaida(null);
      return respostaDePonte(safeNext(pathname + search, "/app"), marca.nome, "Abrindo…");
    }
    const loginUrl = new URL("/login", request.url);
    loginUrl.searchParams.set("next", pathname + search);
    return NextResponse.redirect(loginUrl);
  }

  // EPIC-11 S-11.07: validate impersonate cookie on /app/* paths. Middleware
  // runs in Edge — no DB access, only HMAC + expiry. On any failure we delete
  // the presentation cookie. The database support session remains authoritative:
  // expired/revoked support still blocks the app until explicit exit.
  if (pathname.startsWith("/app")) {
    const impCookie = request.cookies.get(IMPERSONATE_COOKIE_NAME_EDGE)?.value;
    if (impCookie) {
      const result = await verifyImpersonateCookieEdge(
        impCookie,
        env.IMPERSONATE_COOKIE_SECRET ?? "",
      );
      if (!result.valid) {
        console.warn(
          `[middleware] impersonate cookie invalid (${result.reason ?? "unknown"}) — clearing`,
        );
        response.cookies.delete(IMPERSONATE_COOKIE_NAME_EDGE);
      }
    }
  }

  // /admin/* additionally requires platform_admin (early gate — authoritative
  // check is server-side in `requirePlatformAdmin`). Skip the RPC for
  // `/admin/forbidden` (rendered to non-admins, would otherwise loop).
  if (isAdminSurface && pathname.startsWith("/admin") && pathname !== "/admin/forbidden") {
    const { data: isAdmin, error } = await supabase.rpc("fn_is_platform_admin");
    if (error || !isAdmin) {
      return NextResponse.redirect(new URL("/admin/forbidden", request.url));
    }
  }

  return response;
}

function temCookieDeSessao(request: NextRequest): boolean {
  return request.cookies.getAll().some((c) => c.name === COOKIE_NAME || c.name.startsWith(`${COOKIE_NAME}.`));
}

/**
 * O PORTÃO DO VÍNCULO SÓ AGENDA (migration 8010, `lib/auth/escopo.ts`).
 *
 * Pergunta ao banco (`fn_escopo_da_sessao`) se a sessão, na organização do
 * cookie `active_org`, é vínculo restrito — e guarda a resposta por 30 s por
 * pessoa e organização, para não somar uma ida ao banco a cada navegação de
 * quem não tem escopo nenhum (a resposta `null` também é guardada). Fora da
 * lista: tela → `/app/agenda`; API → 403 `escopo_restrito`. Falha de leitura
 * falha FECHADO só para quem já se sabe restrito; para os demais, segue (a RLS
 * continua negando o vínculo restrito de qualquer jeito).
 */
const ESCOPO_TTL_MS = 30_000;
const escopoEmCache = new Map<string, { restrito: boolean; ate: number }>();

async function sessaoRestrita(
  supabase: { rpc: (fn: string, args: Record<string, unknown>) => PromiseLike<{ data: unknown; error: unknown }> },
  userId: string,
  orgDoCookie: string | null,
): Promise<boolean> {
  const chave = `${userId}:${orgDoCookie ?? "-"}`;
  const agora = Date.now();
  const guardado = escopoEmCache.get(chave);
  if (guardado && guardado.ate > agora) return guardado.restrito;
  let data: unknown;
  let error: unknown;
  try {
    ({ data, error } = await supabase.rpc("fn_escopo_da_sessao", {
      p_org: orgDoCookie && UUID.test(orgDoCookie) ? orgDoCookie : null,
    }));
  } catch (erro) {
    error = erro;
  }
  if (error) return guardado?.restrito ?? false;
  // O escopo é um objeto jsonb; qualquer outra coisa é "sem restrição".
  const restrito = !!data && typeof data === "object" && !Array.isArray(data);
  if (escopoEmCache.size > 5000) escopoEmCache.clear();
  escopoEmCache.set(chave, { restrito, ate: agora + ESCOPO_TTL_MS });
  return restrito;
}

async function portaoDoEscopo(
  supabase: Parameters<typeof sessaoRestrita>[0],
  userId: string,
  request: NextRequest,
  requestId: string,
): Promise<NextResponse | null> {
  const orgDoCookie = request.cookies.get("active_org")?.value ?? null;
  if (!(await sessaoRestrita(supabase, userId, orgDoCookie))) return null;
  const { pathname } = request.nextUrl;
  if (caminhoLiberadoAoEscopo(pathname, request.method)) return null;
  // Server Action em tela liberada (sair, perfil, senha, MFA) passa:
  // `loadAuthUser` esconde o vínculo restrito de toda action.
  if (acaoEmTelaLiberada(pathname, request.method, request.headers.has("next-action"))) {
    return null;
  }
  if (pathname.startsWith("/api/")) {
    return new NextResponse(
      JSON.stringify({
        error: { code: CODIGO_ESCOPO_RESTRITO, message: "Este acesso é só da agenda." },
      }),
      { status: 403, headers: { "content-type": "application/json", "x-request-id": requestId } },
    );
  }
  // Server Action em tela fora da lista também cai aqui.
  return NextResponse.redirect(new URL(PAGINA_DO_ESCOPO, request.url), 303);
}

export const config = {
  matcher: [
    // Run on all paths except static assets / Next internals.
    "/((?!_next/static|_next/image|favicon.ico|robots.txt|sitemap.xml|.*\\.(?:svg|png|jpg|jpeg|gif|webp|ico|css|js)$).*)",
  ],
};
