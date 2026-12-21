---
impacto: capacidade_nova
secao: adicionado
titulo: Mensagem do WhatsApp oficial recusada na entrega ganha reenvio automático
---

O passo de modelo do follow-up ganhou o campo "Se o WhatsApp recusar este modelo pelo limite de marketing, mandar uma vez este modelo de utilidade". Quando a Meta segura um modelo de marketing pelo limite por pessoa (código 131049), o modelo de utilidade escolhido sai uma vez no lugar dele. Quando a recusa é uma falha temporária da Meta (códigos 1, 2, 131000 e 131016), o mesmo modelo sai de novo até 3 vezes, depois de 2, 10 e 30 minutos. Antes de cada reenvio o sistema confere a conversa de novo. Se o cliente escreveu, o reenvio não sai. Se alguém da equipe falou com o cliente ou assumiu o atendimento, o reenvio também não sai e a equipe recebe uma tarefa. Bloqueio, opt-out e horário de envio continuam valendo como em qualquer envio. Se o reenvio não cabe (passo sem modelo de reserva, reserva também recusada, quarta falha seguida), nasce a tarefa com o motivo. O passo de modelo que não pode sair por variável vazia (por exemplo, o empreendimento em branco no negócio) continua encerrando o follow-up daquele contato, mas agora a equipe recebe uma tarefa dizendo o que falta, em vez de o encerramento passar sem aviso.
