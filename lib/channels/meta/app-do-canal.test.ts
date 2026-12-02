import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * A CHAVE DO APP DO CANAL: quem lê, quem escolhe e o que a gravação escreve.
 *
 * O que só este arquivo prova, e a rota não: a leitura tolera banco sem a coluna
 * (o piso de rollback do repositório), o patch da gravação fica VAZIO para todo
 * canal que não usa o recurso (a escrita de antes não muda um campo) e trocar a
 * credencial sem informar a chave APAGA a que o canal tinha.
 */

const ORG = "org-1";
const SESSAO = "sess-1";

type Resposta = { data: unknown; error: { code?: string; message?: string } | null };

let leitura: Resposta = { data: null, error: null };
let leituraLanca = false;
const filtros: Array<[string, unknown]> = [];
let colunasLidas = "";

const admin = {
  from: (tabela: string) => {
    expect(tabela).toBe("channel_sessions");
    const api = {
      select(colunas: string) {
        colunasLidas = colunas;
        return api;
      },
      eq(coluna: string, valor: unknown) {
        filtros.push([coluna, valor]);
        return api;
      },
      async maybeSingle() {
        if (leituraLanca) throw new Error("rede caiu");
        return leitura;
      },
    };
    return api;
  },
} as never;

const cifrar = vi.fn(async (_admin: unknown, claro: string): Promise<string | null> => `cifra(${claro})`);
const decifrar = vi.fn(async (_admin: unknown, _cifrado: string): Promise<string | null> => null);

vi.mock("@/lib/webhooks/secrets", () => ({
  encryptWebhookSecret: (a: unknown, claro: string) => cifrar(a, claro),
  decryptWebhookSecret: (a: unknown, cifrado: string) => decifrar(a, cifrado),
}));
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: () => admin }));
vi.mock("@/lib/channels/meta/app", () => ({
  appDaMeta: async () => ({ appSecret: "chave-da-instalacao", verifyToken: "token" }),
}));
vi.mock("@/lib/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import {
  COLUNA_DA_CHAVE_DO_APP_DO_CANAL,
  chaveQueAssinaAsEntregas,
  ehColunaDaChaveDoAppAusente,
  esquecerChavesDeAppDeCanal,
  lerChaveCifradaDoAppDoCanal,
  patchDaChaveDoAppDoCanal,
} from "./app-do-canal";

beforeEach(() => {
  leitura = { data: null, error: null };
  leituraLanca = false;
  filtros.length = 0;
  colunasLidas = "";
  cifrar.mockClear();
  decifrar.mockReset();
  decifrar.mockResolvedValue(null);
  esquecerChavesDeAppDeCanal();
});

describe("lerChaveCifradaDoAppDoCanal", () => {
  it("lê só a coluna da chave, filtrando organização e sessão", async () => {
    leitura = { data: { [COLUNA_DA_CHAVE_DO_APP_DO_CANAL]: "\\xABC" }, error: null };

    const cifrado = await lerChaveCifradaDoAppDoCanal(admin, { organizationId: ORG, channelSessionId: SESSAO });

    expect(cifrado).toBe("\\xABC");
    expect(colunasLidas).toBe(COLUNA_DA_CHAVE_DO_APP_DO_CANAL);
    expect(filtros).toEqual([
      ["organization_id", ORG],
      ["id", SESSAO],
    ]);
  });

  it("coluna nula é `null`: o canal usa o app da instalação", async () => {
    leitura = { data: { [COLUNA_DA_CHAVE_DO_APP_DO_CANAL]: null }, error: null };
    expect(await lerChaveCifradaDoAppDoCanal(admin, { organizationId: ORG, channelSessionId: SESSAO })).toBeNull();
  });

  it("banco sem a coluna (42703) é `null`, e não um erro", async () => {
    leitura = {
      data: null,
      error: { code: "42703", message: `column channel_sessions.${COLUNA_DA_CHAVE_DO_APP_DO_CANAL} does not exist` },
    };
    expect(await lerChaveCifradaDoAppDoCanal(admin, { organizationId: ORG, channelSessionId: SESSAO })).toBeNull();
  });

  it("nunca lança: leitura que estoura também é `null`", async () => {
    leituraLanca = true;
    expect(await lerChaveCifradaDoAppDoCanal(admin, { organizationId: ORG, channelSessionId: SESSAO })).toBeNull();
  });

  it("sem organização ou sem sessão não consulta nada", async () => {
    expect(await lerChaveCifradaDoAppDoCanal(admin, { organizationId: "", channelSessionId: SESSAO })).toBeNull();
    expect(await lerChaveCifradaDoAppDoCanal(admin, { organizationId: ORG, channelSessionId: "" })).toBeNull();
    expect(filtros).toHaveLength(0);
  });
});

describe("ehColunaDaChaveDoAppAusente", () => {
  it("reconhece a recusa do Postgres e a do cache de schema do PostgREST", () => {
    const mensagem = `Could not find the '${COLUNA_DA_CHAVE_DO_APP_DO_CANAL}' column of 'channel_sessions'`;
    expect(ehColunaDaChaveDoAppAusente({ code: "42703", message: mensagem })).toBe(true);
    expect(ehColunaDaChaveDoAppAusente({ code: "PGRST204", message: mensagem })).toBe(true);
  });

  it("não confunde com a ausência de OUTRA coluna nem com outro erro", () => {
    expect(ehColunaDaChaveDoAppAusente({ code: "42703", message: "column archived_at does not exist" })).toBe(false);
    expect(ehColunaDaChaveDoAppAusente({ code: "23505", message: COLUNA_DA_CHAVE_DO_APP_DO_CANAL })).toBe(false);
    expect(ehColunaDaChaveDoAppAusente(null)).toBe(false);
  });
});

