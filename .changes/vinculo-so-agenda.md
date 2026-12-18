---
impacto: capacidade_nova
secao: adicionado
titulo: Vínculo só agenda, para quem só pode ver a própria agenda e os funis liberados
---

Um vínculo pode ser restrito à **agenda**: a pessoa vê só os próprios compromissos, a própria conexão com o Google Agenda ou o Outlook e os contatos desses compromissos. Contatos, funis, negócios e conversas da empresa ficam fora, na tela, na API, nas notificações e no tempo real. Funis podem ser liberados um a um depois, só para leitura, editando a lista do vínculo, sem refazer a conta. O vínculo restrito é sempre "Somente leitura", então roteamento, escalonamento e tarefas nunca o escolhem, e ele não recebe push da empresa. A mudança pede atualização da estrutura do banco (coluna `escopo` em `user_organizations`, funções de membresia e policies de leitura novas). Também fecha uma brecha antiga: a ação de onboarding que lia o funil e o agente de uma organização pelo id agora exige vínculo nela.
