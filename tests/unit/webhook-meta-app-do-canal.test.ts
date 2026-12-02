import { createHmac } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * O CANAL COM APP PRÓPRIO É CONFERIDO COM A CHAVE DELE — E SÓ COM ELA.
 *
 * ─── O defeito que isto fecha ───────────────────────────────────────────────
 *
 * A instalação guardava um app da Meta só, e a rota conferia toda entrega com a
 * chave secreta dele. Um número ligado pelo app da própria empresa (o caminho
 * que não depende do acesso avançado) conectava, enviava e NÃO recebia: a Meta
 * assina com a chave do app inscrito na conta, e toda entrega morria em
 * `401 invalid_signature`, sem sintoma na tela.
 *
 * ─── Por que um teste de ROTA ───────────────────────────────────────────────
 *
 * `lib/channels/meta/app-do-canal.test.ts` prova a escolha da chave isolada. Ele
 * não prova que a rota PERGUNTA por ela: continuar chamando `appDaMeta()` direto
 * ficaria verde ali. Aqui se mede o que a Meta enxerga, status e ingestão, nos
 * dois sentidos: a chave do canal passa, e a da instalação deixa de passar para
 * aquele canal.
 */

const WABA = "2434045433735175";
const CHAVE_DO_CANAL = "chave-secreta-do-app-do-canal";
const CHAVE_DA_INSTALACAO = "chave-secreta-do-app-da-instalacao";
const CIFRA_DO_CANAL = "\\xCHAVE_DO_CANAL_CIFRADA";
const ingeridos: unknown[] = [];

/** O que a resolução da sessão devolve em cada caso. */
let sessao: { id: string; organizationId: string; wabaId: string; appSecretCifrado?: string | null };
let decifrado: Record<string, string | null> = {};

vi.mock("@/lib/channels/meta/session", () => ({
  metaSessionByWebhookToken: async () => sessao,
}));

vi.mock("@/lib/channels/meta/ingest", () => ({
  ingestMetaInbound: async (_a: unknown, e: unknown) => {
    ingeridos.push(e);
    return { status: "ingested" };
  },
}));

vi.mock("@/lib/channels/meta/app", () => ({
  appDaMeta: async () => ({ appSecret: CHAVE_DA_INSTALACAO, verifyToken: "token-da-instalacao" }),
}));

vi.mock("@/lib/supabase/admin", () => ({
  createAdminClient: () => ({
    from: () => ({ update: () => ({ eq: () => ({ eq: () => ({ eq: () => ({ eq: async () => ({}) }) }) }) }) }),
  }),
}));

vi.mock("@/lib/webhooks/secrets", () => ({
  decryptWebhookSecret: async (_admin: unknown, cifrado: string) => decifrado[cifrado] ?? null,
}));

vi.mock("@/lib/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { esquecerChavesDeAppDeCanal } from "@/lib/channels/meta/app-do-canal";
import { POST } from "@/app/api/v1/webhooks/meta/[token]/route";

const ctx = { params: Promise.resolve({ token: "token-de-teste" }) } as never;

/** Um POST assinado com a chave informada: é o que a Meta entrega. */
function entrega(chave: string) {
  const cru = JSON.stringify({
    object: "whatsapp_business_account",
    entry: [
      {
        id: WABA,
        changes: [
          {
            field: "messages",
            value: {
              metadata: { phone_number_id: "123" },
              messages: [{ id: "wamid.1", from: "5511999999999", type: "text", text: { body: "oi" } }],
            },
          },
        ],
      },
    ],
  });
  return {
    text: async () => cru,
    headers: new Headers({
      "x-hub-signature-256": `sha256=${createHmac("sha256", chave).update(cru, "utf8").digest("hex")}`,
    }),
  } as never;
}

beforeEach(() => {
  sessao = { id: "sess-1", organizationId: "org-1", wabaId: WABA, appSecretCifrado: null };
  decifrado = {};
  ingeridos.length = 0;
  esquecerChavesDeAppDeCanal();
});

afterEach(() => {
  esquecerChavesDeAppDeCanal();
});

describe("canal com app próprio", () => {
  beforeEach(() => {
    sessao.appSecretCifrado = CIFRA_DO_CANAL;
    decifrado = { [CIFRA_DO_CANAL]: CHAVE_DO_CANAL };
  });

  it("entrega assinada com a chave do canal: 200 e a mensagem é ingerida", async () => {
    const res = await POST(entrega(CHAVE_DO_CANAL), ctx);

    expect(res.status).toBe(200);
    expect(ingeridos).toHaveLength(1);
  });

  it("entrega assinada com a chave da INSTALAÇÃO não passa neste canal", async () => {
    // Aceitar as duas transformaria a exceção em "qualquer uma serve": quem
    // conhece a chave da instalação escreveria num canal que declarou outro app.
    const res = await POST(entrega(CHAVE_DA_INSTALACAO), ctx);

    expect(res.status).toBe(401);
    expect(ingeridos).toHaveLength(0);
  });

  it("chave do canal que não decifra: a entrega é recusada, sem cair na da instalação", async () => {
    decifrado = {};

    const comADoCanal = await POST(entrega(CHAVE_DO_CANAL), ctx);
    const comADaInstalacao = await POST(entrega(CHAVE_DA_INSTALACAO), ctx);

    expect(comADoCanal.status).toBe(401);
    expect(comADaInstalacao.status).toBe(401);
    expect(ingeridos).toHaveLength(0);
  });
});

describe("canal sem app próprio continua no app da instalação", () => {
  it("entrega assinada com a chave da instalação: 200, como sempre", async () => {
    const res = await POST(entrega(CHAVE_DA_INSTALACAO), ctx);

    expect(res.status).toBe(200);
    expect(ingeridos).toHaveLength(1);
  });

  it("sessão resolvida sem o campo (banco anterior à 8001): mesma resposta", async () => {
    delete sessao.appSecretCifrado;

    const res = await POST(entrega(CHAVE_DA_INSTALACAO), ctx);

    expect(res.status).toBe(200);
    expect(ingeridos).toHaveLength(1);
  });

  it("entrega assinada com a chave de outro app qualquer: 401", async () => {
    const res = await POST(entrega(CHAVE_DO_CANAL), ctx);

    expect(res.status).toBe(401);
    expect(ingeridos).toHaveLength(0);
  });
});
