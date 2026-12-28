# Migration 8012 — pra você aceitar/aplicar, Patrick

PR #50 · `feat/nao-lida-assumir-transferir` · CI 35/35 · vedor aprovou.
Arquivo: `supabase/migrations/20261220020000_8012_lida_so_com_resposta_humana.sql`

## O que muda no banco

Só `create or replace` de função — nenhuma tabela, coluna ou dado é alterado:

1. **Nova** `fn_mark_conversation_message_leitura(..., p_conta_como_leitura boolean)`:
   a saída carimba `last_outbound_at`/prévia/espera como sempre, mas com
   `false` não zera `unread_count_for_assignee` — no mesmo UPDATE, sob a mesma
   trava (contato → conversa). A `fn_mark_conversation_message` de 4 args
   mantém a assinatura e vira repasse com `true` (comportamento de sempre).
2. `fn_conversation_assign` recriada com o corpo da 9361 **sem** a linha
   `unread_count_for_assignee = 0`: Assumir/Transferir (um, lote, carteira,
   MCP, automação, roteamento) não marcam mais a conversa como lida.

## Por quê

Régua do Gabriel (18/12): conversa só deixa de ser não lida quando **gente**
responde ou clica em "Marcar como lida". O PR #44 tirou a leitura automática
ao abrir; faltava assumir/transferir (a conversa chegava lida pra quem recebia
e o lead se perdia) e o eco de IA/automação, que hoje devolve o contador de
forma não atômica no app. A 8012 fecha os dois no banco.

## Risco

Baixo. Idempotente (só `create or replace`, sem BEGIN/COMMIT), grants iguais
aos atuais (`service_role`; assign segue `authenticated, service_role`), sem
sobrecarga de função. O app cai sozinho no caminho antigo se a `_leitura` não
existir (PGRST202/42883) — dá pra subir o app antes ou depois da migration.

## Rollback

Forward-fix, nunca editar esta migration: migration nova, nesta ordem —
(1) recria `fn_mark_conversation_message` com o corpo da 0681;
(2) recria `fn_conversation_assign` com o corpo da 9361 (com a linha do
contador); (3) opcional, drop da `_leitura` **depois** do passo 1.
Passo a passo completo no fim do arquivo da migration ("COMO DESFAZER").

## Como aplicar/aceitar

Aplicar pelo fluxo normal de migration do deploy (update.sh / `supabase db push`)
junto do merge do PR #50. Se preferir, aceita aqui no PR que o time aplica —
a gente acredita que já tem acesso de escrita pelo fluxo normal; se travar em
permissão, avisa que o Gabriel libera a escrita única com a chave de
administração do banco do CRM.
