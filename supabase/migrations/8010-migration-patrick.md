# Migration 8010: para você aceitar e aplicar, Patrick

PR #40 · `feat/vinculo-so-agenda` · CI 35/35 · vedor aprovou.
Arquivo: `supabase/migrations/20261218200000_8010_vinculo_so_agenda.sql`

## ⚠️ Ordem: aplicar ANTES do deploy

O código do #40 pede a coluna `user_organizations.escopo` no carregamento do
usuário (`lib/auth/server.ts`, o select das memberships). Esse select **falha
alto** de propósito. Se o app subir sem a coluna, o login quebra para **todo
mundo** da instalação, e não só para quem tem vínculo restrito.

Sequência:
1. Aplicar a 8010 no banco (de preferência numa transação: `psql -1 -f ...`).
2. Conferir com o SELECT do fim deste arquivo.
3. Fazer o merge do #40 e rodar `deskcomm-ctl atualizar`.

Para quem tem `escopo` nulo (hoje, **todos**), a migration não muda nada. Rodar
ela antes do app novo é seguro para o app que está no ar: o app antigo não lê a
coluna, e as funções reescritas devolvem o mesmo resultado enquanto ninguém
tiver `escopo`.

## O que muda no banco

1. **Coluna nova** `user_organizations.escopo jsonb` (`add column if not exists`,
   nullable, sem default e sem backfill) + check `user_organizations_escopo_valido`:
   nulo, ou `{"tipo":"agenda","funis":[...]}` com `role = 'viewer'`.
2. **3 funções novas** (`security definer`, `execute` só para `authenticated` e
   `service_role`): `fn_orgs_do_escopo()`, `fn_funis_do_escopo()` e
   `fn_escopo_da_sessao(uuid)`.
3. **3 funções reescritas** com `and escopo is null`, para o vínculo restrito sair
   da membresia e do papel: `fn_user_org_ids()`, `fn_user_role_in_org(uuid)` e
   `fn_member_role_in_org(uuid, uuid)`. Toda policy "por ser membro" ou "por papel"
   passa a negar o vínculo restrito, inclusive em tabelas criadas no futuro.
4. **5 policies de storage** (`alter policy`, com o mesmo texto + `uo.escopo IS NULL`):
   `skill_assets_read`, `tenant_delete_ai_policy`, `tenant_read_ai_policy`,
   `tenant_read_lgpd_exports` e `tenant_write_ai_policy`.
5. **13 policies novas de LEITURA** `*_escopo_select`, todas guardadas por
   `organization_id in (select fn_orgs_do_escopo())`, que é vazio para quem não tem
   escopo: `calendar_appointments`, `calendar_appointment_responsibles`,
   `calendar_connections`, `calendar_connection_calendars`,
   `calendar_external_events`, `calendar_availability_exceptions`,
   `attendant_availability`, `calendar_event_types`, `crm_pipelines`, `crm_stages`,
   `crm_leads`, `contacts` e `organizations`.
6. **2 RPCs da agenda reescritas** (`fn_agenda_ocupacao_google_do_dono` e
   `fn_agenda_conexoes_google_do_dono`): o vínculo restrito passa a ver a ocupação
   do Google **só de si mesmo**.

Nenhuma tabela perde ou muda coluna, e nenhuma policy de escrita é criada.

## Por quê

Os corretores da construtora precisam ver a própria agenda e conectar o Google
Agenda sem enxergar os contatos, os funis e as conversas da empresa. Os quatro
papéis fixos não servem: `viewer` lê tudo e `agent` lê todos os contatos e funis.
O vínculo só agenda nega por padrão e libera só a própria agenda e os funis da
lista `escopo.funis`. Liberar um funil depois é editar a lista, sem refazer a conta.

## Risco

Baixo para quem já usa o sistema, desde que aplicada antes do deploy:
- É idempotente (`if not exists`, `create or replace`, `drop policy if exists`),
  dá para rodar duas vezes.
- As funções do corte (`fn_user_org_ids`, `fn_user_role_in_org`) estão em quase
  toda policy. O texto novo só acrescenta `and escopo is null`, que é sempre
  verdadeiro enquanto ninguém tiver escopo. O custo extra para quem não tem escopo
  é um InitPlan vazio nas 13 policies novas.
