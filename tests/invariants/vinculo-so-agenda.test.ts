import { beforeAll, describe, expect, it } from "vitest";

import { countAs, sql } from "./gov-helpers";

/**
 * Migration 8010 — o VÍNCULO SÓ AGENDA, provado no banco.
 *
 * O vínculo com `user_organizations.escopo` não é membro pleno: saiu de
 * `fn_user_org_ids()` e de `fn_user_role_in_org()`, e só volta pelas policies
 * `*_escopo_select`. Se uma migration futura redefinir uma das duas funções sem
 * o `escopo is null`, a organização inteira reabre para o corretor — e este
 * arquivo fica vermelho.
 *
 * Fixture (namespace 8010):
 *   - CORRETOR: viewer restrito, escopo com o FUNIL_A;
 *   - SO_AGENDA: viewer restrito, escopo sem funil nenhum;
 *   - AGENTE: agent pleno da mesma organização (a régua de quem tem escopo nulo);
 *   - FUNIL_A e FUNIL_B, um negócio em cada, com contatos próprios;
 *   - um compromisso do CORRETOR (com contato) e um do AGENTE (com outro contato);
 *   - uma organização ALHEIA com um contato.
 */

const ORG = "80100001-0000-4000-8000-000000000000";
const ALHEIA = "80100002-0000-4000-8000-000000000000";

const CORRETOR = "80101000-0000-4000-8000-000000000001";
const SO_AGENDA = "80101000-0000-4000-8000-000000000002";
const AGENTE = "80101000-0000-4000-8000-000000000003";

const FUNIL_A = "80102000-0000-4000-8000-00000000000a";
const FUNIL_B = "80102000-0000-4000-8000-00000000000b";
const ETAPA_A = "80103000-0000-4000-8000-00000000000a";
const ETAPA_B = "80103000-0000-4000-8000-00000000000b";

const CONTATO_DO_NEGOCIO_A = "80104000-0000-4000-8000-000000000001";
const CONTATO_DO_NEGOCIO_B = "80104000-0000-4000-8000-000000000002";
const CONTATO_DO_COMPROMISSO = "80104000-0000-4000-8000-000000000003";
const CONTATO_DO_AGENTE = "80104000-0000-4000-8000-000000000004";
const CONTATO_SOLTO = "80104000-0000-4000-8000-000000000005";
const CONTATO_ALHEIO = "80104000-0000-4000-8000-000000000006";

const NEGOCIO_A = "80105000-0000-4000-8000-00000000000a";
const NEGOCIO_B = "80105000-0000-4000-8000-00000000000b";

const AGENDA_DO_CORRETOR = "80106000-0000-4000-8000-000000000001";
const AGENDA_DO_AGENTE = "80106000-0000-4000-8000-000000000002";

const contar = (quem: string, tabela: string, extra = "") =>
  countAs(quem, `select count(*) from public.${tabela} where organization_id = '${ORG}' ${extra};`);

beforeAll(() => {
  sql(`
    insert into public.organizations (id, slug, legal_name, display_name) values
      ('${ORG}', 'inv-8010', 'Inv 8010', 'Inv 8010'),
      ('${ALHEIA}', 'inv-8010-alheia', 'Inv 8010 alheia', 'Inv 8010 alheia')
    on conflict (id) do nothing;

    insert into auth.users (id, email) values
      ('${CORRETOR}', 'corretor-8010@invariant.test'),
      ('${SO_AGENDA}', 'so-agenda-8010@invariant.test'),
      ('${AGENTE}', 'agente-8010@invariant.test')
    on conflict (id) do nothing;

    insert into public.user_organizations (user_id, organization_id, role, accepted_at, escopo) values
      ('${CORRETOR}', '${ORG}', 'viewer', now(), '{"tipo":"agenda","funis":["${FUNIL_A}"]}'::jsonb),
      ('${SO_AGENDA}', '${ORG}', 'viewer', now(), '{"tipo":"agenda","funis":[]}'::jsonb),
      ('${AGENTE}', '${ORG}', 'agent', now(), null)
    on conflict do nothing;

    insert into public.crm_pipelines (id, organization_id, name, slug) values
      ('${FUNIL_A}', '${ORG}', 'Funil A 8010', 'funil-a-8010'),
      ('${FUNIL_B}', '${ORG}', 'Funil B 8010', 'funil-b-8010')
    on conflict do nothing;
    insert into public.crm_stages (id, organization_id, pipeline_id, name, slug, position) values
      ('${ETAPA_A}', '${ORG}', '${FUNIL_A}', 'Novo', 'novo', 1000),
      ('${ETAPA_B}', '${ORG}', '${FUNIL_B}', 'Novo', 'novo', 1000)
    on conflict do nothing;

    insert into public.contacts (id, organization_id, display_name, phone_number) values
      ('${CONTATO_DO_NEGOCIO_A}', '${ORG}', 'Negócio A', '+5531900080101'),
      ('${CONTATO_DO_NEGOCIO_B}', '${ORG}', 'Negócio B', '+5531900080102'),
      ('${CONTATO_DO_COMPROMISSO}', '${ORG}', 'Compromisso', '+5531900080103'),
      ('${CONTATO_DO_AGENTE}', '${ORG}', 'Do agente', '+5531900080104'),
      ('${CONTATO_SOLTO}', '${ORG}', 'Solto', '+5531900080105'),
      ('${CONTATO_ALHEIO}', '${ALHEIA}', 'Alheio', '+5531900080106')
    on conflict do nothing;

    insert into public.crm_leads (id, organization_id, pipeline_id, stage_id, title, contact_id) values
      ('${NEGOCIO_A}', '${ORG}', '${FUNIL_A}', '${ETAPA_A}', 'Negócio A', '${CONTATO_DO_NEGOCIO_A}'),
      ('${NEGOCIO_B}', '${ORG}', '${FUNIL_B}', '${ETAPA_B}', 'Negócio B', '${CONTATO_DO_NEGOCIO_B}')
    on conflict do nothing;

    insert into public.calendar_appointments
      (id, organization_id, owner_user_id, contact_id, title, starts_at, ends_at, time_zone, status) values
      ('${AGENDA_DO_CORRETOR}', '${ORG}', '${CORRETOR}', '${CONTATO_DO_COMPROMISSO}', 'Visita',
        now() + interval '1 day', now() + interval '1 day 1 hour', 'America/Sao_Paulo', 'confirmed'),
      ('${AGENDA_DO_AGENTE}', '${ORG}', '${AGENTE}', '${CONTATO_DO_AGENTE}', 'Outra',
        now() + interval '2 days', now() + interval '2 days 1 hour', 'America/Sao_Paulo', 'confirmed')
    on conflict do nothing;
  `);
});

