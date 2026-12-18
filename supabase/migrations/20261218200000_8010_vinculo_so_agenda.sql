-- manifest: **Vínculo só agenda.** `user_organizations` ganha `escopo` (jsonb, nulo por padrão = acesso de sempre). Preenchido com `{"tipo":"agenda","funis":[uuid...]}`, o vínculo SAI de `fn_user_org_ids()` e `fn_user_role_in_org()` (e de `fn_member_role_in_org` e das 5 policies de storage que liam `user_organizations` direto): toda policy que libera "por ser membro" ou "por papel" passa a negar. O que ele enxerga volta por policies próprias, só de leitura: a PRÓPRIA agenda (compromissos de que é dono, responsável ou convidado da equipe, as próprias conexões, calendários e eventos externos, exceções e jornada), os tipos de agendamento da empresa, os contatos dos seus compromissos e, por funil listado em `escopo.funis`, o funil, as etapas, os negócios e os contatos desses negócios. Conversa, mensagem, tarefa, nota e o resto seguem negados. Liberar funil depois = editar a lista, sem refazer a conta. O vínculo restrito é sempre `viewer` (check), então roteamento, escalonamento e tarefas nunca o escolhem. Aditiva e idempotente; quem tem `escopo` nulo não muda em nada. Série 8xxx: migrations que só existem neste fork.
--
-- 8010 — o vínculo só agenda.
--
-- ═══ Por quê ═══
--
-- Os corretores de uma construtora precisam ver a própria agenda (e conectar o
-- Google Agenda) sem enxergar os contatos, os funis e as conversas da empresa.
-- Os quatro papéis fixos não servem: `viewer` lê TUDO (9090) e `agent` lê todos
-- os contatos e funis e as conversas sem dono. `visibility_mode` vale para a
-- organização inteira. E `interface_settings` é só apresentação.
--
-- ═══ Desenho: negar por padrão ═══
--
-- 394 das ~800 policies liberam por `organization_id in (select fn_user_org_ids())`
-- e o resto por papel, via `fn_user_role_in_org` (direto, por `fn_role_at_least`,
-- `fn_can_view_*` ou `fn_*_scope`). Tirar o vínculo restrito dessas DUAS funções
-- fecha tudo de uma vez — inclusive tabela criada no futuro — em vez de remendar
-- policy por policy. O que ele pode ver volta por policies `..._escopo_select`,
-- todas de LEITURA e todas guardadas por `organization_id in (select
-- fn_orgs_do_escopo())`, que para quem não tem vínculo restrito é o conjunto
-- vazio (custo de um InitPlan, sem efeito no plano de quem já via).
--
-- Realtime (`postgres_changes`) roda sob a RLS de quem assina: herda o corte.
-- A API e as telas têm a porta própria no app (proxy + `requireRole`), porque
-- rota com client de serviço não passa por RLS.
--
-- ═══ Desfazer ═══
--
-- o SQL de desfazer na descrição do PR que trouxe esta migration: apaga as
-- policies `*_escopo_select`, devolve as três funções e as 5 policies de
-- storage ao texto anterior e remove a coluna. Antes, `update user_organizations
-- set escopo = null` nos vínculos restritos ou revogá-los.

-- ─── 1. A coluna ───────────────────────────────────────────────────────────
alter table public.user_organizations
  add column if not exists escopo jsonb;

comment on column public.user_organizations.escopo is
  'Nulo = acesso de sempre. {"tipo":"agenda","funis":[uuid...]} = vínculo só agenda: fora de fn_user_org_ids/fn_user_role_in_org, lê só a própria agenda e os funis listados. Migration 8010 (série do fork).';

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'user_organizations_escopo_valido') then
    alter table public.user_organizations
      add constraint user_organizations_escopo_valido check (
        escopo is null or (
          jsonb_typeof(escopo) = 'object'
          and escopo->>'tipo' = 'agenda'
          and jsonb_typeof(coalesce(escopo->'funis', '[]'::jsonb)) = 'array'
          and role = 'viewer'
        )
      );
  end if;
end $$;

-- ─── 2. Funções do escopo ──────────────────────────────────────────────────
-- Organizações em que a sessão tem vínculo RESTRITO (ativo).
create or replace function public.fn_orgs_do_escopo()
returns setof uuid
language sql
stable
security definer
set search_path = public
as $$
  select organization_id
    from public.user_organizations
   where user_id = auth.uid()
     and revoked_at is null
     and escopo is not null;
$$;

