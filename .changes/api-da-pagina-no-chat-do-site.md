---
impacto: capacidade_nova
secao: adicionado
titulo: Chat no site abre por botão da página, recebe atributos de origem e avisa a conversão
---

O site que usa o chat agora pode abrir, fechar e alternar a janela pelos próprios botões (`window.__webchat.abrir()`, `fechar()` e `alternar()`) e entregar até 15 atributos de origem do lead (`window.__webchat.atributos({...})`, ou `window.__webchatAtributos` definido antes do script). Os identificadores de clique de anúncio da URL (`gclid`, `gbraid`, `wbraid`, `fbclid`, `msclkid`) seguem junto, inteiros. Na primeira mensagem do visitante, a página e os atributos ficam na mensagem (`webchat_pagina.cliques` e `webchat_atributos`), e a página recebe o evento de conversão no `dataLayer` (nome configurável por `data-webchat-evento`, padrão `webchat_conversa_iniciada`) e o evento `webchat:conversa-iniciada`. Quem já tem o código colado não precisa trocar nada.