describe("chaveQueAssinaAsEntregas", () => {
  it("canal sem chave própria: a da instalação, sem decifrar nada", async () => {
    expect(await chaveQueAssinaAsEntregas({ id: SESSAO, appSecretCifrado: null })).toBe("chave-da-instalacao");
    expect(await chaveQueAssinaAsEntregas({ id: SESSAO })).toBe("chave-da-instalacao");
    expect(decifrar).not.toHaveBeenCalled();
  });

  it("canal com chave própria: a dele", async () => {
    decifrar.mockResolvedValue("chave-do-canal");
    expect(await chaveQueAssinaAsEntregas({ id: SESSAO, appSecretCifrado: "\\xABC" })).toBe("chave-do-canal");
  });

  it("chave que não decifra: `null`, e NUNCA a da instalação", async () => {
    decifrar.mockResolvedValue(null);
    expect(await chaveQueAssinaAsEntregas({ id: SESSAO, appSecretCifrado: "\\xABC" })).toBeNull();
  });

  it("cifra que lança também é `null`, e não derruba a entrega em 500", async () => {
    decifrar.mockRejectedValue(new Error("rpc fora do ar"));
    expect(await chaveQueAssinaAsEntregas({ id: SESSAO, appSecretCifrado: "\\xABC" })).toBeNull();
  });

  it("a rajada não paga uma decifra por entrega; cifra nova não reaproveita a antiga", async () => {
    decifrar.mockResolvedValue("chave-do-canal");
    await chaveQueAssinaAsEntregas({ id: SESSAO, appSecretCifrado: "\\xABC" });
    await chaveQueAssinaAsEntregas({ id: SESSAO, appSecretCifrado: "\\xABC" });
    expect(decifrar).toHaveBeenCalledTimes(1);

    // Trocar a chave do canal produz OUTRO cifrado: é isso que dispensa invalidação.
    decifrar.mockResolvedValue("chave-nova");
    expect(await chaveQueAssinaAsEntregas({ id: SESSAO, appSecretCifrado: "\\xDEF" })).toBe("chave-nova");
    expect(decifrar).toHaveBeenCalledTimes(2);
  });

  it("falha de decifra não fica memorizada: a entrega seguinte tenta de novo", async () => {
    decifrar.mockResolvedValue(null);
    await chaveQueAssinaAsEntregas({ id: SESSAO, appSecretCifrado: "\\xABC" });
    decifrar.mockResolvedValue("chave-do-canal");
    expect(await chaveQueAssinaAsEntregas({ id: SESSAO, appSecretCifrado: "\\xABC" })).toBe("chave-do-canal");
  });
});

describe("patchDaChaveDoAppDoCanal", () => {
  it("chave informada: grava a CIFRA, nunca o texto claro", async () => {
    const r = await patchDaChaveDoAppDoCanal(admin, {
      organizationId: ORG,
      channelSessionId: null,
      appSecret: "  chave-do-app-da-empresa  ",
    });

    expect(r).toEqual({
      ok: true,
      patch: { [COLUNA_DA_CHAVE_DO_APP_DO_CANAL]: "cifra(chave-do-app-da-empresa)" },
      appProprio: true,
    });
  });

  it("chave informada e cifra indisponível: recusa, em vez de gravar em claro", async () => {
    cifrar.mockResolvedValueOnce(null);
    const r = await patchDaChaveDoAppDoCanal(admin, { organizationId: ORG, channelSessionId: SESSAO, appSecret: "chave" });
    expect(r).toEqual({ ok: false, motivo: "cifra_indisponivel" });
  });

  it("canal novo sem chave: patch vazio, e nenhuma consulta", async () => {
    const r = await patchDaChaveDoAppDoCanal(admin, { organizationId: ORG, channelSessionId: null });
    expect(r).toEqual({ ok: true, patch: {}, appProprio: false });
    expect(filtros).toHaveLength(0);
  });

  it("reconexão sem chave de canal que NÃO tinha chave: patch vazio (a escrita de antes não muda)", async () => {
    leitura = { data: { [COLUNA_DA_CHAVE_DO_APP_DO_CANAL]: null }, error: null };
    const r = await patchDaChaveDoAppDoCanal(admin, { organizationId: ORG, channelSessionId: SESSAO, appSecret: "" });
    expect(r).toEqual({ ok: true, patch: {}, appProprio: false });
  });

  it("reconexão sem chave de canal que TINHA chave: apaga a antiga", async () => {
    // Token novo sem chave é token do app da instalação. Manter a chave antiga
    // faria toda entrega morrer em 401.
    leitura = { data: { [COLUNA_DA_CHAVE_DO_APP_DO_CANAL]: "\\xANTIGA" }, error: null };
    const r = await patchDaChaveDoAppDoCanal(admin, { organizationId: ORG, channelSessionId: SESSAO });
    expect(r).toEqual({ ok: true, patch: { [COLUNA_DA_CHAVE_DO_APP_DO_CANAL]: null }, appProprio: false });
  });

  it("reconexão sem chave em banco sem a coluna: patch vazio, a conexão segue", async () => {
    leitura = {
      data: null,
      error: { code: "42703", message: `column channel_sessions.${COLUNA_DA_CHAVE_DO_APP_DO_CANAL} does not exist` },
    };
    const r = await patchDaChaveDoAppDoCanal(admin, { organizationId: ORG, channelSessionId: SESSAO });
    expect(r).toEqual({ ok: true, patch: {}, appProprio: false });
  });
});