-- Funis liberados à sessão, somados os vínculos restritos.
create or replace function public.fn_funis_do_escopo()
returns setof uuid
language sql
stable
security definer
set search_path = public
as $$
  select f.value::uuid
    from public.user_organizations uo
    cross join lateral jsonb_array_elements_text(coalesce(uo.escopo->'funis', '[]'::jsonb)) as f(value)
   where uo.user_id = auth.uid()
     and uo.revoked_at is null
     and uo.escopo is not null
     and f.value ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$';
$$;

-- A porta do app (proxy e requireRole): o escopo que vale para a sessão na
-- organização pedida. Devolve o escopo quando a sessão NÃO é membro pleno de
-- `p_org` e tem algum vínculo restrito — inclusive com `p_org` nulo ou de uma
-- organização em que ela nem é membro (cookie adulterado cai no restrito, não
-- no pleno). Nulo = sem restrição.
create or replace function public.fn_escopo_da_sessao(p_org uuid default null)
returns jsonb
language sql
stable
security definer
set search_path = public
as $$
  select case
    when exists (
      select 1 from public.user_organizations
       where user_id = auth.uid() and revoked_at is null and escopo is null
         and organization_id = p_org
    ) then null
    else (
      select uo.escopo
        from public.user_organizations uo
       where uo.user_id = auth.uid() and uo.revoked_at is null and uo.escopo is not null
       order by (uo.organization_id = p_org) desc nulls last, uo.organization_id
       limit 1
    )
  end;
$$;

revoke all on function public.fn_orgs_do_escopo() from public, anon;
revoke all on function public.fn_funis_do_escopo() from public, anon;
revoke all on function public.fn_escopo_da_sessao(uuid) from public, anon;
grant execute on function public.fn_orgs_do_escopo() to authenticated, service_role;
grant execute on function public.fn_funis_do_escopo() to authenticated, service_role;
grant execute on function public.fn_escopo_da_sessao(uuid) to authenticated, service_role;

-- ─── 3. O corte: membresia e papel ─────────────────────────────────────────
create or replace function public.fn_user_org_ids()
returns setof uuid
language sql
stable
security definer
set search_path = public
as $function$
 select organization_id from public.user_organizations where user_id=auth.uid() and revoked_at is null and escopo is null
 union select (s->>'organization_id')::uuid from (select public.fn_support_context() s) c where s->>'status'='active';
$function$;

create or replace function public.fn_user_role_in_org(p_org uuid)
returns text
language sql
stable
security definer
set search_path = public
as $function$
 with context AS MATERIALIZED (select public.fn_support_context() s)
 select case when s->>'status'='active' and (s->>'organization_id')::uuid=p_org
 then case when s->>'access_mode'='full' then 'admin' else 'viewer' end
 else (select role from public.user_organizations where user_id=auth.uid() and organization_id=p_org and revoked_at is null and escopo is null limit 1) end
 from context;
$function$;

create or replace function public.fn_member_role_in_org(p_user uuid, p_org uuid)
returns text
language sql
stable
security definer
set search_path = public
as $function$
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
            and me.escopo is null
       )
     )
   limit 1;
$function$;

-- ─── 4. Storage que lia user_organizations direto ──────────────────────────
alter policy skill_assets_read on storage.objects using (
  (bucket_id = 'skill-assets'::text) AND ((split_part(name, '/'::text, 1) = 'platform'::text) OR (EXISTS ( SELECT 1
   FROM public.user_organizations uo
  WHERE ((uo.user_id = auth.uid()) AND (uo.revoked_at IS NULL) AND (uo.escopo IS NULL) AND (uo.organization_id = (split_part(objects.name, '/'::text, 1))::uuid)))))
);
alter policy tenant_delete_ai_policy on storage.objects using (
  (bucket_id = 'ai-policy'::text) AND (EXISTS ( SELECT 1
   FROM public.user_organizations uo
  WHERE ((uo.user_id = auth.uid()) AND (uo.revoked_at IS NULL) AND (uo.escopo IS NULL) AND (uo.organization_id = (split_part(objects.name, '/'::text, 1))::uuid))))
);
alter policy tenant_read_ai_policy on storage.objects using (
  (bucket_id = 'ai-policy'::text) AND (EXISTS ( SELECT 1
   FROM public.user_organizations uo
  WHERE ((uo.user_id = auth.uid()) AND (uo.revoked_at IS NULL) AND (uo.escopo IS NULL) AND (uo.organization_id = (split_part(objects.name, '/'::text, 1))::uuid))))
);
alter policy tenant_read_lgpd_exports on storage.objects using (
  (bucket_id = 'lgpd-exports'::text) AND (EXISTS ( SELECT 1
   FROM public.user_organizations uo
  WHERE ((uo.user_id = auth.uid()) AND (uo.revoked_at IS NULL) AND (uo.escopo IS NULL) AND (uo.organization_id = (split_part(objects.name, '/'::text, 1))::uuid))))
);
alter policy tenant_write_ai_policy on storage.objects with check (
  (bucket_id = 'ai-policy'::text) AND (EXISTS ( SELECT 1
   FROM public.user_organizations uo
  WHERE ((uo.user_id = auth.uid()) AND (uo.revoked_at IS NULL) AND (uo.escopo IS NULL) AND (uo.organization_id = (split_part(objects.name, '/'::text, 1))::uuid))))
);