- `alter policy` em `storage.objects` usa a mesma conexão de schema
  (`SUPABASE_DB_ADMIN_URL`) que as migrations 0014 e 0017 já usaram.
- Ninguém vira restrito sozinho: o escopo só existe depois que alguém grava
  `user_organizations.escopo` num vínculo.

## Rollback

Forward-fix: não edite esta migration. Para desfazer:
1. Tirar o escopo dos vínculos restritos (ou revogá-los):
   `update public.user_organizations set escopo = null where escopo is not null;`
2. Voltar o app para antes do #40, se for o caso. **O app antigo funciona com a
   coluna no banco**, então nunca remova a coluna antes de o app voltar.
3. Migration nova com o SQL abaixo. Ele devolve as funções e as policies ao
   texto anterior, que é o mesmo da 8010 sem `escopo is null`:

```sql
-- policies novas
drop policy if exists calendar_appointments_escopo_select on public.calendar_appointments;
drop policy if exists calendar_appointment_responsibles_escopo_select on public.calendar_appointment_responsibles;
drop policy if exists calendar_connections_escopo_select on public.calendar_connections;
drop policy if exists calendar_connection_calendars_escopo_select on public.calendar_connection_calendars;
drop policy if exists calendar_external_events_escopo_select on public.calendar_external_events;
drop policy if exists calendar_availability_exceptions_escopo_select on public.calendar_availability_exceptions;
drop policy if exists attendant_availability_escopo_select on public.attendant_availability;
drop policy if exists calendar_event_types_escopo_select on public.calendar_event_types;
drop policy if exists crm_pipelines_escopo_select on public.crm_pipelines;
drop policy if exists crm_stages_escopo_select on public.crm_stages;
drop policy if exists crm_leads_escopo_select on public.crm_leads;
drop policy if exists contacts_escopo_select on public.contacts;
drop policy if exists organizations_escopo_select on public.organizations;

-- corte: membresia e papel
create or replace function public.fn_user_org_ids()
returns setof uuid language sql stable security definer set search_path = public as $f$
 select organization_id from public.user_organizations where user_id=auth.uid() and revoked_at is null
 union select (s->>'organization_id')::uuid from (select public.fn_support_context() s) c where s->>'status'='active';
$f$;

create or replace function public.fn_user_role_in_org(p_org uuid)
returns text language sql stable security definer set search_path = public as $f$
 with context AS MATERIALIZED (select public.fn_support_context() s)
 select case when s->>'status'='active' and (s->>'organization_id')::uuid=p_org
 then case when s->>'access_mode'='full' then 'admin' else 'viewer' end
 else (select role from public.user_organizations where user_id=auth.uid() and organization_id=p_org and revoked_at is null limit 1) end
 from context;
$f$;

create or replace function public.fn_member_role_in_org(p_user uuid, p_org uuid)
returns text language sql stable security definer set search_path = public as $$
  select uo.role
    from public.user_organizations uo
   where uo.user_id = p_user
     and uo.organization_id = p_org
     and uo.revoked_at is null
     and (
       auth.uid() is null
       or exists (
         select 1 from public.user_organizations me
          where me.user_id = auth.uid()
            and me.organization_id = p_org
            and me.revoked_at is null
       )
     )
   limit 1;
$$;

-- storage
alter policy skill_assets_read on storage.objects using (
  (bucket_id = 'skill-assets'::text) AND ((split_part(name, '/'::text, 1) = 'platform'::text) OR (EXISTS ( SELECT 1
   FROM public.user_organizations uo
  WHERE ((uo.user_id = auth.uid()) AND (uo.revoked_at IS NULL) AND (uo.organization_id = (split_part(objects.name, '/'::text, 1))::uuid)))))
);
alter policy tenant_delete_ai_policy on storage.objects using (
  (bucket_id = 'ai-policy'::text) AND (EXISTS ( SELECT 1
   FROM public.user_organizations uo
  WHERE ((uo.user_id = auth.uid()) AND (uo.revoked_at IS NULL) AND (uo.organization_id = (split_part(objects.name, '/'::text, 1))::uuid))))
);
alter policy tenant_read_ai_policy on storage.objects using (
  (bucket_id = 'ai-policy'::text) AND (EXISTS ( SELECT 1
   FROM public.user_organizations uo
  WHERE ((uo.user_id = auth.uid()) AND (uo.revoked_at IS NULL) AND (uo.organization_id = (split_part(objects.name, '/'::text, 1))::uuid))))
);
alter policy tenant_read_lgpd_exports on storage.objects using (
  (bucket_id = 'lgpd-exports'::text) AND (EXISTS ( SELECT 1
   FROM public.user_organizations uo
  WHERE ((uo.user_id = auth.uid()) AND (uo.revoked_at IS NULL) AND (uo.organization_id = (split_part(objects.name, '/'::text, 1))::uuid))))
);
alter policy tenant_write_ai_policy on storage.objects with check (
  (bucket_id = 'ai-policy'::text) AND (EXISTS ( SELECT 1
   FROM public.user_organizations uo
  WHERE ((uo.user_id = auth.uid()) AND (uo.revoked_at IS NULL) AND (uo.organization_id = (split_part(objects.name, '/'::text, 1))::uuid))))
);

-- RPCs da agenda
create or replace function public.fn_agenda_ocupacao_google_do_dono(p_org uuid, p_owner uuid, p_de timestamptz, p_ate timestamptz)
returns table (starts_at timestamptz, ends_at timestamptz, transparency text, status text, connection_status text)
language sql stable security definer set search_path = public as $$
  select e.starts_at, e.ends_at, e.transparency, e.status, c.status
    from public.calendar_selected_external_events e
    join public.calendar_connections c
      on c.organization_id = e.organization_id
     and c.id = e.connection_id
   where (auth.uid() is null
          or p_org in (select public.fn_user_org_ids())
          or public.fn_is_platform_admin())
     and e.organization_id = p_org
     and c.user_id = p_owner
     and e.starts_at < p_ate
     and e.ends_at > p_de;
$$;

create or replace function public.fn_agenda_conexoes_google_do_dono(p_org uuid, p_owner uuid)
returns table (status text, last_sync_at timestamptz)
language sql stable security definer set search_path = public as $$
  select c.status, c.last_sync_at
    from public.calendar_connections c
   where (auth.uid() is null
          or p_org in (select public.fn_user_org_ids())
          or public.fn_is_platform_admin())
     and c.organization_id = p_org
     and c.user_id = p_owner;
$$;

-- opcional, só DEPOIS de o app estar sem o #40:
-- drop function if exists public.fn_escopo_da_sessao(uuid);
-- drop function if exists public.fn_funis_do_escopo();
-- drop function if exists public.fn_orgs_do_escopo();
-- alter table public.user_organizations drop constraint if exists user_organizations_escopo_valido;
-- alter table public.user_organizations drop column if exists escopo;
```

