import { beforeEach, describe, expect, it } from "vitest";

import { bancoFalso, operacao, type BancoFalso, type Cadeia, type Resposta } from "@/tests/helpers/banco-falso-da-cobranca";
import { conteudoDaMemoria, ehNotaDaLigacao, linhaDaMemoriaDaLigacao } from "@/lib/escalacao/memoria-da-ligacao";
import { detectarVazamentoInterno } from "@/lib/agent-engine/guardrails/vazamento-interno";

import {
  AUTOR_DA_NOTA_DA_LIGACAO,
  criarNotaDaLigacao,
  dataEHoraDeBrasilia,
  idDaNotaDaLigacao,
  instanteDaChamada,
  paragrafoDoResumo,
  textoDaNota,
} from "./tres-c-nota-da-ligacao";

/** NOTA INTERNA DO RESUMO DA LIGAÇÃO (fork). Banco simulado; nada sai para a rede. */

const ORG = "org-macro-teste";
const RESUMO =
  "Interesse: Procura apartamento no litoral para moradia temporária.\n" +
  "BANT: Tem possibilidade de dar entrada, mas precisa analisar o orçamento\n" +
  "Objeções: nenhuma mencionada.\n" +
  "Próximo passo: SDR enviará tabela e planta pelo WhatsApp.";

describe("o texto da nota", () => {
  it("vira UM parágrafo fiel: sem rótulos, sem 'nenhuma objeção', com o próximo passo no fim", () => {
    expect(paragrafoDoResumo(RESUMO)).toBe(
      "Procura apartamento no litoral para moradia temporária. Tem possibilidade de dar entrada, mas precisa analisar o orçamento. Próximo passo: SDR enviará tabela e planta pelo WhatsApp.",
    );
  });

  it("a hora sai do id da chamada do 3C (UTC) no horário de Brasília", () => {
    const d = instanteDaChamada("20261209143337265894", new Date(0));
    expect(dataEHoraDeBrasilia(d)).toEqual({ data: "09/12", hora: "11h33" });
    expect(instanteDaChamada("chamada-777", new Date(5)).getTime()).toBe(5);
  });

  it("formato padrão: 📞 Resumo da ligação 3C de DD/MM às HHhMM (Agente): parágrafo", () => {
    const t = textoDaNota({ resumo: RESUMO, quando: instanteDaChamada("20261209143337265894", new Date(0)), agente: "Arielle" });
    expect(t.startsWith("📞 Resumo da ligação 3C de 09/12 às 11h33 (Arielle): Procura apartamento")).toBe(true);
    expect(textoDaNota({ resumo: RESUMO, quando: new Date(0), agente: null })).toContain("(SDR):");
  });

  it("o id da nota é estável por (organização, chamada)", () => {
    const id = idDaNotaDaLigacao(ORG, "c1");
    expect(id).toBe(idDaNotaDaLigacao(ORG, "c1"));
    expect(id).not.toBe(idDaNotaDaLigacao(ORG, "c2"));
    expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  });
});

describe("a memória da IA", () => {
  it("tira o cabeçalho (origem, data, quem ligou) e manda usar como contexto, não roteiro", () => {
    const corpo = textoDaNota({ resumo: RESUMO, quando: new Date(0), agente: "Arielle" });
    expect(conteudoDaMemoria(corpo).startsWith("Procura apartamento")).toBe(true);
    const linha = linhaDaMemoriaDaLigacao(corpo);
    expect(linha).not.toContain("3C");
    expect(linha).not.toContain("Arielle");
    expect(linha).toContain("não como roteiro");
    expect(ehNotaDaLigacao(AUTOR_DA_NOTA_DA_LIGACAO)).toBe(true);
    expect(ehNotaDaLigacao("Gabriel")).toBe(false);
    expect(ehNotaDaLigacao(null)).toBe(false);
  });

  it("o guardrail barra a IA contando a origem ao cliente", () => {
    for (const frase of [
      "Vi aqui que a equipe anotou que você quer ver a planta.",
      "Pela anotação da nossa conversa, você vai a Ubatuba.",
      "Consta na nota interna que você pediu a tabela.",
      "A equipe registrou seu interesse no apartamento.",
    ]) {
      expect(detectarVazamentoInterno(frase).categorias).toContain("bastidor");
    }
    for (const frase of [
      "Te mando a planta e a tabela agora mesmo!",
      "A clínica emite nota fiscal para reembolso.",
      "O registro do imóvel sai na assinatura.",
    ]) {
      expect(detectarVazamentoInterno(frase).categorias).not.toContain("bastidor");
    }
  });
});

