-- manifest: **Transcrição e resumo das ligações conectadas do 3C no card (série do fork).** `webhook_sources` ganha `transcribe_calls` (boolean, DESLIGADA por padrão: desligada, nenhum pedido de transcrição é enfileirado e nenhuma outra fonte muda), `tres_c_api_token_encrypted` (bytea, cifrado por `fn_encrypt_oauth`, write-only) e `tres_c_api_base_url` (text) para baixar a gravação pela API do 3C. As três só mudam pelo servidor (gatilho `trg_fonte_do_3c_so_pelo_servidor`, mesmo desenho do `trg_fonte_do_lead_ads_so_pelo_servidor` da 9320): a API exige admin para ligar, porque ligar gasta IA da organização. Índice único parcial `uniq_crm_lead_activities_resumo_do_3c` (`organization_id, source_id` onde `source_module = 'tres_c_transcricao'`) garante UMA anotação de resumo por ligação mesmo com reenvio, evento duplicado ou dois workers. Aditiva e idempotente; sem dado a deduplicar (vocabulário novo).
--
-- 8002 — transcrição e resumo das ligações do 3C. O porquê inteiro está em
-- lib/webhooks/tres-c-transcricao.ts.

alter table public.webhook_sources
  add column if not exists transcribe_calls boolean not null default false;

alter table public.webhook_sources
  add column if not exists tres_c_api_token_encrypted bytea;

alter table public.webhook_sources
  add column if not exists tres_c_api_base_url text;

comment on column public.webhook_sources.transcribe_calls is
  'Fonte do 3C (fork): transcrever e resumir as ligações CONECTADAS e pôr o resumo como anotação no negócio. DESLIGADA por padrão; desligada, nada é enfileirado. Só o servidor grava (gatilho trg_fonte_do_3c_so_pelo_servidor), e a API exige admin para ligar. Migration 8002 (série do fork).';

comment on column public.webhook_sources.tres_c_api_token_encrypted is
  'Token da API do 3C Plus da empresa, cifrado por fn_encrypt_oauth, para baixar a gravação da ligação. Write-only: nenhuma leitura da API o devolve. Nulo = só a URL que vier no evento é tentada, sem autenticação. Migration 8002.';

comment on column public.webhook_sources.tres_c_api_base_url is
  'Base da API do 3C Plus da empresa (ex.: https://empresa.3c.plus). Com o token, permite buscar a gravação pelo id da chamada quando o evento não traz a URL. Migration 8002.';

create or replace function public.fn_fonte_do_3c_so_pelo_servidor()
returns trigger
language plpgsql
set search_path = public, pg_temp
as $fn$
begin
  if current_user not in ('authenticated', 'anon') then
    return new;
  end if;
  if tg_op = 'INSERT' then
    if coalesce(new.transcribe_calls, false) or new.tres_c_api_token_encrypted is not null
       or new.tres_c_api_base_url is not null then
      raise exception 'webhook_source_3c_server_only' using errcode = '42501';
    end if;
  elsif row(new.transcribe_calls, new.tres_c_api_token_encrypted, new.tres_c_api_base_url)
        is distinct from row(old.transcribe_calls, old.tres_c_api_token_encrypted, old.tres_c_api_base_url) then
    raise exception 'webhook_source_3c_server_only' using errcode = '42501';
  end if;
  return new;
end;
$fn$;

revoke execute on function public.fn_fonte_do_3c_so_pelo_servidor() from public, anon;

do $fonte_do_3c$
begin
  drop trigger if exists trg_fonte_do_3c_so_pelo_servidor on public.webhook_sources;
  create trigger trg_fonte_do_3c_so_pelo_servidor
    before insert or update on public.webhook_sources
    for each row execute function public.fn_fonte_do_3c_so_pelo_servidor();
end $fonte_do_3c$;

-- Uma anotação de resumo por ligação: o `source_id` é um UUID derivado de
-- (organização, id da chamada) em `lib/webhooks/tres-c-transcricao.ts`.
-- Vocabulário novo (`tres_c_transcricao`): nenhuma linha antiga a deduplicar.
create unique index if not exists uniq_crm_lead_activities_resumo_do_3c
  on public.crm_lead_activities (organization_id, source_id)
  where source_module = 'tres_c_transcricao';

notify pgrst, 'reload schema';
