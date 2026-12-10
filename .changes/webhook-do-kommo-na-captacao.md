---
impacto: capacidade_nova
secao: adicionado
titulo: A fonte de captação recebe o webhook do Kommo e cria o lead com nome, telefone e e-mail
---

Em **Webhooks › Fontes**, a fonte ganhou o bloco **Webhook do Kommo**. Cadastre no Kommo o endereço da fonte como webhook de lead adicionado ou de mudança de etapa (Configurações › Integrações › Webhooks, ou a ação de webhook no Digital Pipeline) e cole na fonte o subdomínio da conta e o token de longa duração de uma integração privada. O Kommo manda só os ids; a captação busca o lead e o contato principal na API do Kommo e o lead entra no funil e na etapa da fonte, com o contato deduplicado por telefone e e-mail e as UTMs do lead. O mesmo lead do Kommo nunca vira dois cards (reenvio ou nova etapa caem no mesmo). A fonte do Kommo não tem assinatura, então não autoriza atendimento por IA. O token é guardado cifrado, conferido no Kommo ao salvar, e não volta à tela. A mudança pede atualização da estrutura do banco (duas colunas novas em `webhook_sources`).
