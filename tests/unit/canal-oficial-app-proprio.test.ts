/**
 * A aba API Oficial grava a CHAVE DO APP DO CANAL junto do token (migration 8001).
 *
 * `lib/channels/meta/app-do-canal.test.ts` prova o patch isolado. O que só a
 * ROTA prova:
 *
 * - a chave entra na MESMA escrita do token (um canal com o token de um app e a
 *   chave de outro envia e nunca recebe), cifrada, e o texto claro não aparece
 *   em escrita nenhuma;
 * - quem não informa a chave grava exatamente o que gravava antes;
 * - trocar a credencial sem a chave APAGA a que o canal tinha;
 * - num banco anterior à 8001, informar a chave é recusado com o motivo e NADA
 *   é gravado, em vez de conectar um canal que não receberia;
 * - o GET diz que o canal tem app próprio e não devolve a chave, nem cifrada.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

import { GET, POST } from "@/app/api/v1/channels/official/route";

const ORG = "org-1";
const USER = "user-1";
const NUMERO = "111222333444555";
const WABA = "999888777666555";
const TOKEN = "EAAG-token-de-usuario-de-sistema";
const CHAVE = "0123456789abcdef0123456789abcdef";
const COLUNA = "meta_app_secret_encrypted";

type Linha = Record<string, unknown>;

interface Chamada {
  tabela: string;
  op: "select" | "update" | "insert";
  patch: Linha | null;
  colunas: string;
  filtros: Array<[string, unknown]>;
}

/** Dublê do client de service role: registra o que foi lido e escrito, na ordem. */
function banco(
  opts: {
    /** A linha do canal oficial que já existe na organização, se houver. */
    existente?: Linha | null;
    /** O banco não tem a coluna da 8001: a escrita que a cita é recusada. */
    semAColuna?: boolean;
  } = {},
) {
  const chamadas: Chamada[] = [];
  const recusa = {
    data: null,
    error: { code: "PGRST204", message: `Could not find the '${COLUNA}' column of 'channel_sessions' in the schema cache` },
  };

  function no(
    tabela: string,
    op: Chamada["op"],
    patch: Linha | null,
    resultado: (c: Chamada) => Promise<{ data: unknown; error: unknown }>,
  ) {
    const chamada: Chamada = { tabela, op, patch, colunas: "", filtros: [] };
    chamadas.push(chamada);
    const api = {
      select(colunas?: string) {
        chamada.colunas = colunas ?? "";
        return api;
      },
      eq(coluna: string, valor: unknown) {
        chamada.filtros.push([coluna, valor]);
        return api;
      },
      is(coluna: string, valor: unknown) {
        chamada.filtros.push([coluna, valor]);
        return api;
      },
      maybeSingle() {
        return resultado(chamada);
      },
      then<T>(ok: (v: unknown) => T, falha?: (e: unknown) => T) {
        return resultado(chamada).then(ok, falha);
      },
    };
    return api;
  }

  const client = {
    from(tabela: string) {
      return {
        select: (colunas?: string) =>
          no(tabela, "select", null, async (c) => {
            if (opts.semAColuna && c.colunas.includes(COLUNA)) {
              return { data: null, error: { code: "42703", message: `column channel_sessions.${COLUNA} does not exist` } };
            }
            return { data: opts.existente ?? null, error: null };
          }).select(colunas),
        insert: (patch: Linha) =>
          no(tabela, "insert", patch, async () =>
            opts.semAColuna && COLUNA in patch
              ? recusa
              : { data: { id: "sessao-nova", webhook_path_token: "tok-do-caminho" }, error: null },
          ),
        update: (patch: Linha) =>
          no(tabela, "update", patch, async () =>
            opts.semAColuna && COLUNA in patch ? recusa : { data: null, error: null },
          ),
      };
    },
  };

  return { client, chamadas };
}

let fake = banco();

const registrarWebhookDaSessao = vi.hoisted(() => vi.fn(async () => null));

