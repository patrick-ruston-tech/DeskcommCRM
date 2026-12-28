---
impacto: capacidade_nova
secao: corrigido
titulo: Modelo com imagem ou PDF no cabeçalho sai pelo fluxo com o arquivo real, e não mais com o link de exemplo
---

O passo de modelo do follow-up (e o reenvio de reserva) mandava, no cabeçalho de imagem, vídeo ou documento, o link da mídia de exemplo que a Meta guarda para a aprovação do modelo. A Meta recusa esse link na entrega (código 131053, "Media upload error"), e o passo falhava sem o arquivo chegar. Agora o envio prefere, nesta ordem: o link fixo informado no próprio passo (campo novo "Link da mídia do cabeçalho (https), só para este passo"), o link salvo no modelo em Conexões → Modelos, e só por último a mídia de exemplo. Arquivo subido pela aba Modelos (no armazenamento do próprio sistema) é assinado de novo na hora de cada envio, então o link salvo não vence mais depois de 7 dias. Documento sai com o nome do arquivo quando o link o traz, em vez de aparecer como um arquivo sem nome no celular do cliente. As variáveis de um modelo no passo ganharam a origem "Valor fixo (igual para todos)": serve para o fluxo de um produto ou empreendimento escrever o nome dele em {{1}} sem depender de um campo do negócio que a entrada por formulário não preenche.
