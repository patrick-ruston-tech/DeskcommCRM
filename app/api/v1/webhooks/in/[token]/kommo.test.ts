import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  argumentos,
  bancoFalso,
  operacao,
  valorDoFiltro,
  type BancoFalso,
  type Cadeia,
  type Resposta,
} from "@/tests/helpers/banco-falso-da-cobranca";

/**
 * WEBHOOK DO KOMMO NA CAPTAÇÃO (fork, migration 8003).
 *
 * O Kommo manda `application/x-www-form-urlencoded` só com ids
 * (`leads[add][0][id]`, `leads[status][0][id]`, `account[subdomain]`). A fonte
 * com token do Kommo busca lead e contato na API v4 e o lead entra pelo caminho
 * de sempre: contato deduplicado por telefone (E.164) e e-mail, funil e etapa
 * da fonte, `external_id = kommo:<sub>:<id>` (o reenvio não duplica) e NENHUMA
 * autorização de IA. Aqui o `fetch` do Kommo é de mentira: nada sai para a rede.
 */

const h = vi.hoisted(() => ({
  registrar: vi.fn(async (..._args: unknown[]) => undefined),
  criarLead: vi.fn(async (..._args: unknown[]) => ({ id: "lead-novo" })),
  atualizarLead: vi.fn(async (..._args: unknown[]) => ({ id: "lead-existente" })),
  moverLead: vi.fn(async (..._args: unknown[]) => ({ id: "lead-existente" })),
  autorizarCaptacaoParaIA: vi.fn(async () => true),
  autorizarContatoParaIA: vi.fn(async () => undefined),
  banco: undefined as unknown as BancoFalso,
}));

vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: () => h.banco.cliente }));
vi.mock("@/lib/ai/dispatcher/rate-limit", () => ({ checkRateLimit: async () => ({ allowed: true }) }));
vi.mock("@/lib/audit", () => ({ audit: vi.fn(async () => undefined) }));
vi.mock("@/lib/webhooks/captacao", async (original) => ({
  ...(await original<Record<string, unknown>>()),
  registrarCaptacao: h.registrar,
}));
vi.mock("@/lib/webhooks/secrets", () => ({
  decryptWebhookSecret: async (_admin: unknown, cifrado: string) =>
    cifrado === "\\xcifrado-do-kommo" ? "token-de-longa-duracao-do-kommo-0000000000" : null,
}));
vi.mock("@/app/api/v1/leads/_handler", () => ({
  createLeadHandler: h.criarLead,
  updateLeadHandler: h.atualizarLead,
  moveLeadHandler: h.moverLead,
}));
vi.mock("@/lib/ai/elegibilidade/formulario", async (original) => ({
  ...(await original<Record<string, unknown>>()),
  autorizarCaptacaoParaIA: h.autorizarCaptacaoParaIA,
}));
vi.mock("@/lib/ai/elegibilidade/autorizacao", () => ({ autorizarContatoParaIA: h.autorizarContatoParaIA }));
vi.mock("@/lib/dev/kick-local-pipeline", () => ({ kickLocalPipeline: async () => undefined }));

import { POST } from "./route";

const ORG = "org-hair-teste";
const TOKEN = "token-da-fonte-kommo-0001";

const FONTE = {
  id: "fonte-kommo",
  name: "Kommo · Lead Ads",
  organization_id: ORG,
  secret_encrypted: null,
  default_pipeline_id: "pipe-1",
  default_stage_id: "stage-entrada",
  field_map: {},
  form_fields: [],
  redirect_to: null,
  is_active: true,
  authorize_ai_on_capture: false,
  update_existing_lead_on_capture: false,
  reuse_open_lead_on_capture: false,
  kommo_subdomain: "clinicateste",
  kommo_token_encrypted: "\\xcifrado-do-kommo",
};

const LEAD_DO_KOMMO = {
  id: 4242,
  name: "Lead Ads #4242",
  pipeline_id: 9,
  status_id: 55,
  custom_fields_values: [
    { field_code: "UTM_SOURCE", values: [{ value: "facebook" }] },
    { field_code: "UTM_CAMPAIGN", values: [{ value: "transplante-dez" }] },
  ],
  _embedded: { contacts: [{ id: 777, is_main: true }] },
};

const CONTATO_DO_KOMMO = {
  id: 777,
  name: "Maria Teste",
  custom_fields_values: [
    { field_code: "PHONE", values: [{ value: "(11) 98888-7777", enum_code: "WORK" }] },
    { field_code: "EMAIL", values: [{ value: "maria@exemplo.com" }] },
  ],
};

interface Mundo {
  fonte: Record<string, unknown>;
  contatoExistente: Record<string, unknown> | null;
  porExternalId: Record<string, unknown> | null;
  kommo: (url: string) => Response;
}
let m: Mundo;
let fetchFalso: ReturnType<typeof vi.fn>;