describe("migration 8010 — o vínculo só agenda no banco", () => {
  it("o vínculo restrito NÃO é membro: fora de fn_user_org_ids e sem papel", () => {
    expect(countAs(CORRETOR, `select count(*) from public.fn_user_org_ids() o where o = '${ORG}';`)).toBe(0);
    expect(
      countAs(CORRETOR, `select count(*) from (select public.fn_user_role_in_org('${ORG}') p) x where p is not null;`),
    ).toBe(0);
    expect(countAs(AGENTE, `select count(*) from public.fn_user_org_ids() o where o = '${ORG}';`)).toBe(1);
  });

  it("agenda: vê só o próprio compromisso", () => {
    expect(contar(CORRETOR, "calendar_appointments")).toBe(1);
    expect(contar(CORRETOR, "calendar_appointments", `and id = '${AGENDA_DO_CORRETOR}'`)).toBe(1);
    expect(contar(SO_AGENDA, "calendar_appointments")).toBe(0);
  });

  it("funis: só os do escopo; sem funil no escopo, nenhum", () => {
    expect(contar(CORRETOR, "crm_pipelines")).toBe(1);
    expect(contar(CORRETOR, "crm_leads")).toBe(1);
    expect(contar(CORRETOR, "crm_leads", `and id = '${NEGOCIO_B}'`)).toBe(0);
    expect(contar(SO_AGENDA, "crm_pipelines")).toBe(0);
    expect(contar(SO_AGENDA, "crm_leads")).toBe(0);
  });

  it("contatos: só o do próprio compromisso e os dos negócios liberados", () => {
    expect(contar(CORRETOR, "contacts")).toBe(2);
    expect(
      contar(CORRETOR, "contacts", `and id in ('${CONTATO_DO_COMPROMISSO}', '${CONTATO_DO_NEGOCIO_A}')`),
    ).toBe(2);
    expect(contar(SO_AGENDA, "contacts")).toBe(0);
    expect(countAs(CORRETOR, `select count(*) from public.contacts where organization_id = '${ALHEIA}';`)).toBe(0);
  });

  it("conversas, mensagens e tarefas: nada", () => {
    for (const tabela of ["conversations", "messages", "crm_tasks"]) {
      const existe = sql(`select to_regclass('public.${tabela}') is not null;`) === "t";
      if (!existe) continue;
      expect(contar(CORRETOR, tabela), tabela).toBe(0);
    }
  });

  it("quem tem escopo nulo não muda: o agent vê a organização inteira", () => {
    // Por id, não por total: em alguns bancos a org nasce com um funil padrão.
    expect(contar(AGENTE, "crm_pipelines", `and id in ('${FUNIL_A}', '${FUNIL_B}')`)).toBe(2);
    expect(
      contar(
        AGENTE,
        "contacts",
        `and id in ('${CONTATO_DO_NEGOCIO_A}', '${CONTATO_DO_NEGOCIO_B}', '${CONTATO_DO_COMPROMISSO}', '${CONTATO_DO_AGENTE}', '${CONTATO_SOLTO}')`,
      ),
    ).toBe(5);
    expect(contar(AGENTE, "calendar_appointments")).toBeGreaterThanOrEqual(1);
  });

  it("o check só aceita escopo em viewer", () => {
    expect(() =>
      sql(`update public.user_organizations set role = 'agent'
            where user_id = '${CORRETOR}' and organization_id = '${ORG}';`),
    ).toThrow();
  });
});
