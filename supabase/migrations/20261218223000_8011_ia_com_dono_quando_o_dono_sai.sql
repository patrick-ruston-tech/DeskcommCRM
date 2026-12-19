-- manifest: **A IA com o dono liga sozinha quando o dono humano sai, e se cala quando ele volta.** `attendant_availability` ganha `last_activity_at` (a última atividade REAL da pessoa na tela: aba visível + interação recente; o `last_heartbeat_at` conta aba esquecida aberta). Quatro funções de serviço (`fn_ia_com_dono_auto_ligar`, `_pausar`, `_reprocessar`, `_limpar`) mexem SÓ em `conversations.metadata` (`ai_com_dono` + a marca `ia_com_dono_auto`) e no `bot_silenced_until` das conversas `claimed` do dono — `assigned_to_user_id`, `status` e `assignee_kind` ficam intactos. Índice parcial para a varredura da marca. Aditiva, sem backfill, sem RLS nova. Série 8xxx: migrations que só existem neste fork.
--
-- 8011 — IA com o dono quando o dono sai.
--
-- ═══ Por quê ═══
--
-- O modo "IA com o dono" (#3967, `lib/ai/elegibilidade/ia-com-dono.ts`) é um
-- interruptor por conversa, ligado à mão. A regra pedida pela operação é de
-- PRESENÇA: com a vendedora fora (sem atividade real há N minutos, ou fora do
-- plantão/jornada que já existe em `attendant_availability`), a IA responde as
-- conversas dela sem tirá-las da fila; com ela de volta, a IA se cala. A regra
-- pura e a configuração por organização moram em
-- `lib/atendimento/ia-com-dono-ausente.ts`; o cron que a aplica é
-- `app/api/v1/cron/ia-com-dono-ausente`.
--
-- ═══ A marca ═══
--
-- `metadata.ia_com_dono_auto = { dono_user_id, ativado_em, pausado_em?, reprocessado_em? }`.
-- Ela distingue o modo ligado PELA REGRA do ligado À MÃO: conversa com
-- `ai_com_dono = true` e SEM a marca é escolha de uma pessoa, e nenhuma função
-- daqui a toca. `metadata.ia_com_dono_recusado_em = { em, dono_user_id }` (gravada
-- pelo interruptor da tela ao desligar) é a recusa explícita: a regra não religa
-- aquela conversa enquanto ela for do mesmo dono.
--
-- Pausa ≠ desligar: com `pausado_em`, o gate (drain e turno) veta turno NOVO
-- (`iaComDonoAtiva`), e o guarda de envio — que lê só `ai_com_dono` — deixa
-- terminar o turno que já está saindo.
--
-- ═══ O que NUNCA é furado ═══
--
-- `ligar` não pega contato com `force_human`, `ai_opt_out` ou `is_blocked`
-- (opt-out do lead). Essas travas continuam vetando no gate como sempre.

alter table public.attendant_availability
  add column if not exists last_activity_at timestamptz;

comment on column public.attendant_availability.last_activity_at is
  'Última atividade REAL do atendente na tela (aba visível + interação nos últimos minutos), carimbada pelo sinal de presença. Diferente de last_heartbeat_at, que conta aba aberta em segundo plano. Lida pela regra "IA com o dono quando o dono sai". Migration 8011 (série do fork).';

create index if not exists idx_conversations_ia_com_dono_auto
  on public.conversations (organization_id)
  where (metadata ? 'ia_com_dono_auto');

-- ─── houve atividade do dono depois do corte? ──────────────────────────────
create or replace function public.fn_ia_com_dono_auto_teve_atividade(p_org uuid, p_user uuid, p_corte timestamptz)
returns boolean
language sql
stable
security invoker
set search_path = public, pg_temp
as $$
  select exists (
           select 1 from public.attendant_availability a
            where a.organization_id = p_org and a.user_id = p_user
              and a.last_activity_at >= p_corte)
      or exists (
           select 1 from public.messages m
            where m.organization_id = p_org
              and m.direction = 'outbound'
              and m.sent_via = 'user'
              and m.sent_by_user_id = p_user
              and m.sent_at >= p_corte);
$$;

-- ─── ligar: o dono saiu ─────────────────────────────────────────────────────
-- Liga (ou retoma da pausa) o modo nas conversas claimed do dono. Devolve
-- quantas mudaram. Conversas com o modo ligado À MÃO, recusadas, de grupo ou
-- com contato travado ficam de fora.
create or replace function public.fn_ia_com_dono_auto_ligar(p_org uuid, p_user uuid, p_corte timestamptz default null)
returns integer
language plpgsql
security invoker
set search_path = public, pg_temp
as $$
declare
  v_n integer;
begin
  -- A guarda contra a corrida com a volta do dono: o cron decidiu "ausente"
  -- olhando a atividade ANTES desta chamada. Se a batida ativa ou a mensagem
  -- manual chegou depois do corte, o dono voltou — não liga nada.
  if p_corte is not null and fn_ia_com_dono_auto_teve_atividade(p_org, p_user, p_corte) then
    return 0;
  end if;

  update public.conversations cv
     set metadata = coalesce(cv.metadata, '{}'::jsonb)
                    || jsonb_build_object(
                         'ai_com_dono', true,
                         'ia_com_dono_auto', jsonb_build_object(
                           'dono_user_id', p_user,
                           'ativado_em', now())),
         bot_silenced_until = null
    from public.contacts ct
   where cv.organization_id = p_org
     and cv.assigned_to_user_id = p_user
     and cv.status = 'claimed'
     and cv.assignee_kind = 'user'
     and coalesce(cv.is_group, false) = false
     and ct.id = cv.contact_id
     and ct.organization_id = cv.organization_id
     and coalesce(ct.force_human, false) = false
     and coalesce(ct.ai_opt_out, false) = false
     and coalesce(ct.is_blocked, false) = false
     -- recusa explícita (o interruptor desligado à mão) DESTE dono. A recusa
     -- gravada para outro dono não vale depois que a conversa mudou de mãos.
     and coalesce(cv.metadata -> 'ia_com_dono_recusado_em' ->> 'dono_user_id', '') is distinct from p_user::text
     -- só o silêncio que vem do PRÓPRIO atendimento dela é limpo: o claim, a
     -- resposta manual (tela ou celular) ou a passagem que entregou a conversa
     -- a ela. Pausa feita à mão, interlocutor automático, teto de respostas e
     -- handoff da IA DEPOIS do claim ficam como estão — a regra não os fura.
     and (
       cv.last_handoff_reason is null
       or cv.last_handoff_reason = 'Atendimento manual pelo canal (resposta fora do CRM)'
       or (cv.last_handoff_reason not in (
             'Automático pausado pelo atendente',
             'Automático pausado pela integração',
             'interlocutor_automatico',
             'Teto de respostas automáticas por conversa')
           and cv.assigned_at is not null
           and cv.last_handoff_at is not null
           and cv.last_handoff_at < cv.assigned_at)
     )
     -- ligado à mão (sem a marca): escolha de uma pessoa, não se toca.
     -- (coalesce: chave ausente daria NULL e o NOT de NULL excluiria a linha)
     and not coalesce((cv.metadata -> 'ai_com_dono') = 'true'::jsonb
                      and not (cv.metadata ? 'ia_com_dono_auto'), false)
     -- só o que ainda não está ativo pela regra para ESTE dono.
     and (
       (cv.metadata -> 'ai_com_dono') is distinct from 'true'::jsonb
       or (cv.metadata -> 'ia_com_dono_auto') ? 'pausado_em'
       or (cv.metadata -> 'ia_com_dono_auto' ->> 'dono_user_id') is distinct from p_user::text
     );
  get diagnostics v_n = row_count;
  return v_n;
end;
$$;

-- ─── pausar: o dono voltou ──────────────────────────────────────────────────
create or replace function public.fn_ia_com_dono_auto_pausar(p_org uuid, p_user uuid)
returns integer
language plpgsql
security invoker
set search_path = public, pg_temp
as $$
declare
  v_n integer;
begin
  update public.conversations cv
     set metadata = jsonb_set(cv.metadata, '{ia_com_dono_auto,pausado_em}', to_jsonb(now()))
   where cv.organization_id = p_org
     and cv.metadata ? 'ia_com_dono_auto'
     and (cv.metadata -> 'ia_com_dono_auto' ->> 'dono_user_id') = p_user::text
     and not ((cv.metadata -> 'ia_com_dono_auto') ? 'pausado_em');
  get diagnostics v_n = row_count;
  return v_n;
end;
$$;

-- ─── reprocessar: a mensagem do cliente que ficou sem resposta ──────────────
-- Pega até `p_limite` conversas ativas pela regra que ainda não foram
-- reprocessadas desde a última ativação, carimba `reprocessado_em` e devolve,
-- para cada uma, a última mensagem SE ela for do cliente e tiver menos de 24 h
-- (a janela do WhatsApp). Quem enfileira o turno é o chamador, pelo drain.
create or replace function public.fn_ia_com_dono_auto_reprocessar(p_org uuid, p_user uuid, p_limite integer, p_corte timestamptz default null)
returns table (
  conversation_id uuid,
  contact_id uuid,
  channel_session_id uuid,
  inbound_message_id uuid
)
language sql
security invoker
set search_path = public, pg_temp
as $$
  with alvo as (
    select cv.id
      from public.conversations cv
     where cv.organization_id = p_org
       -- a mesma guarda do `ligar`: dono que voltou depois do corte não tem reprocesso.
       and (p_corte is null or not fn_ia_com_dono_auto_teve_atividade(p_org, p_user, p_corte))
       and cv.metadata ? 'ia_com_dono_auto'
       and (cv.metadata -> 'ai_com_dono') = 'true'::jsonb
       and (cv.metadata -> 'ia_com_dono_auto' ->> 'dono_user_id') = p_user::text
       and not ((cv.metadata -> 'ia_com_dono_auto') ? 'pausado_em')
       and (
         (cv.metadata -> 'ia_com_dono_auto' ->> 'reprocessado_em') is null
         or (cv.metadata -> 'ia_com_dono_auto' ->> 'reprocessado_em')::timestamptz
            < (cv.metadata -> 'ia_com_dono_auto' ->> 'ativado_em')::timestamptz
       )
     order by cv.last_inbound_at desc nulls last
     limit greatest(1, least(coalesce(p_limite, 10), 50))
     for update skip locked
  ),
  marcadas as (
    update public.conversations cv
       set metadata = jsonb_set(cv.metadata, '{ia_com_dono_auto,reprocessado_em}', to_jsonb(now()))
      from alvo
     where cv.id = alvo.id
       and cv.organization_id = p_org
    returning cv.id, cv.contact_id, cv.channel_session_id
  )
  select m.id, m.contact_id, m.channel_session_id, ultima.id
    from marcadas m
    cross join lateral (
      select msg.id, msg.direction, coalesce(msg.sent_at, msg.created_at) as em
        from public.messages msg
       where msg.conversation_id = m.id
         and msg.organization_id = p_org
         -- reação não é mensagem a responder.
         and msg.type is distinct from 'reaction'
       order by msg.sent_at desc nulls last, msg.created_at desc
       limit 1
    ) ultima
   where ultima.direction = 'inbound'
     and ultima.em > now() - interval '24 hours';
$$;

-- ─── limpar: a marca que perdeu o motivo ────────────────────────────────────
-- Remove `ai_com_dono` + a marca das conversas em que a regra não vale mais: o
-- par (organização, dono) saiu da configuração, a conversa mudou de dono, foi
-- encerrada ou deixou de ser `claimed`. `p_alvos` = [{"org": uuid, "user": uuid}].
create or replace function public.fn_ia_com_dono_auto_limpar(p_alvos jsonb)
returns integer
language plpgsql
security invoker
set search_path = public, pg_temp
as $$
declare
  v_n integer;
begin
  update public.conversations cv
     set metadata = (cv.metadata - 'ia_com_dono_auto') - 'ai_com_dono'
   where cv.metadata ? 'ia_com_dono_auto'
     and (
       cv.status <> 'claimed'
       or cv.assignee_kind is distinct from 'user'
       or cv.assigned_to_user_id::text is distinct from (cv.metadata -> 'ia_com_dono_auto' ->> 'dono_user_id')
       or not exists (
         select 1
           from jsonb_array_elements(coalesce(p_alvos, '[]'::jsonb)) a
          where a ->> 'org' = cv.organization_id::text
            and a ->> 'user' = (cv.metadata -> 'ia_com_dono_auto' ->> 'dono_user_id')
       )
     );
  get diagnostics v_n = row_count;
  return v_n;
end;
$$;

revoke all on function public.fn_ia_com_dono_auto_teve_atividade(uuid, uuid, timestamptz) from public, anon, authenticated;
revoke all on function public.fn_ia_com_dono_auto_ligar(uuid, uuid, timestamptz) from public, anon, authenticated;
revoke all on function public.fn_ia_com_dono_auto_pausar(uuid, uuid) from public, anon, authenticated;
revoke all on function public.fn_ia_com_dono_auto_reprocessar(uuid, uuid, integer, timestamptz) from public, anon, authenticated;
revoke all on function public.fn_ia_com_dono_auto_limpar(jsonb) from public, anon, authenticated;
grant execute on function public.fn_ia_com_dono_auto_teve_atividade(uuid, uuid, timestamptz) to service_role;
grant execute on function public.fn_ia_com_dono_auto_ligar(uuid, uuid, timestamptz) to service_role;
grant execute on function public.fn_ia_com_dono_auto_pausar(uuid, uuid) to service_role;
grant execute on function public.fn_ia_com_dono_auto_reprocessar(uuid, uuid, integer, timestamptz) to service_role;
grant execute on function public.fn_ia_com_dono_auto_limpar(jsonb) to service_role;