-- ─── 5. O que o vínculo restrito LÊ ────────────────────────────────────────
-- Compromissos: dono, responsável ou convidado da equipe.
drop policy if exists calendar_appointments_escopo_select on public.calendar_appointments;
create policy calendar_appointments_escopo_select on public.calendar_appointments
  for select to authenticated
  using (
    organization_id in (select public.fn_orgs_do_escopo())
    and (
      owner_user_id = (select auth.uid())
      or (select auth.uid()) = any(team_guest_user_ids)
      or exists (
        select 1 from public.calendar_appointment_responsibles r
         where r.organization_id = calendar_appointments.organization_id
           and r.appointment_id = calendar_appointments.id
           and r.user_id = (select auth.uid())
      )
    )
  );

drop policy if exists calendar_appointment_responsibles_escopo_select on public.calendar_appointment_responsibles;
create policy calendar_appointment_responsibles_escopo_select on public.calendar_appointment_responsibles
  for select to authenticated
  using (
    organization_id in (select public.fn_orgs_do_escopo())
    and user_id = (select auth.uid())
  );

drop policy if exists calendar_connections_escopo_select on public.calendar_connections;
create policy calendar_connections_escopo_select on public.calendar_connections
  for select to authenticated
  using (
    organization_id in (select public.fn_orgs_do_escopo())
    and user_id = (select auth.uid())
  );

drop policy if exists calendar_connection_calendars_escopo_select on public.calendar_connection_calendars;
create policy calendar_connection_calendars_escopo_select on public.calendar_connection_calendars
  for select to authenticated
  using (
    organization_id in (select public.fn_orgs_do_escopo())
    and exists (
      select 1 from public.calendar_connections c
       where c.organization_id = calendar_connection_calendars.organization_id
         and c.id = calendar_connection_calendars.connection_id
         and c.user_id = (select auth.uid())
    )
  );

drop policy if exists calendar_external_events_escopo_select on public.calendar_external_events;
create policy calendar_external_events_escopo_select on public.calendar_external_events
  for select to authenticated
  using (
    organization_id in (select public.fn_orgs_do_escopo())
    and exists (
      select 1 from public.calendar_connections c
       where c.organization_id = calendar_external_events.organization_id
         and c.id = calendar_external_events.connection_id
         and c.user_id = (select auth.uid())
    )
  );

do $$
begin
  if to_regclass('public.calendar_selected_external_events') is not null
     and (select relkind from pg_class where oid = 'public.calendar_selected_external_events'::regclass) in ('r','p') then
    execute 'drop policy if exists calendar_selected_external_events_escopo_select on public.calendar_selected_external_events';
    execute $p$
      create policy calendar_selected_external_events_escopo_select on public.calendar_selected_external_events
        for select to authenticated
        using (
          organization_id in (select public.fn_orgs_do_escopo())
          and exists (
            select 1 from public.calendar_connections c
             where c.organization_id = calendar_selected_external_events.organization_id
               and c.id = calendar_selected_external_events.connection_id
               and c.user_id = (select auth.uid())
          )
        )
    $p$;
  end if;
end $$;

drop policy if exists calendar_availability_exceptions_escopo_select on public.calendar_availability_exceptions;
create policy calendar_availability_exceptions_escopo_select on public.calendar_availability_exceptions
  for select to authenticated
  using (
    organization_id in (select public.fn_orgs_do_escopo())
    and user_id = (select auth.uid())
  );

drop policy if exists attendant_availability_escopo_select on public.attendant_availability;
create policy attendant_availability_escopo_select on public.attendant_availability
  for select to authenticated
  using (
    organization_id in (select public.fn_orgs_do_escopo())
    and user_id = (select auth.uid())
  );

