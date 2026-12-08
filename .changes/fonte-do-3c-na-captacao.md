---
impacto: capacidade_nova
secao: adicionado
titulo: A fonte de captação recebe as ligações tabuladas do discador 3C e move o negócio no funil
---

Uma fonte de captação cujo nome começa com **3C** (por exemplo, "3C · Tabatinga") passa a receber os webhooks do discador 3C Plus (`call-was-connected` e `call-history-was-created`). Ela não cria lead: acha o negócio do funil da fonte pelo identificador da lista do 3C, guardado no campo `cv_id` do negócio (reserva pelo telefone), move pela tabulação (visita agendada, retorno, em atendimento, não atendeu ou sem interesse, este como perdido) sem nunca regredir etapa, e cria a tarefa de próximo passo para a dona do negócio. O reenvio do mesmo evento não repete nada. Ligação de lead que não está no funil aparece em "Leads recebidos" como recusada, com o identificador e a tabulação. Fontes com outros nomes continuam exatamente como antes. Não pede mudança na estrutura do banco.
