-- manifest: **Botão Ligar pela API4COM e a ligação do 3C no negócio.** Cria `telefonia_api4com` (uma conta API4COM por organização: token cifrado AES-GCM pelo servidor, só os 4 últimos em claro, hash do token do webhook) e `telefonia_ramais` (o ramal de cada usuário na organização). `voice_calls.provider` passa a aceitar `api4com` (ligação feita pelo botão Ligar) e `3c` (ligação do discador 3C Plus gravada pelo webhook da fonte). As duas tabelas novas só são escritas pelo servidor (sem policy de escrita; rotas manager+); `telefonia_api4com` nem é lida pela sessão. Aditiva e idempotente, sem backfill. Série 8xxx: migrations que só existem neste fork.
--
-- 8004 — ligar pela API4COM e registrar a ligação do 3C.
--
-- ═══ Por quê ═══
--
-- No Kommo, o click-to-call da API4COM era um widget que dependia do Sales Hub.
-- No Manhattan o código é nosso: o botão Ligar do negócio e da conversa pede a
-- ligação à API4COM, e o resultado (status, duração, gravação) cai em
-- `voice_calls` — a mesma tabela que o dossiê já lê para "Ligações" — e vira
-- atividade na linha do tempo (`voice_call` / `voice_call_unanswered`).
--
-- O webhook do 3C chegava, movia etapa e criava tarefa, mas não deixava a
-- ligação no negócio. Ele passa a gravar a ligação na mesma tabela, com o
-- provider `3c`. A idempotência usa a chave única que já existe,
-- (organization_id, wacalls_call_id), com o id prefixado (`3c:<id>`,
-- `api4com:<id>`): sem índice novo.
--
-- ═══ Segurança ═══
--
-- - `telefonia_api4com`: RLS ligada e NENHUMA policy. Só o service role lê e
--   grava, e só depois do RBAC da rota (manager para gravar, agent para discar).
--   O token sai do banco cifrado e é decifrado só no servidor, na hora de discar.
--   Gravar a conta exige manager+ (como a fonte de captação); o token é
--   write-only e conferido na API4COM antes de gravar.
-- - O webhook da API4COM é autenticado pelo token do caminho; o banco guarda só
--   o SHA-256 dele.
-- - `telefonia_ramais`: membro da organização lê (a tela mostra quem tem ramal);
--   escrita só pelo servidor (rota manager+).

create table if not exists public.telefonia_api4com (
  organization_id uuid primary key references public.organizations(id) on delete cascade,
  token_encrypted bytea not null,
  token_iv bytea not null,
  token_tag bytea not null,
  token_last4 text not null,
  api_base text not null default 'https://api.api4com.com/api/v1',
  webhook_token_hash text unique,
  is_active boolean not null default true,
  updated_by uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

comment on table public.telefonia_api4com is
  'Conta API4COM da organização para o botão Ligar (fork). Token cifrado AES-GCM pelo servidor; RLS sem policy: só o service role lê/grava. Migration 8004.';

alter table public.telefonia_api4com enable row level security;
revoke all on public.telefonia_api4com from anon, authenticated;
grant select, insert, update, delete on public.telefonia_api4com to service_role;

drop trigger if exists trg_telefonia_api4com_set_updated_at on public.telefonia_api4com;
create trigger trg_telefonia_api4com_set_updated_at
  before update on public.telefonia_api4com
  for each row execute function public.fn_set_updated_at();

create table if not exists public.telefonia_ramais (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  provider text not null default 'api4com',
  ramal text not null,
  updated_by uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint telefonia_ramais_provider_check check (provider = any (array['api4com'])),
  constraint telefonia_ramais_ramal_check check (ramal ~ '^[0-9]{2,8}$'),
  constraint telefonia_ramais_usuario_unico unique (organization_id, provider, user_id),
  constraint telefonia_ramais_ramal_unico unique (organization_id, provider, ramal)
);

comment on table public.telefonia_ramais is
  'Ramal de telefonia de cada usuário na organização (fork; hoje só API4COM). Escrita só pelo servidor. Migration 8004.';

alter table public.telefonia_ramais enable row level security;
revoke all on public.telefonia_ramais from anon;
revoke insert, update, delete, truncate on public.telefonia_ramais from authenticated;
grant select on public.telefonia_ramais to authenticated;
grant select, insert, update, delete on public.telefonia_ramais to service_role;

drop policy if exists telefonia_ramais_select on public.telefonia_ramais;
create policy telefonia_ramais_select on public.telefonia_ramais
  for select using (organization_id in (select public.fn_user_org_ids()));

drop trigger if exists trg_telefonia_ramais_set_updated_at on public.telefonia_ramais;
create trigger trg_telefonia_ramais_set_updated_at
  before update on public.telefonia_ramais
  for each row execute function public.fn_set_updated_at();

alter table public.voice_calls drop constraint if exists voice_calls_provider_check;
alter table public.voice_calls
  add constraint voice_calls_provider_check
  check (provider = any (array['wacalls', 'sip', 'api4com', '3c']));

comment on column public.voice_calls.provider is
  'Discrimina a origem da ligação: ''wacalls'' (WhatsApp, #628/#697), ''sip'' (Asterisk/AudioSocket, #677), ''api4com'' (botão Ligar, fork 8004) ou ''3c'' (discador 3C Plus pelo webhook da fonte, fork 8004). Em api4com/3c, wacalls_call_id guarda a chave idempotente prefixada (api4com:<id>, 3c:<id>) e metadata guarda ramal, gravação e causa.';

notify pgrst, 'reload schema';
