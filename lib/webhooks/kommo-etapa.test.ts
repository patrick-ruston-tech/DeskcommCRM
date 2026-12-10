import { describe, expect, it, vi } from "vitest";

import type { EventRow } from "@/lib/event-log/dispatcher";
import {
  etapaNoKommoDoFieldMap,
  funisDoKommoDoFieldMap,
  leadDoKommoNoExternalId,
  moverLeadNoKommo,
} from "./kommo";
import { levarEtapaAoKommo, type DepsDaEtapaNoKommo } from "./kommo-etapa";

const ETAPA_AGENDOU = "ba8f1d1c-76f1-4a76-8de8-6177648c456b";
const ETAPA_OUTRA = "9ee2ad23-5886-4052-982b-83a2ebde00e1";
const FONTE = "6954ae2c-00c0-4551-a7d5-842bd883ca10";
const ORG = "31ddc983-9a1a-43cd-a981-371912a781ba";

describe("mapa da fonte do Kommo", () => {
  it("funis: lista de ids numéricos; vazia ou ausente = sem filtro", () => {
    expect(funisDoKommoDoFieldMap({ kommo_funis: ["14501323", " 7 ", "x"] })).toEqual(["14501323", "7"]);
    expect(funisDoKommoDoFieldMap({ kommo_funis: [] })).toBeNull();
    expect(funisDoKommoDoFieldMap({})).toBeNull();
    expect(funisDoKommoDoFieldMap(null)).toBeNull();
  });

  it("etapas: só devolve par inteiro positivo da etapa pedida", () => {
    const fm = { kommo_etapas: { [ETAPA_AGENDOU]: { pipeline_id: 14501323, status_id: 99 } } };
    expect(etapaNoKommoDoFieldMap(fm, ETAPA_AGENDOU)).toEqual({ pipeline_id: 14501323, status_id: 99 });
    expect(etapaNoKommoDoFieldMap(fm, ETAPA_OUTRA)).toBeNull();
    expect(etapaNoKommoDoFieldMap({ kommo_etapas: { [ETAPA_AGENDOU]: { pipeline_id: 0, status_id: 9 } } }, ETAPA_AGENDOU)).toBeNull();
    expect(etapaNoKommoDoFieldMap({}, ETAPA_AGENDOU)).toBeNull();
  });

  it("external_id do Kommo vira subdomínio e id; outro formato não", () => {
    expect(leadDoKommoNoExternalId("kommo:clinicahairgroup:123")).toEqual({ subdominio: "clinicahairgroup", leadId: "123" });
    expect(leadDoKommoNoExternalId("kommo-teste-0001")).toBeNull();
    expect(leadDoKommoNoExternalId(null)).toBeNull();
  });
});