describe("criarNotaDaLigacao", () => {
  let conversas: Array<{ id: string }>;
  let erroDaNota: { code?: string; message: string } | null;
  let checkpoint: Record<string, unknown> | null;
  let banco: BancoFalso;

  function responder(c: Cadeia): Resposta {
    if (c.tabela === "conversations") return { data: conversas };
    if (c.tabela === "conversation_notes") return { data: null, error: erroDaNota };
    if (c.tabela === "lead_checkpoints") {
      if (operacao(c) === "insert") return { data: null };
      return { data: checkpoint };
    }
    if (c.tabela === "crm_leads") return { data: { contact_id: "contato-1" } };
    return { data: null };
  }
  beforeEach(() => {
    conversas = [{ id: "conv-1" }];
    erroDaNota = null;
    checkpoint = { commitments: [], objections: [], next_action: null, rolling_summary: "Resumo anterior." };
    banco = bancoFalso(responder);
  });
  const entrada = {
    organizationId: ORG,
    leadId: "lead-1",
    contactId: "contato-1",
    chamadaId: "20261209143337265894",
    agente: "Arielle",
    resumo: RESUMO,
    criadoEm: new Date(0),
  };
  const insercoes = (t: string) => banco.cadeias.filter((c) => c.tabela === t && operacao(c) === "insert");

  it("grava a nota com id derivado da chamada e autor do sistema, e acrescenta a memória ao checkpoint", async () => {
    expect(await criarNotaDaLigacao(banco.cliente as never, entrada)).toBe("nota_criada");
    const nota = insercoes("conversation_notes")[0]!.passos[0]!.args[0] as Record<string, unknown>;
    expect(nota).toMatchObject({
      id: idDaNotaDaLigacao(ORG, entrada.chamadaId),
      organization_id: ORG,
      conversation_id: "conv-1",
      created_by_user_id: null,
      created_by_name: AUTOR_DA_NOTA_DA_LIGACAO,
    });
    expect(String(nota.body).startsWith("📞 Resumo da ligação 3C de 09/12 às 11h33 (Arielle): ")).toBe(true);
    const cp = insercoes("lead_checkpoints")[0]!.passos[0]!.args[0] as Record<string, unknown>;
    expect(String(cp.rolling_summary).startsWith("Resumo anterior.\n\nMemória da última ligação")).toBe(true);
    // Nunca cria conversa nem mensagem.
    expect(insercoes("conversations")).toHaveLength(0);
    expect(banco.cadeias.some((c) => c.tabela === "messages")).toBe(false);
  });

  it("lead sem conversa: não cria conversa, só reporta", async () => {
    conversas = [];
    expect(await criarNotaDaLigacao(banco.cliente as never, entrada)).toBe("sem_conversa");
    expect(insercoes("conversation_notes")).toHaveLength(0);
    expect(insercoes("conversations")).toHaveLength(0);
  });

  it("nota da mesma chamada já existe (23505): não duplica nem regrava a memória", async () => {
    erroDaNota = { code: "23505", message: "duplicate key value" };
    expect(await criarNotaDaLigacao(banco.cliente as never, entrada)).toBe("nota_ja_existia");
    expect(insercoes("lead_checkpoints")).toHaveLength(0);
  });
});