function json(corpo: unknown, status = 200): Response {
  return new Response(JSON.stringify(corpo), { status, headers: { "content-type": "application/json" } });
}

function kommoNormal(url: string): Response {
  if (url.includes("/api/v4/leads/4242")) return json(LEAD_DO_KOMMO);
  if (url.includes("/api/v4/contacts/777")) return json(CONTATO_DO_KOMMO);
  return new Response(null, { status: 204 });
}

function responder(c: Cadeia): Resposta {
  if (c.tabela === "webhook_sources") return { data: m.fonte };
  if (c.tabela === "contacts") {
    if (operacao(c) === "insert") return { data: { id: "contato-novo" } };
    const colunas = String(argumentos(c, "select")?.[0] ?? "");
    if (colunas.includes("is_anonymized")) return { data: { is_anonymized: false } };
    if (valorDoFiltro(c, "eq", "email_normalized") !== undefined) return { data: null };
    return { data: m.contatoExistente ? [m.contatoExistente] : [] };
  }
  if (c.tabela === "crm_leads") {
    if (valorDoFiltro(c, "eq", "external_id") !== undefined) return { data: m.porExternalId };
    return { data: null };
  }
  return { data: null };
}

/** O corpo como o Kommo manda: form-urlencoded, com colchetes. */
async function avisoDoKommo(campos: Record<string, string>): Promise<Response> {
  const req = new NextRequest(`http://localhost/api/v1/webhooks/in/${TOKEN}`, {
    method: "POST",
    body: new URLSearchParams(campos).toString(),
    headers: { "content-type": "application/x-www-form-urlencoded" },
  });
  return (await POST(req, { params: Promise.resolve({ token: TOKEN }) })) as Response;
}

const LEAD_ADICIONADO = {
  "leads[add][0][id]": "4242",
  "leads[add][0][status_id]": "55",
  "leads[add][0][pipeline_id]": "9",
  "account[subdomain]": "clinicateste",
  "account[id]": "31000000",
};

const LEAD_MUDOU_DE_ETAPA = {
  "leads[status][0][id]": "4242",
  "leads[status][0][status_id]": "56",
  "leads[status][0][old_status_id]": "55",
  "leads[status][0][pipeline_id]": "9",
  "account[subdomain]": "clinicateste",
};

const motivos = () =>
  (h.registrar.mock.calls as unknown as Array<[unknown, { outcome?: string; rejectReason?: string }]>).map(
    ([, c]) => `${c.outcome}:${c.rejectReason ?? ""}`,
  );

beforeEach(() => {
  vi.clearAllMocks();
  h.criarLead.mockResolvedValue({ id: "lead-novo" });
  m = { fonte: { ...FONTE }, contatoExistente: null, porExternalId: null, kommo: kommoNormal };
  fetchFalso = vi.fn(async (url: string | URL) => m.kommo(String(url)));
  vi.stubGlobal("fetch", fetchFalso);
  h.banco = bancoFalso(responder, () => ({}));
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("filtro por funil do Kommo (field_map.kommo_funis)", () => {
  it("lead de outro funil não vira card e não entra em Leads recebidos", async () => {
    m.fonte = { ...FONTE, field_map: { kommo_funis: ["14501323"] } };
    const res = await avisoDoKommo(LEAD_ADICIONADO);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ data: { lead_ids: [], ignorados_por_funil: 1 } });
    expect(h.criarLead).not.toHaveBeenCalled();
    expect(motivos()).toEqual([]);
  });

  it("lead do funil aceito entra normalmente", async () => {
    m.fonte = { ...FONTE, field_map: { kommo_funis: ["9"] } };
    const res = await avisoDoKommo(LEAD_ADICIONADO);
    expect(await res.json()).toEqual({ data: { lead_ids: ["lead-novo"], ignorados_por_funil: 0 } });
  });
});

