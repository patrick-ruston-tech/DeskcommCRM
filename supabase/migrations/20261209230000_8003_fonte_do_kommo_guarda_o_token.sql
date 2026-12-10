-- manifest: **A fonte de captação recebe o webhook do Kommo.** `webhook_sources` ganha `kommo_subdomain` (text) e `kommo_token_encrypted` (bytea, cifrado por `fn_encrypt_oauth`, write-only). O aviso do Kommo traz só ids; com o token de longa duração da conta, a rota `webhooks/in/[token]` busca lead e contato na API v4 do Kommo e segue o caminho de sempre da captação. As duas colunas só mudam pelo servidor (gatilho `trg_fonte_do_kommo_so_pelo_servidor`, mesmo desenho da 9320). Aditiva e idempotente, sem backfill. Série 8xxx: migrations que só existem neste fork.
--
-- 8003 — a fonte guarda o token do Kommo.
--
-- ═══ Por quê ═══
--
-- O webhook do Kommo (Configurações › Integrações › Webhooks, ou "Enviar
-- webhook" no Digital Pipeline) manda `leads[add][0][id]`, `account[subdomain]`
-- e mais nada do contato. Nome, telefone e e-mail estão atrás da API v4, com o
-- token de longa duração de uma integração privada da conta. O token é da
-- CONTA do Kommo, e a conta é de UMA organização: mora na fonte, como o token
-- de página do Lead Ads (9320), cifrado pela mesma RPC.
--
-- ═══ Por que só o servidor grava ═══
--
-- A policy `webhook_sources_manager_write` deixa o manager escrever a linha
-- inteira pela sessão. A rota da fonte exige `admin` e confere o token contra a
-- conta (`GET /api/v4/account`) antes de gravar; o gatilho fecha o atalho pelo
-- PostgREST, como na 9320.

alter table public.webhook_sources
  add column if not exists kommo_subdomain text;

alter table public.webhook_sources
  add column if not exists kommo_token_encrypted bytea;

comment on column public.webhook_sources.kommo_subdomain is
  'Subdomínio da conta do Kommo (<sub>.kommo.com) cujo webhook esta fonte recebe. O aviso com account[subdomain] diferente é recusado. Migration 8003 (série do fork).';

comment on column public.webhook_sources.kommo_token_encrypted is
  'Token de longa duração da integração privada do Kommo, cifrado por fn_encrypt_oauth. Write-only: a leitura devolve has_kommo_token. Migration 8003 (série do fork).';

create or replace function public.fn_fonte_do_kommo_so_pelo_servidor()
returns trigger
language plpgsql
set search_path = public, pg_temp
as $$
begin
  if current_user not in ('authenticated', 'anon') then
    return new;
  end if;
  if tg_op = 'INSERT' then
    if new.kommo_subdomain is not null or new.kommo_token_encrypted is not null then
      raise exception 'webhook_source_kommo_server_only' using errcode = '42501';
    end if;
  elsif row(new.kommo_subdomain, new.kommo_token_encrypted)
        is distinct from row(old.kommo_subdomain, old.kommo_token_encrypted) then
    raise exception 'webhook_source_kommo_server_only' using errcode = '42501';
  end if;
  return new;
end;
$$;

revoke execute on function public.fn_fonte_do_kommo_so_pelo_servidor() from public, anon;

do $fonte_do_kommo$
begin
  drop trigger if exists trg_fonte_do_kommo_so_pelo_servidor on public.webhook_sources;
  create trigger trg_fonte_do_kommo_so_pelo_servidor
    before insert or update on public.webhook_sources
    for each row execute function public.fn_fonte_do_kommo_so_pelo_servidor();
end $fonte_do_kommo$;

notify pgrst, 'reload schema';
