/**
 * LEAD QUE CHEGA SEM TELEFONE UTILIZÁVEL: fora da régua, com tarefa.
 *
 * A captação por formulário (`/api/v1/webhooks/in/[token]`) cria o lead mesmo
 * sem telefone: um cadastro com e-mail ainda é um cliente. Mas sem telefone
 * válido não existe WhatsApp, e a régua automática não tem por onde falar. Em
 * 20/12 dois cadastros da mesma landing page chegaram assim (um sem telefone,
 * outro com 8 dígitos) e ninguém ficou sabendo: o primeiro virou um card sem
 * contato, o segundo uma mensagem que a Meta recusou.
 *
 * O telefone inválido NÃO é gravado no contato (`normalizePhoneBR` devolve
 * `null`, e o bruto fica em `source_metadata.raw_phone`), então o lead já nasce
 * fora da régua. O que faltava é o AVISO: uma tarefa urgente, para hoje, ao
 * dono do negócio (ou à equipe, se ainda não há dono).
 */
import type { Db } from "@/lib/db";

import { criarTarefaDeAlerta } from "@/lib/tarefas/tarefa-de-alerta";
import type { ResultadoDaTarefa } from "@/lib/tarefas/criar-tarefa";

export const ORIGEM_DA_TAREFA_DE_TELEFONE = "captacao:telefone_invalido";

export interface CaptacaoSemTelefone {
  organizationId: string;
  leadId: string;
  contactId: string | null;
  /** O que o formulário mandou no campo de telefone, quando mandou algo. */
  telefoneBruto: string | null;
  /** O nome da fonte (formulário/landing page), para quem lê a tarefa. */
  fonte: string;
  requestId?: string;
}

/** Título e descrição da tarefa. Puro, para o teste ler o texto que a pessoa lê. */
export function textoDaTarefaDeTelefone(c: Pick<CaptacaoSemTelefone, "telefoneBruto" | "fonte">): {
  titulo: string;
  descricao: string;
} {
  if (c.telefoneBruto) {
    return {
      titulo: "Telefone inválido no cadastro: {{lead.title}}",
      descricao:
        `O formulário "${c.fonte}" mandou o telefone "${c.telefoneBruto}", que não é um número válido. ` +
        "O lead ficou fora da régua automática do WhatsApp. Confirme o telefone por e-mail ou ligação e corrija no cadastro.",
    };
  }
  return {
    titulo: "Cadastro sem telefone: {{lead.title}}",
    descricao:
      `O formulário "${c.fonte}" chegou sem telefone. ` +
      "O lead ficou fora da régua automática do WhatsApp. Faça o primeiro contato por e-mail ou pelo CRM de origem.",
  };
}

export async function avisarCaptacaoSemTelefone(
  db: Db,
  c: CaptacaoSemTelefone,
  criar: typeof criarTarefaDeAlerta = criarTarefaDeAlerta,
): Promise<ResultadoDaTarefa> {
  const { titulo, descricao } = textoDaTarefaDeTelefone(c);
  return criar(db, {
    organizationId: c.organizationId,
    titulo,
    descricao,
    venceEmDias: 0,
    // Telefone que veio e não serve é defeito do formulário (urgente: a pessoa
    // acha que deixou o WhatsApp). Sem telefone nenhum, o cadastro pode ter
    // sido só por e-mail: prioridade alta, não urgente.
    prioridade: c.telefoneBruto ? "urgent" : "high",
    leadId: c.leadId,
    contactId: c.contactId,
    origem: ORIGEM_DA_TAREFA_DE_TELEFONE,
    ...(c.requestId ? { requestId: c.requestId } : {}),
  });
}
