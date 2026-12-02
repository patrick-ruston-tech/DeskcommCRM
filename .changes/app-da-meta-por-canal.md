---
impacto: capacidade_nova
secao: adicionado
titulo: O número oficial pode usar um aplicativo da Meta próprio, diferente do aplicativo da instalação
---

Em **Conexões › API Oficial**, o formulário de conexão ganhou o campo opcional **Chave secreta do aplicativo**. Ele serve para o número cujo token vem de um aplicativo da Meta que não é o da instalação, por exemplo um aplicativo criado na conta da própria empresa dona do número. Com a chave preenchida, as mensagens recebidas naquele número são conferidas com ela; em branco, tudo continua como antes, com o aplicativo cadastrado na administração da instalação. Antes, um número ligado por outro aplicativo conectava, enviava e não recebia nada. A chave é guardada cifrada e não volta à tela. Trocar a credencial sem preencher a chave devolve o número ao aplicativo da instalação. A mudança pede atualização da estrutura do banco (coluna nova em `channel_sessions`).