vi.mock("@/lib/auth/require-role", () => ({
  requireRole: vi.fn(async () => ({
    ok: true,
    org: { orgId: ORG },
    user: { id: USER, idioma: "pt-BR", is_platform_admin: false, support: false },
  })),
}));
vi.mock("@/lib/impersonate/support", () => ({ requireSupportWrite: vi.fn(async () => null) }));
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: vi.fn(() => fake.client) }));
vi.mock("@/lib/channels/meta/validate-credentials", () => ({
  validateMetaCredentials: vi.fn(async () => ({
    ok: true,
    displayPhoneNumber: "5511999998888",
    verifiedName: "Loja",
    qualityRating: "GREEN",
  })),
}));
vi.mock("@/lib/webhooks/secrets", () => ({
  encryptWebhookSecret: vi.fn(async (_admin: unknown, claro: string) => `cifra(${claro.length})`),
  decryptWebhookSecret: vi.fn(async () => null),
}));
vi.mock("@/lib/channels/meta/app", () => ({
  appDaMeta: vi.fn(async () => ({ appSecret: null, verifyToken: null })),
  appDaMetaDoAmbiente: vi.fn(() => ({ appSecret: null, verifyToken: null })),
  embeddedSignupDaInstalacao: vi.fn(async () => null),
}));
vi.mock("@/lib/channels/meta/webhook-da-sessao", () => ({
  registrarWebhookDaSessao,
  COLUNAS_DO_DESFECHO_DO_WEBHOOK: "meta_webhook_override_uri",
}));
vi.mock("@/lib/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

function pedido(corpo: Linha): NextRequest {
  return new NextRequest("https://crm.exemplo.com/api/v1/channels/official", {
    method: "POST",
    headers: { "content-type": "application/json", origin: "https://crm.exemplo.com" },
    body: JSON.stringify(corpo),
  });
}

const base = { phone_number_id: NUMERO, waba_id: WABA, token: TOKEN };

/** As escritas na linha do canal, sem a da origem (que é um update à parte). */
function escritasDoCanal() {
  return fake.chamadas.filter(
    (c) => c.op !== "select" && c.patch && !("meta_connection_origin" in c.patch),
  );
}

beforeEach(() => {
  fake = banco();
  vi.clearAllMocks();
});

describe("conectar informando a chave secreta do app do número", () => {
  it("canal novo: a cifra da chave entra no MESMO insert do token", async () => {
    const res = await POST(pedido({ ...base, app_secret: CHAVE }));
    const corpo = (await res.json()) as { data: { connected: boolean; appProprio: boolean } };

    expect(res.status).toBe(200);
    expect(corpo.data.connected).toBe(true);
    expect(corpo.data.appProprio).toBe(true);

    const escritas = escritasDoCanal();
    expect(escritas).toHaveLength(1);
    expect(escritas[0]?.op).toBe("insert");
    expect(escritas[0]?.patch?.[COLUNA]).toBe(`cifra(${CHAVE.length})`);
    expect(escritas[0]?.patch?.meta_token_encrypted).toBe(`cifra(${TOKEN.length})`);
  });

  it("o texto claro da chave não aparece em escrita nenhuma, nem na resposta", async () => {
    const res = await POST(pedido({ ...base, app_secret: CHAVE }));
    const resposta = await res.text();

    expect(resposta).not.toContain(CHAVE);
    for (const c of fake.chamadas) {
      expect(JSON.stringify(c.patch ?? {})).not.toContain(CHAVE);
    }
  });

  it("reconexão: a chave nova entra no update que troca o token", async () => {
    fake = banco({ existente: { id: "sessao-1", webhook_path_token: "tok", display_name: "Loja", metadata: {} } });

    const res = await POST(pedido({ ...base, app_secret: CHAVE }));

    expect(res.status).toBe(200);
    const escritas = escritasDoCanal();
    expect(escritas).toHaveLength(1);
    expect(escritas[0]?.op).toBe("update");
    expect(escritas[0]?.patch?.[COLUNA]).toBe(`cifra(${CHAVE.length})`);
  });

  it("chave curta demais é recusada com o motivo DELA, e nada é gravado", async () => {
    const res = await POST(pedido({ ...base, app_secret: "curta" }));
    const corpo = (await res.json()) as { error: { message: string } };

    expect(res.status).toBe(422);
    expect(corpo.error.message).toContain("chave secreta do aplicativo");
    expect(fake.chamadas).toHaveLength(0);
  });

  it("banco anterior à 8001: recusa com instrução, nada fica gravado e o webhook não é registrado", async () => {
    fake = banco({ semAColuna: true });

    const res = await POST(pedido({ ...base, app_secret: CHAVE }));
    const corpo = (await res.json()) as { error: { message: string } };

    expect(res.status).toBe(422);
    expect(corpo.error.message).toContain("Nada foi gravado");
    // A única escrita tentada é a que o banco recusou; a da origem não chega a sair.
    expect(fake.chamadas.filter((c) => c.op !== "select")).toHaveLength(1);
    expect(registrarWebhookDaSessao).not.toHaveBeenCalled();
  });
});

describe("conectar SEM a chave continua como antes", () => {
  it("canal novo: o insert não cita a coluna, e a resposta diz que não há app próprio", async () => {
    const res = await POST(pedido(base));
    const corpo = (await res.json()) as { data: { appProprio: boolean } };

    expect(res.status).toBe(200);
    expect(corpo.data.appProprio).toBe(false);
    expect(escritasDoCanal()[0]?.patch).not.toHaveProperty(COLUNA);
  });

  it("campo em branco é o mesmo que campo ausente", async () => {
    const res = await POST(pedido({ ...base, app_secret: "   " }));

    expect(res.status).toBe(200);
    expect(escritasDoCanal()[0]?.patch).not.toHaveProperty(COLUNA);
  });

  it("reconexão de canal que não tinha chave: o update não cita a coluna", async () => {
    fake = banco({ existente: { id: "sessao-1", webhook_path_token: "tok", display_name: "Loja", metadata: {} } });

    const res = await POST(pedido(base));

    expect(res.status).toBe(200);
    expect(escritasDoCanal()[0]?.patch).not.toHaveProperty(COLUNA);
  });

  it("reconexão de canal que TINHA chave: o update a apaga junto com a troca do token", async () => {
    fake = banco({
      existente: {
        id: "sessao-1",
        webhook_path_token: "tok",
        display_name: "Loja",
        metadata: {},
        [COLUNA]: "\\xCHAVE_ANTIGA",
      },
    });

    const res = await POST(pedido(base));
    const corpo = (await res.json()) as { data: { appProprio: boolean } };

    expect(res.status).toBe(200);
    expect(corpo.data.appProprio).toBe(false);
    const escrita = escritasDoCanal()[0];
    expect(escrita?.op).toBe("update");
    expect(escrita?.patch).toHaveProperty(COLUNA, null);
  });

  it("banco anterior à 8001: conectar sem a chave funciona, sem citar a coluna em escrita nenhuma", async () => {
    fake = banco({
      semAColuna: true,
      existente: { id: "sessao-1", webhook_path_token: "tok", display_name: "Loja", metadata: {} },
    });

    const res = await POST(pedido(base));

    expect(res.status).toBe(200);
    for (const c of fake.chamadas.filter((x) => x.op !== "select")) {
      expect(c.patch).not.toHaveProperty(COLUNA);
    }
  });
});

describe("o GET diz que há app próprio e não devolve a chave", () => {
  const consulta = () => new NextRequest("https://crm.exemplo.com/api/v1/channels/official");

  it("canal com chave: `appProprio: true`, e a cifra não sai na resposta", async () => {
    fake = banco({
      existente: {
        id: "sessao-1",
        meta_phone_number_id: NUMERO,
        meta_waba_id: WABA,
        meta_token_encrypted: "\\xTOKEN",
        webhook_path_token: "tok",
        status: "WORKING",
        [COLUNA]: "\\xCHAVE_DO_CANAL",
      },
    });

    const res = await GET(consulta());
    const texto = await res.text();

    expect(res.status).toBe(200);
    expect(JSON.parse(texto).data.appProprio).toBe(true);
    expect(texto).not.toContain("CHAVE_DO_CANAL");
  });

  it("canal sem chave, ou banco sem a coluna: `appProprio: false`", async () => {
    const linha = {
      id: "sessao-1",
      meta_phone_number_id: NUMERO,
      meta_waba_id: WABA,
      meta_token_encrypted: "\\xTOKEN",
      webhook_path_token: "tok",
      status: "WORKING",
    };

    fake = banco({ existente: linha });
    expect((await (await GET(consulta())).json()).data.appProprio).toBe(false);

    fake = banco({ existente: linha, semAColuna: true });
    const semColuna = await GET(consulta());
    expect(semColuna.status).toBe(200);
    expect((await semColuna.json()).data.appProprio).toBe(false);
  });
});
