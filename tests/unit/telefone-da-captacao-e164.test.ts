/**
 * TELEFONE QUE NÃO É TELEFONE NÃO ENTRA NO CONTATO (Macro, LP Tabatinga v5, 20/12).
 *
 * A máscara da landing page mandou `+` e 8 dígitos. O ramo com `+` de
 * `normalizePhoneBR` aceitava qualquer coisa de 8 a 15 dígitos: o número virou
 * um "+15…" de outro país, a conversa abriu no oficial e a Meta recusou com
 * 131026. Agora `+55` precisa ser um telefone BR completo e `+1` precisa dos 11
 * dígitos do plano norte-americano; quem não passa vira "sem telefone" e o lead
 * nasce fora da régua, com tarefa.
 *
 * ─── SABOTAGEM ─────────────────────────────────────────────────────────────
 * - Voltar o ramo com `+` para `/^\d{8,15}$/`: os casos do "+ e 8 dígitos" ficam
 *   vermelhos.
 * - Tirar o `nacionalBRValido` do ramo de 10/11 dígitos: o caso do DDD 01 fica
 *   vermelho.
 */
import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

import { normalizePhoneBR } from "@/lib/channels/phone-variants";
import {
  avisarCaptacaoSemTelefone,
  ORIGEM_DA_TAREFA_DE_TELEFONE,
  textoDaTarefaDeTelefone,
} from "@/lib/leads/telefone-invalido-na-captacao";
import { criarTarefaDeAlerta } from "@/lib/tarefas/tarefa-de-alerta";

describe("normalizePhoneBR — a régua E.164 BR", () => {
  it.each([
    ["+5512999996762", "+5512999996762"],
    ["5512999996762", "+5512999996762"],
    ["(12) 99999-6762", "+5512999996762"],
    ["+551232345678", "+551232345678"],
    ["1133334444", "+551133334444"],
    ["+553284793302", "+5532984793302"],
    ["+14155550123", "+14155550123"],
    ["+351912345678", "+351912345678"],
    // Internacionais de verdade não podem ser barrados (cadastro manual também usa).
    ["+442079460958", "+442079460958"],
    ["+5491123456789", "+5491123456789"],
    ["+4930123456", "+4930123456"],
    ["+33612345678", "+33612345678"],
    ["+61412345678", "+61412345678"],
    ["+8613800138000", "+8613800138000"],
    ["+298123456", "+298123456"],
    ["+50012345", "+50012345"],
  ])("aceita %s → %s", (bruto, esperado) => {
    expect(normalizePhoneBR(bruto)).toBe(esperado);
  });

  it.each([
    ["+15999962", "o caso de 20/12: + e 8 dígitos"],
    ["+21999962", "+ e 8 dígitos com DDD 21"],
    ["+31999962", "+ e 8 dígitos com DDD 31"],
    ["+61999962", "+ e 8 dígitos com DDD 61"],
    ["+819999962", "+ e 9 dígitos com DDD 81"],
    ["+1599996762", "+1 com 10 dígitos"],
    ["+55129999", "+55 curto"],
    ["+5501999996762", "DDD que começa em 0"],
    ["+5520999996762", "DDD que termina em 0"],
    ["+5512899996762", "9 dígitos locais sem começar em 9"],
    ["+551212345678", "fixo começando em 1"],
    ["0199999676", "10 dígitos com DDD 01"],
    ["12345678", "8 dígitos soltos"],
    ["", "vazio"],
  ])("recusa %s (%s)", (bruto) => {
    expect(normalizePhoneBR(bruto)).toBeNull();
  });
});

describe("lead sem telefone utilizável: tarefa urgente, para hoje", () => {
  it("com o telefone bruto: o texto mostra o que o formulário mandou", () => {
    const t = textoDaTarefaDeTelefone({ telefoneBruto: "+15999962", fonte: "LP Tabatinga v5" });
    expect(t.titulo).toContain("Telefone inválido");
    expect(t.descricao).toContain("+15999962");
    expect(t.descricao).toContain("LP Tabatinga v5");
    expect(t.descricao).toContain("fora da régua");
  });

  it("sem telefone nenhum: o texto diz que chegou sem", () => {
    const t = textoDaTarefaDeTelefone({ telefoneBruto: null, fonte: "LP Tabatinga v5" });
    expect(t.titulo).toContain("sem telefone");
  });

  it("telefone inválido: tarefa urgente, para hoje", async () => {
    const criar = vi.fn(async () => ({ ok: true as const, tarefa_id: "t1", assigned_to: "u1" }));
    await avisarCaptacaoSemTelefone(
      {} as never,
      { organizationId: "org-1", leadId: "lead-1", contactId: null, telefoneBruto: "+15999962", fonte: "LP" },
      criar,
    );
    expect(criar).toHaveBeenCalledWith(
      {},
      expect.objectContaining({
        organizationId: "org-1",
        leadId: "lead-1",
        prioridade: "urgent",
        venceEmDias: 0,
        origem: ORIGEM_DA_TAREFA_DE_TELEFONE,
      }),
    );
  });

  it("sem telefone nenhum: prioridade alta, não urgente (o formulário pode ser só de e-mail)", async () => {
    const criar = vi.fn(async () => ({ ok: true as const, tarefa_id: "t1", assigned_to: "u1" }));
    await avisarCaptacaoSemTelefone(
      {} as never,
      { organizationId: "org-1", leadId: "lead-1", contactId: null, telefoneBruto: null, fonte: "LP" },
      criar,
    );
    expect(criar).toHaveBeenCalledWith({}, expect.objectContaining({ prioridade: "high", venceEmDias: 0 }));
  });
});

describe("criarTarefaDeAlerta — o aviso não morre por falta de dono", () => {
  const pedido = { organizationId: "org-1", titulo: "x", prioridade: "urgent" as const, leadId: "l1", origem: "o" };

  it("com dono: uma tentativa, para o dono", async () => {
    const criar = vi.fn(async () => ({ ok: true as const, tarefa_id: "t1", assigned_to: "u1" }));
    await criarTarefaDeAlerta({} as never, pedido, criar);
    expect(criar).toHaveBeenCalledTimes(1);
    expect((criar.mock.calls[0] as unknown[])[1]).toMatchObject({ atribuirA: "dono_do_lead" });
  });

  it("sem dono: cria sem responsável, na lista da equipe", async () => {
    const criar = vi
      .fn()
      .mockResolvedValueOnce({ ok: false, codigo: "sem_dono" })
      .mockResolvedValueOnce({ ok: true, tarefa_id: "t2", assigned_to: null });
    const r = await criarTarefaDeAlerta({} as never, pedido, criar);
    expect(r).toEqual({ ok: true, tarefa_id: "t2", assigned_to: null });
    expect((criar.mock.calls[1] as unknown[])[1]).toMatchObject({ atribuirA: { exato: null } });
  });

  it("nunca lança", async () => {
    const criar = vi.fn(async () => {
      throw new Error("pool fora");
    });
    await expect(criarTarefaDeAlerta({} as never, pedido, criar)).resolves.toMatchObject({ ok: false, codigo: "falha" });
  });
});