describe("webhook do Kommo cria o lead na fonte", () => {
  it("⭐ lead adicionado: busca lead e contato no Kommo e cria o card no funil e etapa da fonte", async () => {
    const res = await avisoDoKommo(LEAD_ADICIONADO);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ data: { lead_ids: ["lead-novo"], ignorados_por_funil: 0 } });

    const urls = fetchFalso.mock.calls.map(([u]) => String(u));
    expect(urls).toEqual([
      "https://clinicateste.kommo.com/api/v4/leads/4242?with=contacts",
      "https://clinicateste.kommo.com/api/v4/contacts/777",
    ]);
    const init = fetchFalso.mock.calls[0]?.[1] as RequestInit;
    expect((init.headers as Record<string, string>).Authorization).toBe(
      "Bearer token-de-longa-duracao-do-kommo-0000000000",
    );

    expect(h.criarLead).toHaveBeenCalledTimes(1);
    const entrada = h.criarLead.mock.calls[0]?.[2] as Record<string, unknown>;
    expect(entrada).toMatchObject({
      pipeline_id: "pipe-1",
      stage_id: "stage-entrada",
      title: "Maria Teste",
      contact_id: "contato-novo",
      source: "webhook",
      webhook_source_id: "fonte-kommo",
      external_id: "kommo:clinicateste:4242",
    });
    expect(entrada.source_metadata).toMatchObject({
      utm_source: "facebook",
      utm_campaign: "transplante-dez",
      utm_medium: "lead_ads",
    });

    // Contato novo com o telefone em E.164 e o e-mail.
    const insercao = h.banco.cadeias.find((c) => c.tabela === "contacts" && operacao(c) === "insert");
    expect(argumentos(insercao!, "insert")?.[0]).toMatchObject({
      organization_id: ORG,
      phone_number: "+5511988887777",
    });
    expect(motivos()).toEqual(["criado:"]);
  });

  it("⭐ IA NÃO é autorizada: a fonte do Kommo não tem assinatura nem autorização de IA", async () => {
    await avisoDoKommo(LEAD_ADICIONADO);
    expect(h.autorizarCaptacaoParaIA).not.toHaveBeenCalled();
    expect(h.autorizarContatoParaIA).not.toHaveBeenCalled();
  });

  it("⭐ deduplica pelo telefone: contato que já existe é reaproveitado, nenhum contato novo", async () => {
    m.contatoExistente = { id: "contato-antigo", phone_number: "+5511988887777", name: "Maria" };
    await avisoDoKommo(LEAD_ADICIONADO);
    expect(h.banco.cadeias.some((c) => c.tabela === "contacts" && operacao(c) === "insert")).toBe(false);
    expect((h.criarLead.mock.calls[0]?.[2] as Record<string, unknown>).contact_id).toBe("contato-antigo");
  });

  it("⭐ mudança de etapa do MESMO lead (ou reenvio do Kommo) não cria segundo card", async () => {
    m.porExternalId = {
      id: "lead-existente",
      contact_id: "contato-antigo",
      webhook_source_id: "fonte-kommo",
      title: "Maria Teste",
      custom_fields: {},
      pipeline_id: "pipe-1",
      stage_id: "stage-entrada",
    };
    const res = await avisoDoKommo(LEAD_MUDOU_DE_ETAPA);
    expect(res.status).toBe(200);
    expect(h.criarLead).not.toHaveBeenCalled();
    expect(h.atualizarLead).not.toHaveBeenCalled();
    expect(await res.json()).toEqual({ data: { lead_ids: ["lead-existente"], ignorados_por_funil: 0 } });
  });

  it("fonte sem token do Kommo: 422, nada é buscado nem criado, e a tela mostra o motivo", async () => {
    m.fonte = { ...FONTE, kommo_token_encrypted: null };
    const res = await avisoDoKommo(LEAD_ADICIONADO);
    expect(res.status).toBe(422);
    expect(fetchFalso).not.toHaveBeenCalled();
    expect(h.criarLead).not.toHaveBeenCalled();
    expect(motivos()).toEqual(["recusado:kommo_sem_token"]);
  });

  it("aviso de OUTRA conta do Kommo é recusado (o token é de uma conta só)", async () => {
    const res = await avisoDoKommo({ ...LEAD_ADICIONADO, "account[subdomain]": "outraconta" });
    expect(res.status).toBe(422);
    expect(fetchFalso).not.toHaveBeenCalled();
    expect(h.criarLead).not.toHaveBeenCalled();
  });

  it("token recusado pelo Kommo: 502 para o Kommo repetir, nenhum lead, motivo registrado", async () => {
    m.kommo = () => json({ title: "Unauthorized" }, 401);
    const res = await avisoDoKommo(LEAD_ADICIONADO);
    expect(res.status).toBe(502);
    expect(h.criarLead).not.toHaveBeenCalled();
    expect(motivos()).toEqual(["recusado:kommo_busca_falhou"]);
  });

  it("corpo que não é do Kommo segue o caminho genérico de sempre (sem chamar o Kommo)", async () => {
    const req = new NextRequest(`http://localhost/api/v1/webhooks/in/${TOKEN}`, {
      method: "POST",
      body: new URLSearchParams({ nome: "Ana", telefone: "11977776666" }).toString(),
      headers: { "content-type": "application/x-www-form-urlencoded" },
    });
    const res = (await POST(req, { params: Promise.resolve({ token: TOKEN }) })) as Response;
    expect(res.status).toBe(200);
    expect(fetchFalso).not.toHaveBeenCalled();
    expect(h.criarLead).toHaveBeenCalledTimes(1);
  });
});