drop policy if exists calendar_event_types_escopo_select on public.calendar_event_types;
create policy calendar_event_types_escopo_select on public.calendar_event_types
  for select to authenticated
  using (organization_id in (select public.fn_orgs_do_escopo()));

-- Funis listados: funil, etapas e negócios.
drop policy if exists crm_pipelines_escopo_select on public.crm_pipelines;
create policy crm_pipelines_escopo_select on public.crm_pipelines
  for select to authenticated
  using (
    organization_id in (select public.fn_orgs_do_escopo())
    and id in (select public.fn_funis_do_escopo())
  );

drop policy if exists crm_stages_escopo_select on public.crm_stages;
create policy crm_stages_escopo_select on public.crm_stages
  for select to authenticated
  using (
    organization_id in (select public.fn_orgs_do_escopo())
    and pipeline_id in (select public.fn_funis_do_escopo())
  );

drop policy if exists crm_leads_escopo_select on public.crm_leads;
create policy crm_leads_escopo_select on public.crm_leads
  for select to authenticated
  using (
    organization_id in (select public.fn_orgs_do_escopo())
    and pipeline_id in (select public.fn_funis_do_escopo())
  );

-- Contatos: só os dos próprios compromissos e os dos negócios dos funis listados.
drop policy if exists contacts_escopo_select on public.contacts;
create policy contacts_escopo_select on public.contacts
  for select to authenticated
  using (
    organization_id in (select public.fn_orgs_do_escopo())
    and (
      exists (
        select 1 from public.calendar_appointments a
         where a.organization_id = contacts.organization_id
           and a.contact_id = contacts.id
           and (
             a.owner_user_id = (select auth.uid())
             or (select auth.uid()) = any(a.team_guest_user_ids)
             or exists (
               select 1 from public.calendar_appointment_responsibles r
                where r.organization_id = a.organization_id
                  and r.appointment_id = a.id
                  and r.user_id = (select auth.uid())
             )
           )
      )
      or exists (
        select 1 from public.crm_leads l
         where l.organization_id = contacts.organization_id
           and l.contact_id = contacts.id
           and l.pipeline_id in (select public.fn_funis_do_escopo())
      )
    )
  );

-- ─── 6. Ocupação do Google na própria agenda ───────────────────────────────
-- As duas RPCs liberavam só por `fn_user_org_ids()`; o vínculo restrito vê a
-- ocupação e o estado da conexão SÓ de si mesmo.
create or replace function public.fn_agenda_ocupacao_google_do_dono(p_org uuid, p_owner uuid, p_de timestamp with time zone, p_ate timestamp with time zone)
returns table(starts_at timestamp with time zone, ends_at timestamp with time zone, transparency text, status text, connection_status text)
language sql
stable
security definer
set search_path = public
as $function$
  select e.starts_at, e.ends_at, e.transparency, e.status, c.status
    from public.calendar_selected_external_events e
    join public.calendar_connections c
      on c.organization_id = e.organization_id
     and c.id = e.connection_id
   where (auth.uid() is null
          or p_org in (select public.fn_user_org_ids())
          or (p_owner = auth.uid() and p_org in (select public.fn_orgs_do_escopo()))
          or public.fn_is_platform_admin())
     and e.organization_id = p_org
     and c.user_id = p_owner
     -- Cruzamento ESTRITO, a régua de `colide`: encostar não é ocupar.
     and e.starts_at < p_ate
     and e.ends_at > p_de;
$function$;

create or replace function public.fn_agenda_conexoes_google_do_dono(p_org uuid, p_owner uuid)
returns table(status text, last_sync_at timestamp with time zone)
language sql
stable
security definer
set search_path = public
as $function$
  select c.status, c.last_sync_at
    from public.calendar_connections c
   where (auth.uid() is null
          or p_org in (select public.fn_user_org_ids())
          or (p_owner = auth.uid() and p_org in (select public.fn_orgs_do_escopo()))
          or public.fn_is_platform_admin())
     and c.organization_id = p_org
     and c.user_id = p_owner;
$function$;

-- ─── 7. A linha da própria empresa ─────────────────────────────────────────
-- O shell carrega nome, idioma, fuso e status da empresa pelo embed do vínculo.
drop policy if exists organizations_escopo_select on public.organizations;
create policy organizations_escopo_select on public.organizations
  for select to authenticated
  using (id in (select public.fn_orgs_do_escopo()));
