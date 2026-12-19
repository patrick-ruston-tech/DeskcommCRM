/**
 * Isolamento das tabelas do botão Ligar (migration 8004, fork).
 *
 * - `telefonia_api4com` (conta e token cifrado): só o servidor. RLS sem policy e
 *   nenhum privilégio para anon/authenticated; mesmo com um GRANT de leitura
 *   reintroduzido por engano, o JWT authenticated lê zero das duas organizações.
 * - `telefonia_ramais`: o membro lê os ramais da PRÓPRIA organização (a tela de
 *   Telefonia mostra quem tem ramal) e zero do vizinho; escrita só pelo servidor.
 */
import { beforeAll, describe, expect, it } from "vitest";

import { GOV_ADMIN, GOV_ORG, seedGov, sql } from "./gov-helpers";

beforeAll(seedGov);

const OUTRA_ORG = "99999999-9999-4999-8999-999999998004";
const inicio = `begin;
  insert into public.organizations(id, slug, legal_name, display_name)
    values ('${OUTRA_ORG}', 'telefonia-8004-outra', 'Outra', 'Outra') on conflict (id) do nothing;
  delete from public.telefonia_api4com where organization_id in ('${GOV_ORG}', '${OUTRA_ORG}');
  delete from public.telefonia_ramais where organization_id in ('${GOV_ORG}', '${OUTRA_ORG}');`;
const comoAdmin = `set local role authenticated;
  select set_config('request.jwt.claims', '{"sub":"${GOV_ADMIN}","role":"authenticated"}', true);`;

describe("telefonia (8004): conta API4COM e ramais", () => {
  it("a conta API4COM é só do servidor: anon e authenticated sem privilégio nenhum", () => {
    expect(
      sql(`select
        has_table_privilege('anon', 'public.telefonia_api4com', 'select'),
        has_table_privilege('authenticated', 'public.telefonia_api4com', 'select'),
        has_table_privilege('authenticated', 'public.telefonia_api4com', 'insert'),
        has_table_privilege('authenticated', 'public.telefonia_api4com', 'update'),
        has_table_privilege('authenticated', 'public.telefonia_api4com', 'delete'),
        has_table_privilege('service_role', 'public.telefonia_api4com', 'select'),
        has_table_privilege('service_role', 'public.telefonia_api4com', 'insert'),
        has_table_privilege('service_role', 'public.telefonia_api4com', 'update');`),
    ).toBe("f|f|f|f|f|t|t|t");
  });

  it("mesmo com GRANT de leitura reintroduzido, a RLS não mostra a conta de nenhuma organização", () => {
    const out = sql(`${inicio}
      insert into public.telefonia_api4com (organization_id, token_encrypted, token_iv, token_tag, token_last4)
        values ('${GOV_ORG}', decode('00', 'hex'), decode('00', 'hex'), decode('00', 'hex'), '0000'),
               ('${OUTRA_ORG}', decode('00', 'hex'), decode('00', 'hex'), decode('00', 'hex'), '1111');
      grant select on public.telefonia_api4com to authenticated;
      ${comoAdmin}
      select 'visiveis:' || count(*) from public.telefonia_api4com;
      reset role;
      select 'servidor:' || count(*) from public.telefonia_api4com
        where organization_id in ('${GOV_ORG}', '${OUTRA_ORG}');
      rollback;`);
    expect(out).toContain("visiveis:0");
    expect(out).toContain("servidor:2");
  });

  it("o membro lê o ramal da própria organização e zero do vizinho", () => {
    const out = sql(`${inicio}
      insert into public.telefonia_ramais (organization_id, user_id, ramal)
        values ('${GOV_ORG}', '${GOV_ADMIN}', '1006'),
               ('${OUTRA_ORG}', '${GOV_ADMIN}', '1055');
      ${comoAdmin}
      select 'propria:' || count(*) from public.telefonia_ramais where organization_id = '${GOV_ORG}';
      select 'vizinha:' || count(*) from public.telefonia_ramais where organization_id = '${OUTRA_ORG}';
      rollback;`);
    expect(out).toContain("propria:1");
    expect(out).toContain("vizinha:0");
  });

  it.each([
    `insert into public.telefonia_ramais (organization_id, user_id, ramal) values ('${GOV_ORG}', '${GOV_ADMIN}', '2001')`,
    `update public.telefonia_ramais set ramal = '2002'`,
    `delete from public.telefonia_ramais`,
  ])("authenticated não escreve ramal direto (%s)", (dml) => {
    expect(() =>
      sql(`${inicio}
        ${comoAdmin}
        ${dml};
        rollback;`),
    ).toThrow(/permission denied/);
  });
});