describe("moverLeadNoKommo", () => {
  it("manda só funil e etapa, por PATCH, com o token", async () => {
    const fetchImpl = vi.fn(async () => new Response("{}", { status: 200 }));
    const r = await moverLeadNoKommo({
      subdominio: "hair",
      token: "t",
      leadId: "55",
      etapa: { pipeline_id: 1, status_id: 2 },
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    expect(r).toEqual({ ok: true });
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://hair.kommo.com/api/v4/leads/55");
    expect(init.method).toBe("PATCH");
    expect(JSON.parse(init.body as string)).toEqual({ pipeline_id: 1, status_id: 2 });
    expect((init.headers as Record<string, string>).Authorization).toBe("Bearer t");
  });

  it("401 é token recusado; 500 é erro do Kommo", async () => {
    const mk = (s: number) => vi.fn(async () => new Response("{}", { status: s })) as unknown as typeof fetch;
    const base = { subdominio: "hair", token: "t", leadId: "1", etapa: { pipeline_id: 1, status_id: 2 } };
    expect(await moverLeadNoKommo({ ...base, fetchImpl: mk(401) })).toMatchObject({ ok: false, motivo: "token_recusado" });
    expect(await moverLeadNoKommo({ ...base, fetchImpl: mk(500) })).toMatchObject({ ok: false, motivo: "erro_do_kommo" });
  });
});

function adminFalso(lead: Record<string, unknown> | null, fonte: Record<string, unknown> | null) {
  return {
    from: (tabela: string) => {
      const linha = tabela === "crm_leads" ? lead : fonte;
      const q = {
        select: () => q,
        eq: () => q,
        maybeSingle: async () => ({ data: linha, error: null }),
      };
      return q;
    },
  } as unknown as DepsDaEtapaNoKommo["admin"];
}

const evento = (to: string): EventRow =>
  ({
    id: "e1",
    event_type: "lead.stage_changed",
    entity_kind: "crm_lead",
    entity_id: "lead-1",
    organization_id: ORG,
    payload: { to_stage_id: to },
    metadata: {},
  }) as unknown as EventRow;

const FONTE_OK = {
  field_map: { kommo_etapas: { [ETAPA_AGENDOU]: { pipeline_id: 14501323, status_id: 99 } } },
  kommo_subdomain: "clinicahairgroup",
  kommo_token_encrypted: "abc",
  is_active: true,
};
const LEAD_DO_KOMMO = { id: "lead-1", organization_id: ORG, external_id: "kommo:clinicahairgroup:777", webhook_source_id: FONTE };

describe("levarEtapaAoKommo", () => {
  it("card do Kommo em etapa mapeada: move o MESMO lead no Kommo", async () => {
    const mover = vi.fn(async () => ({ ok: true as const }));
    const r = await levarEtapaAoKommo(evento(ETAPA_AGENDOU), {
      admin: adminFalso(LEAD_DO_KOMMO, FONTE_OK),
      decifrar: async () => "token",
      mover,
    });
    expect(r.status).toBe("ok");
    expect(mover).toHaveBeenCalledWith({
      subdominio: "clinicahairgroup",
      token: "token",
      leadId: "777",
      etapa: { pipeline_id: 14501323, status_id: 99 },
    });
  });

  it("etapa sem mapa, card que não veio do Kommo ou token de outra conta: não escreve no Kommo", async () => {
    const mover = vi.fn(async () => ({ ok: true as const }));
    const deps = (lead: Record<string, unknown> | null, fonte: Record<string, unknown> | null) => ({
      admin: adminFalso(lead, fonte),
      decifrar: async () => "token",
      mover,
    });
    expect((await levarEtapaAoKommo(evento(ETAPA_OUTRA), deps(LEAD_DO_KOMMO, FONTE_OK))).detail).toBe("etapa_sem_mapa");
    expect(
      (await levarEtapaAoKommo(evento(ETAPA_AGENDOU), deps({ ...LEAD_DO_KOMMO, external_id: "outro:1" }, FONTE_OK))).detail,
    ).toBe("lead_fora_do_kommo");
    expect(
      (await levarEtapaAoKommo(evento(ETAPA_AGENDOU), deps(LEAD_DO_KOMMO, { ...FONTE_OK, kommo_subdomain: "outra" }))).detail,
    ).toBe("sem_token_do_kommo");
    expect(mover).not.toHaveBeenCalled();
  });

  it("Kommo fora do ar volta como erro (a fila repete); token recusado não", async () => {
    const base = { admin: adminFalso(LEAD_DO_KOMMO, FONTE_OK), decifrar: async () => "token" };
    const fora = await levarEtapaAoKommo(evento(ETAPA_AGENDOU), {
      ...base,
      mover: async () => ({ ok: false as const, motivo: "erro_do_kommo" as const }),
    });
    expect(fora.status).toBe("error");
    const recusado = await levarEtapaAoKommo(evento(ETAPA_AGENDOU), {
      ...base,
      mover: async () => ({ ok: false as const, motivo: "token_recusado" as const }),
    });
    expect(recusado.status).toBe("skipped");
  });
});
