-- manifest: **Lida só com resposta humana, no banco (18/12).** Duas mudanças da régua "a conversa só deixa de ser não lida quando GENTE responde ou clica em Marcar como lida" (o PR #44 tirou a leitura automática ao abrir). (1) `fn_conversation_assign` deixa de zerar `unread_count_for_assignee`: Assumir/Transferir (um, em lote, carteira, MCP, automação, roteamento) não marcam mais como lida — a conversa transferida chegava lida para quem a recebia e o lead se perdia. Corpo da 9361 (a definição em vigor) inteiro, sem a linha do contador. (2) O carimbo da mensagem passa a morar em `fn_mark_conversation_message_leitura(..., p_conta_como_leitura boolean)`: com `false`, a SAÍDA carimba `last_outbound_at`, a prévia e a espera da Fila como sempre, mas não zera o contador — no MESMO UPDATE e sob a MESMA trava (contato → conversa, 0681). Substitui a devolução não atômica do PR #44 no app (ler antes, devolver depois) para o eco de fala da IA/automação no Zernio e nos grupos. A `fn_mark_conversation_message` de 4 args continua com a MESMA assinatura e vira repasse com `true` — sem sobrecarga (a base tem `comment on function fn_mark_conversation_message` sem argumentos, que quebraria com duas). Desfazer: ver o fim deste arquivo.
--
-- Migration 8012 — lida só com resposta humana (assumir/transferir + carimbo atômico)
--
-- Idempotente: só `create or replace`. Sem BEGIN/COMMIT.

-- ─── (1) carimbo da mensagem: a saída que não é de gente não marca como lida ──
create or replace function public.fn_mark_conversation_message_leitura(p_conv uuid,p_direction text,p_preview text,p_at timestamptz,p_conta_como_leitura boolean)
returns void language plpgsql security definer set search_path=public as $$
declare c public.conversations; pre_contact uuid;
begin
 select * into c from public.conversations where id=p_conv;
 if not found then return; end if;
 pre_contact:=c.contact_id;
 perform public.fn_service_lock(c.organization_id,c.contact_id);
 -- ORDEM UNICA (issue #2884): o CONTATO antes da CONVERSA. O gatilho do
 -- contato (trg_contato_atualiza_trava_nas_conversas, 0645) e AFTER UPDATE:
 -- ele trava o contato no proprio UPDATE e so entao toca as conversas. Travar
 -- a conversa antes do contato (a forma da 0267) fechava o ciclo AB-BA com a
 -- passagem para humano e derrubava uma das transacoes com 40P01. Travar o
 -- contato aqui, no mesmo modo `for no key update` que o UPDATE do gatilho
 -- usa, poe as duas no MESMO sentido.
 perform 1 from public.contacts
   where id=pre_contact and organization_id=c.organization_id
   for no key update;
 select * into c from public.conversations where id=p_conv for no key update;
 if c.contact_id is distinct from pre_contact then raise exception 'service_contact_changed' using errcode='40001'; end if;
 if p_direction='inbound' and p_at<=c.service_closed_at then return; end if;
 update public.conversations set
  last_message_at=greatest(last_message_at,p_at),
  last_message_preview=case when last_message_at is null or p_at>=last_message_at then p_preview else last_message_preview end,
  last_inbound_at=case when p_direction='inbound' then greatest(last_inbound_at,p_at) else last_inbound_at end,
  last_outbound_at=case when p_direction='outbound' then greatest(last_outbound_at,p_at) else last_outbound_at end,
  unread_count_for_assignee=case when p_direction='inbound' then unread_count_for_assignee+1 when p_direction='outbound' and p_conta_como_leitura then 0 else unread_count_for_assignee end,
  -- A régua da Fila (issue #990). Os três ramos do inbound, na ordem:
  --   1. mensagem ATRASADA (escrita antes da última resposta) — já respondida,
  --      não é espera: mantém o que havia;
  --   2. a espera guardada é de uma mensagem SEM RESPOSTA deste atendimento —
  --      o cliente insistiu: fica o começo da espera, o mais ANTIGO dos dois;
  --   3. não havia espera (tudo respondido) ou ela é de um atendimento já
  --      encerrado: a espera de agora começa nesta mensagem.
  -- E o outbound: resposta anterior à espera guardada não a responde (fora de
  -- ordem, mantém); qualquer outra responde tudo até aqui, e a coluna volta ao
  -- last_inbound_at — "não há mensagem sem resposta".
  awaiting_since=case
    when p_direction='inbound' then
      case
        when p_at<=coalesce(c.last_outbound_at,'-infinity'::timestamptz) then
          coalesce(c.awaiting_since,greatest(coalesce(c.last_inbound_at,'-infinity'::timestamptz),p_at))
        when c.awaiting_since>coalesce(c.last_outbound_at,'-infinity'::timestamptz)
         and c.awaiting_since>coalesce(c.service_closed_at,'-infinity'::timestamptz) then
          least(c.awaiting_since,p_at)
        else p_at
      end
    else
      case
        when c.awaiting_since is not null and p_at<c.awaiting_since then c.awaiting_since
        else c.last_inbound_at
      end
  end
 where id=p_conv and organization_id=c.organization_id;
 update public.contacts set last_activity_at=greatest(last_activity_at,p_at)
 where id=c.contact_id and organization_id=c.organization_id;
end; $$;
revoke execute on function public.fn_mark_conversation_message_leitura(uuid,text,text,timestamptz,boolean) from public,anon,authenticated;
grant execute on function public.fn_mark_conversation_message_leitura(uuid,text,text,timestamptz,boolean) to service_role;

-- A de 4 args (a que todo o resto chama, no app e no SQL) vira um repasse com
-- `true` — o comportamento de sempre. Mesma assinatura: nada de sobrecarga.
create or replace function public.fn_mark_conversation_message(p_conv uuid,p_direction text,p_preview text,p_at timestamptz)
returns void language sql security definer set search_path=public as $$
  select public.fn_mark_conversation_message_leitura(p_conv,p_direction,p_preview,p_at,true);
$$;
revoke execute on function public.fn_mark_conversation_message(uuid,text,text,timestamptz) from public,anon,authenticated;
grant execute on function public.fn_mark_conversation_message(uuid,text,text,timestamptz) to service_role;

-- ─── (2) Assumir/Transferir não marcam como lida ─────────────────────────────
-- Corpo da 9361 (a definição em vigor), com UMA mudança: sai a linha
-- `unread_count_for_assignee = 0` do UPDATE da conversa. Nada mais muda.

create or replace function public.fn_conversation_assign(
  p_organization_id uuid,
  p_conversation_id uuid,
  p_to_user_id uuid,
  p_reason text,
  p_expected_assignee uuid default null,
  p_enforce_expected boolean default false,
  p_source_job_id uuid default null,
  -- #4019: com `true`, o negócio aberto só ganha dono se estiver SEM dono,
  -- qualquer que seja o motivo. Fora de `'transfer'` essa já é a régua.
  p_negocio_so_sem_dono boolean default false
)
 RETURNS SETOF conversations
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  v_from uuid;
  v_conv public.conversations%rowtype;
  v_numero uuid;
  v_trocou_de_numero boolean := false;
  v_continua uuid;
  -- #4019 — o negócio ABERTO do contato que acompanha o dono novo.
  v_negocios integer;
  v_negocio public.crm_leads%rowtype;
  -- Doc 178 (B) / doc 267 (A): só a transferência tira o negócio de alguém.
  v_so_sem_dono boolean := p_negocio_so_sem_dono or p_reason is distinct from 'transfer';
begin
  if not public.fn_support_write_allowed(p_organization_id) then raise exception 'support_readonly' using errcode='42501'; end if;
  -- #3926 — `p_source_job_id` é do RUNTIME (o turno que está executando),
  -- nunca de uma sessão de pessoa: recusar em vez de ignorar, porque ignorar
  -- em silêncio deixaria a atribuição de uma pessoa passando com o turno
  -- revogado sem ninguém saber por quê.
  if p_source_job_id is not null and auth.uid() is not null then
    raise exception 'source_job_requires_runtime_caller'
      using hint = 'p_source_job_id is set by the agent runtime, never by a user session';
  end if;
  if auth.uid() is not null
     and not public.fn_role_at_least(p_organization_id, 'agent') then
    raise exception 'caller_not_authorized_for_org'
      using hint = 'caller must be an active agent+ member of the organization';
  end if;

  if p_to_user_id is not null then
    if coalesce(public.fn_member_role_in_org(p_to_user_id, p_organization_id), 'none')
         not in ('agent','manager','admin') then
      raise exception 'assignee_not_eligible_member'
        using hint = 'target must be an active agent+ member of the organization';
    end if;
  end if;

  -- Conversa fora da visibilidade de quem chama responde como conversa
  -- inexistente (zero linhas). A regra fica no WHERE, com o dono da própria
  -- linha (reavaliado na versão nova se houver espera), nunca um valor do
  -- corpo. Service role (sem auth.uid) segue.
  --
  -- A EXCEÇÃO DA #3479: conversa SEM dono pode ser assumida por quem assume
  -- para si. Sem ela o modo "Só os seus" se morde: a conversa que nasceu do
  -- cadastro do contato tem dono nulo, o predicado do modo responde "não vejo"
  -- para dono nulo, e o claim — a operação que daria dono a ela — era recusado,
  -- com a tela dizendo "está com outro atendente" sobre uma conversa de
  -- ninguém. O termo se limita sozinho: exige dono nulo E dono novo =
  -- chamador, então conversa de colega (o caso que a 0685 protege), a
  -- transferência para terceiro e o release continuam respondendo zero linhas
  -- exatamente como antes.
  select * into v_conv
    from public.conversations
   where id = p_conversation_id
     and organization_id = p_organization_id
     and (
       auth.uid() is null
       or public.fn_can_view_conversation(organization_id, assigned_to_user_id)
       or (assigned_to_user_id is null and p_to_user_id = auth.uid()
           and p_reason = 'claim' and p_enforce_expected)
     )
   for no key update;

  if not found then
    return;
  end if;

  v_from := v_conv.assigned_to_user_id;

  if p_enforce_expected and v_from is distinct from p_expected_assignee then
    return;
  end if;

  -- ─── #3642: o número segue o vendedor ──────────────────────────────────────
  -- Numa empresa com um número por vendedor (`channel_routing_policies` +
  -- `channel_routing_responsibles`), a troca de dono mudava só o dono: a
  -- conversa continuava no `channel_session_id` do vendedor ANTERIOR e o envio
  -- (que sai pela sessão da conversa) fazia o vendedor novo responder pelo
  -- WhatsApp do colega. Aqui a conversa passa para o número conectado do dono
  -- novo, na MESMA transação — e como esta é a porta única da atribuição, a
  -- regra vale para Transferir (um e em lote), Assumir, MCP, automação e a
  -- passagem de carteira sem nenhum deles precisar conhecê-la.
  --
  -- QUAL número é a `fn_numero_da_transferencia` — a mesma que o diálogo de
  -- Transferir consulta para avisar antes de confirmar, então o aviso e o efeito
  -- não divergem. Nulo = o número fica (número compartilhado, número sem dono,
  -- dono novo sem número conectado do mesmo canal, grupo, ou o contato já tem
  -- conversa no número novo). A transferência nunca falha por causa do número.
  v_numero := public.fn_numero_da_transferencia(p_organization_id, p_conversation_id, p_to_user_id);
  v_trocou_de_numero := v_numero is not null;

  -- ─── #3732: e quando o número NÃO pode seguir ──────────────────────────────
  -- O caso que a 9039 deixou em pé: o contato já tem conversa no número do dono
  -- novo, então o número fica, e a conversa ficava presa com o dono novo num
  -- número que não é dele (envio em 409, "transfira para você" — já feito).
  --
  -- A conversa que está NESSE número passa para o dono novo quando estava sem
  -- dono ou com o dono ANTERIOR: é a metade que faltava para ele ter onde
  -- responder. Conversa que já é de uma TERCEIRA pessoa não é tomada — quem a
  -- assumiu no meio continua com ela, e o aviso do envio diz o nome dele. A
  -- adoção passa por esta mesma função, então o evento da linha do tempo e o
  -- resto vão junto.
  if not v_trocou_de_numero and p_to_user_id is not null then
    select o.id into v_continua
      from public.conversations o
     where o.id = public.fn_conversa_que_continua(
             p_organization_id, p_conversation_id, p_to_user_id)
       and (o.assigned_to_user_id is null
            or o.assigned_to_user_id is not distinct from v_from)
       and o.assigned_to_user_id is distinct from p_to_user_id
       -- Doc 237, escolha 3-B: a conversa que a IA está atendendo fica com a
       -- IA. Sem esta condição, conversa sem dono e com a IA ativa era adotada
       -- e calada sem prazo (`bot_silenced_until = 'infinity'`), inclusive por
       -- tabela numa troca de carteira, que pula essa conversa de propósito.
       and public.comando_da_conversa(o) <> 'automatico';
  end if;

  update public.conversations
     set assigned_to_user_id = p_to_user_id,
         -- Desnormalizado JUNTO com o dono, na mesma transação: nunca existe
         -- uma janela em que id e nome discordam. NULL junto com o id quando
         -- a atribuição é removida (release) — nunca sobra um nome órfão de
         -- dono nenhum. Lido de auth.users porque quem chama esta função
         -- (RPC) não necessariamente tem acesso ao Admin API — a definer
         -- resolve por dentro.
         assigned_to_user_name = case
           when p_to_user_id is null then null
           else (select raw_user_meta_data ->> 'full_name' from auth.users where id = p_to_user_id)
         end,
         assigned_at = case when p_to_user_id is null then null else now() end,
         assignee_kind = case when p_to_user_id is null then null else 'user' end,
         status = case when p_to_user_id is null then 'open' else 'claimed' end,
         status_changed_at = now(),
         -- 18/12 (8012): Assumir/Transferir NÃO marcam como lida. O contador só
         -- zera com a resposta HUMANA ou o "Marcar como lida" — senão a conversa
         -- transferida chega lida para quem a recebe e o lead se perde.
         bot_silenced_until = case
           when p_reason = 'routing'  then bot_silenced_until
           when p_to_user_id is null  then (case when last_handoff_at is null
                                                 then null
                                                 else bot_silenced_until end)
           else 'infinity'::timestamptz
         end,
         -- #3642: o número acompanha o dono, e a thread do provider ANTERIOR não
         -- viaja — ela pertence ao número antigo.
         channel_session_id = case when v_trocou_de_numero then v_numero
                                   else channel_session_id end,
         provider_conversation_id = case when v_trocou_de_numero then null
                                         else provider_conversation_id end,
         updated_at = now()
   where id = p_conversation_id
   returning * into v_conv;

  insert into public.conversation_assignment_events
    (organization_id, conversation_id, from_user_id, to_user_id, changed_by, reason, source_job_id)
  values
    (p_organization_id, p_conversation_id, v_from, p_to_user_id, auth.uid(), p_reason, p_source_job_id);

  -- #3732: a conversa que continua no número do dono novo vai junto (depois do
  -- evento da conversa transferida, para a linha do tempo contar na ordem).
  if v_continua is not null then
    perform public.fn_conversation_assign(
      p_organization_id, v_continua, p_to_user_id, 'transfer', null, false, p_source_job_id,
      v_so_sem_dono);
  end if;

  -- ─── #4019: o NEGÓCIO ABERTO do contato acompanha o dono novo ──────────────
  --
  -- Porta única: Transferir (um e em lote), Assumir, MCP, automação, fila e
  -- carteira entram todos por aqui. A régua:
  --   · só status = 'open'; zero aberto = nada criado; mais de um = nada tocado
  --     (caminho 4 da issue, decisão de produto);
  --   · já é o dono novo: não escreve (o gatilho de crm_leads emite
  --     `lead.assigned` a cada UPDATE);
  --   · v_so_sem_dono (todo motivo que não é 'transfer'): só card SEM
  --     responsável — nunca tira o card de um colega;
  --   · com sessão, a escrita é a que a RLS de crm_leads_update já daria a quem
  --     clicou: enxergar o responsável atual E o novo (fn_can_view_lead) — mais
  --     a exceção do #4312, o dono do card entregando o próprio negócio.
  if p_to_user_id is not null then
    select count(*) into v_negocios
      from public.crm_leads l
     where l.organization_id = p_organization_id
       and l.contact_id = v_conv.contact_id
       and l.status = 'open';

    if v_negocios = 1 then
      -- Sem `for update`: o UPDATE abaixo repete `status = 'open'`, então uma
      -- corrida que feche o card entre a leitura e a escrita não é vencida por
      -- engano. Travar a linha aqui só acrescentaria, no caminho mais quente da
      -- atribuição, um lock de crm_leads DEPOIS do lock de conversations — a
      -- ordem inversa da automação que cria card e mexe na conversa.
      select * into v_negocio
        from public.crm_leads l
       where l.organization_id = p_organization_id
         and l.contact_id = v_conv.contact_id
         and l.status = 'open';

      if found
         and v_negocio.owner_user_id is distinct from p_to_user_id
         and (not v_so_sem_dono
              or (v_negocio.owner_user_id is null and v_negocio.owner_agent_id is null))
         -- A permissão é a de quem clicou: a mesma conta de crm_leads_update
         -- (USING sobre o responsável atual, WITH CHECK sobre o novo) — com a
         -- exceção do DONO do card, que entrega o que é dele (#4312).
         and (auth.uid() is null
              -- #4312: quando quem transfere é o DONO ATUAL do card, o destino
              -- não precisa ser visível a ele. Sem este termo, em `own`/
              -- `own_and_unassigned` o `fn_can_view_lead(A → B)` é falso, a
              -- escrita é pulada em SILÊNCIO e o negócio fica com quem saiu (o
              -- defeito da issue). Estreito de propósito: exige `'transfer'` —
              -- claim/routing/handoff entram com `v_so_sem_dono = true` e não
              -- passam por aqui — e exige que o card seja DELE.
              or (p_reason = 'transfer' and v_negocio.owner_user_id = auth.uid())
              or (public.fn_can_view_lead(p_organization_id, v_negocio.owner_user_id)
                  and public.fn_can_view_lead(p_organization_id, p_to_user_id)))
      then
        -- O trio dono/kind é o da migration 0070: owner_user_id sozinho produz
        -- card com dono e sem kind, que some do filtro e das métricas sem erro.
        update public.crm_leads
           set owner_user_id = p_to_user_id,
               owner_agent_id = null,
               owner_kind = 'user',
               assigned_at = now()
         where id = v_negocio.id
           and organization_id = p_organization_id
           and status = 'open'
           -- Sem lock na leitura: o responsável lido é a condição da escrita.
           -- Se alguém trocou o card no meio, a escrita não acontece.
           and owner_user_id is not distinct from v_negocio.owner_user_id
           and owner_agent_id is not distinct from v_negocio.owner_agent_id;
      end if;
    end if;
  end if;

  return next v_conv;
end;
$function$;
revoke all     on function public.fn_conversation_assign(uuid, uuid, uuid, text, uuid, boolean, uuid, boolean) from public;
revoke execute on function public.fn_conversation_assign(uuid, uuid, uuid, text, uuid, boolean, uuid, boolean) from anon;
grant  execute on function public.fn_conversation_assign(uuid, uuid, uuid, text, uuid, boolean, uuid, boolean)
  to authenticated, service_role;

notify pgrst, 'reload schema';

-- ─── COMO DESFAZER ───────────────────────────────────────────────────────────
-- Forward-fix (nunca editar esta migration): uma migration nova, COM o bloco
-- espelho no apêndice do `supabase/baseline.sql` (antes da VARREDURA anon), que,
-- NESTA ORDEM:
--   1. recria `fn_mark_conversation_message` (4 args) com o corpo da 0681
--      (20261019000000_0681_uma_ordem_de_locks_para_marcar_mensagem_e_travar_o_contato.sql),
--      mesmo revoke/grant (service_role) — ela deixa de chamar a `_leitura`;
--   2. recria `fn_conversation_assign` com o corpo da 9361
--      (20261112191200_9361_transferencia_leva_o_que_vai_junto.sql), que tem a
--      linha `unread_count_for_assignee = 0`;
--   3. (opcional) `drop function if exists public.fn_mark_conversation_message_leitura(uuid,text,text,timestamptz,boolean);`
--      — NUNCA antes do passo 1: o repasse em SQL não registra a dependência, o
--      drop passaria e TODO carimbo de mensagem falharia em execução.
-- O app (lib/channels/marcar-conversa.ts) cai sozinho no caminho antigo quando a
-- `_leitura` não existe (PGRST202/42883): o rollback do banco não exige o do app.
