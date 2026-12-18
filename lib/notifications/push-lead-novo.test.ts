/**
 * `lead.created` no push (`push.handler.ts` → `handleLeadNovo`): o lead que
 * chegou sozinho e nasceu sem dono avisa os vendedores (`agent` ativos).
 *
 * Roda com: npx vitest run lib/notifications/push-lead-novo.test.ts
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { PushPayload } from "./push_payload";

vi.mock("@/lib/notifications/vapid", () => ({ vapidPronto: () => true }));

const enviarPushDaOrgMock = vi.fn(
  async (_org: string, _payload: PushPayload, _quem?: { soUsuarios?: ReadonlyArray<string> }) => ({ sent: 1, gone: 0 }),
);
vi.mock("./web_push", () => ({
  enviarPushDaOrg: (org: string, payload: PushPayload, quem?: { soUsuarios?: ReadonlyArray<string> }) =>
    enviarPushDaOrgMock(org, payload, quem),
  enviarPushAoUsuario: vi.fn(),
  enviarPushAQuemVeAConversa: vi.fn(),
  enviarPushDaEtapaAQuemVeONegocio: vi.fn(),
}));
vi.mock("./destinatarios-da-mensagem", () => ({ carregarDestinatariosDaMensagem: vi.fn() }));
vi.mock("@/lib/branding/saida", () => ({ marcaDaSaida: async () => ({ nome: "Marca" }) }));

const banco: {
  lead: { title: string; owner_user_id: string | null; pipeline_id: string | null } | null;
  vendedores: Array<{ user_id: string }>;
  filtrosDosVendedores: Array<[string, unknown]>;
} = { lead: null, vendedores: [], filtrosDosVendedores: [] };

function consulta(tabela: string) {
  const q: Record<string, unknown> = {};
  Object.assign(q, {
    select: () => q,
    eq: (c: string, v: unknown) => {
      if (tabela === "user_organizations") banco.filtrosDosVendedores.push([c, v]);
      return q;
    },
    is: (c: string, v: unknown) => {
      if (tabela === "user_organizations") banco.filtrosDosVendedores.push([c, v]);
      return q;
    },
    maybeSingle: async () => ({ data: tabela === "crm_leads" ? banco.lead : null, error: null }),
    then: (resolve: (r: unknown) => void) => resolve({ data: banco.vendedores, error: null }),
  });
  return q;
}
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: () => ({ from: (t: string) => consulta(t) }) }));

import { webPushInboundHandler } from "./push.handler";

function evento(metadata: Record<string, unknown> = { actor_type: "webhook_source" }) {
  return {
    id: "ev-1",
    organization_id: "org-1",
    event_type: "lead.created",
    entity_kind: "lead",
    entity_id: "lead-1",
    payload: {},
    metadata,
    consumed_by: [],
    attempts: 0,
    created_at: new Date().toISOString(),
  } as never;
}

describe("lead.created → push aos vendedores", () => {
  beforeEach(() => {
    enviarPushDaOrgMock.mockClear();
    banco.lead = { title: "Débora", owner_user_id: null, pipeline_id: "pipe-1" };
    banco.vendedores = [{ user_id: "u-ari" }];
    banco.filtrosDosVendedores = [];
  });

  it("o handler escuta lead.created", () => {
    expect(webPushInboundHandler.events).toContain("lead.created");
  });

  it("lead sem dono que chegou por webhook avisa só os agent ativos", async () => {
    const r = await webPushInboundHandler.handle(evento());
    expect(r).toMatchObject({ status: "ok", detail: "sent:1;vendedores:1" });
    expect(enviarPushDaOrgMock).toHaveBeenCalledTimes(1);
    const [, payload, quem] = enviarPushDaOrgMock.mock.calls[0]!;
    expect(quem).toEqual({ soUsuarios: ["u-ari"] });
    expect(payload).toMatchObject({
      title: "Novo lead",
      body: "Débora",
      tag: "lead-new:lead-1",
      href: "/app/pipelines/pipe-1",
      tipo: "lead_assigned",
    });
    expect(banco.filtrosDosVendedores).toEqual(
      expect.arrayContaining([
        ["organization_id", "org-1"],
        ["role", "agent"],
        ["revoked_at", null],
      ]),
    );
  });

  it("lead com dono: pula (o lead.assigned já avisa o dono)", async () => {
    banco.lead = { title: "Débora", owner_user_id: "u-ari", pipeline_id: null };
    const r = await webPushInboundHandler.handle(evento());
    expect(r).toMatchObject({ status: "skipped", detail: "dono_avisado_pelo_assigned" });
    expect(enviarPushDaOrgMock).not.toHaveBeenCalled();
  });

  it("lead criado por pessoa (inclusive importação): pula", async () => {
    const r = await webPushInboundHandler.handle(evento({ actor_type: "user" }));
    expect(r).toMatchObject({ status: "skipped", detail: "criado_por_pessoa" });
    expect(enviarPushDaOrgMock).not.toHaveBeenCalled();
  });

  it("organização sem vendedor: pula", async () => {
    banco.vendedores = [];
    const r = await webPushInboundHandler.handle(evento());
    expect(r).toMatchObject({ status: "skipped", detail: "sem_vendedor" });
    expect(enviarPushDaOrgMock).not.toHaveBeenCalled();
  });
});
