-- manifest: **O canal oficial pode usar um app da Meta próprio.** `channel_sessions` ganha `meta_app_secret_encrypted` (bytea, cifrada por `fn_encrypt_oauth`, nula por padrão): preenchida, as entregas daquele número são conferidas com a chave secreta do app DELE; nula, vale o app da instalação (`platform_meta_app`), como sempre. Serve ao número de uma empresa que criou o app na própria conta, sem depender do acesso avançado do app da instalação. A coluna entra no gatilho `fn_channel_sessions_ligacao_ao_provedor_e_do_servidor` (9093/9104/9328): só o servidor grava credencial do número. Aditiva e idempotente, sem backfill. Numeração 8xxx: série das migrations que só existem neste fork, fora das faixas 0xxx e 9xxx do projeto de origem.
--
-- 8001 — a chave secreta do app da Meta pode ser do canal.
--
-- ═══ Por quê ═══
--
-- A instalação guarda UM app da Meta (`platform_meta_app`, 0257), e a rota do
-- webhook confere a assinatura de toda entrega com a chave secreta dele. É o
-- desenho do Tech Provider: um app aprovado atende N contas.
--
-- Só que o app da instalação só alcança a conta de WhatsApp de OUTRA empresa
-- depois de a Meta aprovar o acesso avançado, e isso leva semanas. A porta que
-- não depende da análise é o app criado na conta da própria empresa dona do
-- número. O token dele já entra pela aba API Oficial, e envio, registro do
-- webhook e modelos já usam o token do canal. O que faltava era a assinatura: a
-- Meta assina a entrega com a chave do app inscrito na conta, e a rota conferia
-- sempre com a da instalação (401 em toda mensagem recebida).
--
-- ═══ Por que coluna, e não `metadata` ═══
--
-- `metadata` volta em vários selects da tela e é escrito pelo cliente. Segredo,
-- mesmo cifrado, fica em coluna própria e protegida pelo gatilho, como
-- `meta_token_encrypted`.
--
-- ═══ Por que a coluna entra no gatilho da 9104 ═══
--
-- `channel_sessions` tem GRANT ALL para `authenticated`, e as policies deixam o
-- admin da organização escrever a própria linha pela API do banco. Se ele
-- pudesse escrever esta coluna, copiaria para ela a cifra de um segredo que
-- conhece (o token dele) e passaria a assinar entregas falsas para o próprio
-- canal. Mesma regra, mesma tabela, mesmo momento do gatilho: a função é
-- substituída inteira, como a 9104 fez com a 9093 e a 9328 com a 9104.

alter table public.channel_sessions
  add column if not exists meta_app_secret_encrypted bytea;

comment on column public.channel_sessions.meta_app_secret_encrypted is
  'Chave secreta do app da Meta DESTE número, cifrada (fn_encrypt_oauth), quando ele não usa o app da instalação. Nula = a assinatura das entregas é conferida com platform_meta_app. Migration 8001 (série do fork).';

create or replace function public.fn_channel_sessions_ligacao_ao_provedor_e_do_servidor()
returns trigger language plpgsql set search_path = public, pg_temp as $$
begin
  if current_user not in ('authenticated', 'anon') then
    -- `new` é nulo no DELETE: devolvê-lo cancelaria a exclusão do servidor.
    return coalesce(new, old);
  end if;
  if tg_op = 'DELETE' then
    if old.zernio_credencial_da_instalacao then
      raise exception 'canal_ligacao_ao_provedor_e_do_servidor' using errcode = '42501';
    end if;
    return old;
  end if;
  if tg_op = 'INSERT' then
    if new.zernio_credencial_da_instalacao
       or new.zernio_account_id is not null
       or new.zernio_profile_id is not null
       or new.zernio_webhook_id is not null
       -- 9104: a credencial do número oficial também é do servidor.
       or new.meta_token_encrypted is not null
       or new.meta_phone_number_id is not null
       or new.meta_waba_id is not null
       -- 9328: e a PROCEDÊNCIA da conexão também.
       or new.meta_connection_origin is not null
       -- 8001: e a chave secreta do app do canal também.
       or new.meta_app_secret_encrypted is not null then
      raise exception 'canal_ligacao_ao_provedor_e_do_servidor' using errcode = '42501';
    end if;
    return new;
  end if;
  if (new.zernio_credencial_da_instalacao, new.zernio_account_id, new.zernio_profile_id, new.zernio_webhook_id)
       is distinct from
     (old.zernio_credencial_da_instalacao, old.zernio_account_id, old.zernio_profile_id, old.zernio_webhook_id)
     -- 9104: a credencial do número oficial também é do servidor.
     or (new.meta_token_encrypted, new.meta_phone_number_id, new.meta_waba_id, new.meta_connection_origin, new.meta_app_secret_encrypted)
       is distinct from
     (old.meta_token_encrypted, old.meta_phone_number_id, old.meta_waba_id, old.meta_connection_origin, old.meta_app_secret_encrypted)
     or (old.zernio_credencial_da_instalacao and
         (new.archived_at, new.provider, new.organization_id, new.phone_number)
           is distinct from
         (old.archived_at, old.provider, old.organization_id, old.phone_number)) then
    raise exception 'canal_ligacao_ao_provedor_e_do_servidor' using errcode = '42501';
  end if;
  return new;
end;
$$;

revoke execute on function public.fn_channel_sessions_ligacao_ao_provedor_e_do_servidor() from public, anon, authenticated;
