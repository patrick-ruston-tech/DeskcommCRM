# Migration 8011: para você aceitar e aplicar, Patrick

PR #46 · `feat/ia-dono-ausente` · CI 35/35 · vedor aprovou.
Arquivo: `supabase/migrations/20261218223000_8011_ia_com_dono_quando_o_dono_sai.sql`

## ⚠️ Ordem: aplicar ANTES do deploy

O código do #46 lê e grava `attendant_availability.last_activity_at` na rota de
presença (`/api/v1/attendants/presence`, no select e no upsert). Se o app subir sem
essa coluna, a batida de presença devolve **500 para todo atendente** da instalação.
Com isso param o "online" e o roteamento, e não só na org que liga a regra.

Sequência:
1. Aplicar a 8011 no banco.
2. Conferir com o SELECT do fim deste arquivo.
3. Fazer o merge do #46 e rodar `deskcomm-ctl atualizar`.

A migration é só aditiva. Rodar ela antes do app novo não muda nada para o app
que está no ar.

## O que muda no banco

1. **Coluna nova** `attendant_availability.last_activity_at timestamptz`
   (`add column if not exists`, nullable, sem default e sem backfill).
2. **Índice parcial** `idx_conversations_ia_com_dono_auto` em
   `conversations (organization_id) where metadata ? 'ia_com_dono_auto'`
   (`if not exists`). Hoje nenhuma linha tem a marca, então o índice nasce vazio.
3. **5 funções** (`create or replace`, `security invoker`):
   - `fn_ia_com_dono_auto_teve_atividade`
   - `fn_ia_com_dono_auto_ligar`
   - `fn_ia_com_dono_auto_pausar`
   - `fn_ia_com_dono_auto_reprocessar`
   - `fn_ia_com_dono_auto_limpar`

   `execute` foi revogado de `public`, `anon` e `authenticated` e só `service_role`
   recebe. Elas mexem só em `conversations.metadata` (`ai_com_dono` + a marca
   `ia_com_dono_auto`) e em `bot_silenced_until` das conversas `claimed` do dono.
   Dono, status e `assignee_kind` não mudam.

Não há RLS nem policy nova, e nenhuma tabela existente perde ou muda coluna.

## Por quê

Regra pedida pela operação: com o dono humano ausente (sem atividade real há N
minutos ou fora do plantão), a IA com o dono liga sozinha nas conversas dele.
Quando ele volta, ela se cala. `last_heartbeat_at` conta aba esquecida aberta,
por isso a coluna nova. A regra vem **desligada** por padrão, por org, em
`settings.atendimento.ia_com_dono_ausente`.

## Risco

Baixo, desde que aplicada antes do deploy:
- É idempotente (`if not exists` e `create or replace`), dá para rodar duas vezes.
- `create index` sem `concurrently` segura `conversations` só durante a criação.
  Como o predicado não casa com nenhuma linha hoje, isso é rápido.
- As funções não são chamadas por nada até o app novo subir e a regra ser ligada
  numa org.
- `force_human`, `ai_opt_out` e `is_blocked` nunca são furados: `ligar` não pega
  esses contatos.

## Rollback

Forward-fix: não edite esta migration. Para desfazer:
1. Desligar a regra (`settings.atendimento.ia_com_dono_ausente.ativo = false`)
   e esperar uma rodada do cron, que tira a marca das conversas.
2. Voltar o app para antes do #46. A rota de presença antiga não lê a coluna.
3. Opcional, só **depois** do passo 2, numa migration nova:
   `drop function` das 5 funções, `drop index idx_conversations_ia_com_dono_auto`,
   `alter table attendant_availability drop column last_activity_at`.

Deixar a coluna e as funções no banco não faz mal ao app antigo.

## Conferência depois de aplicar

```sql
select
  (select count(*) from information_schema.columns
    where table_schema = 'public' and table_name = 'attendant_availability'
      and column_name = 'last_activity_at')                         as coluna,   -- 1
  (select count(*) from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public' and p.proname like 'fn_ia_com_dono_auto_%') as funcoes,  -- 5
  (select count(*) from pg_indexes
    where indexname = 'idx_conversations_ia_com_dono_auto')           as indice;   -- 1
```

Depois de aplicar, avise no PR #46. O deploy só sai com essa conferência dando
1 / 5 / 1.