Deixar a coluna, a constraint e as 3 funções novas no banco não faz mal ao app antigo.

## Conferência depois de aplicar

```sql
select
  (select count(*) from information_schema.columns
    where table_schema = 'public' and table_name = 'user_organizations'
      and column_name = 'escopo')                                         as coluna,      -- 1
  (select count(*) from pg_constraint
    where conname = 'user_organizations_escopo_valido')                   as constraint_, -- 1
  (select count(*) from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public'
      and p.proname in ('fn_orgs_do_escopo','fn_funis_do_escopo','fn_escopo_da_sessao')) as funcoes, -- 3
  (select count(*) from pg_policies
    where policyname like '%\_escopo\_select' escape '\')                 as policies,    -- 13
  (select count(*) from pg_policies
    where schemaname = 'storage'
      and policyname in ('skill_assets_read','tenant_delete_ai_policy','tenant_read_ai_policy',
                         'tenant_read_lgpd_exports','tenant_write_ai_policy')
      and coalesce(qual, with_check) like '%escopo IS NULL%')            as storage,     -- 5
  (select count(*) from public.user_organizations where escopo is not null) as restritos,  -- 0
  (select position('escopo is null' in pg_get_functiondef('public.fn_user_org_ids()'::regprocedure)) > 0) as corte; -- true
```

Depois de aplicar, avise no PR #40. O deploy só sai com essa conferência dando
1 / 1 / 3 / 13 / 5 / 0 / true.
