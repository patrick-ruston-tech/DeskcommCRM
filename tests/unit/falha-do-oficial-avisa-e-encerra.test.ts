/**
 * A RECUSA DE ENTREGA DO WHATSAPP OFICIAL NÃO É MAIS SILENCIOSA (Macro, 7444, 20/12).
 *
 * A Meta aceitou o D0 do Paulo (200 com `wamid`) e recusou a entrega 9 segundos
 * depois com 131026: o número de 8 dígitos não tinha WhatsApp. A inscrição só
 * registrou `followup_message_failed` e entrou na espera do D1. Ninguém foi avisado.
 *
 * O que este arquivo prende (`lib/followup/falha-do-oficial.ts`):
 *
 * 1. a classificação dos códigos (o que é do número, o que é limite de marketing,
 *    o que é transitório e o que é recusa da Meta);
 * 2. 131026 de uma mensagem do follow-up: marca o número no contato (sem apagar
 *    nada), encerra a inscrição com `numero_sem_whatsapp` e cria tarefa URGENTE;
 * 3. 131049 sem modelo de reserva no passo: a régua segue (nada é encerrado),
 *    e nasce uma tarefa que diz por que não houve reenvio automático;
 * 4. a mesma falha reentregue não cria a segunda tarefa (a chave por mensagem);
 * 5. envio fora do follow-up: só a marca do número, sem tarefa;
 * 6. a marca vale só para o mesmo número, no mesmo canal, dentro da validade;
 * 7. nada lança: erro de banco vira `erro` no desfecho.
 *
 * ─── SABOTAGEM ─────────────────────────────────────────────────────────────
 * - Tirar o insert do evento `oficial_falha_de_entrega` antes da tarefa: o caso 4
 *   fica vermelho (duas tarefas para a mesma falha).
 * - Encerrar a inscrição em qualquer classe: o caso 3 fica vermelho.
 * - Trocar `samePhone` por `true` em `numeroRecusadoVale`: o caso do telefone
 *   corrigido fica vermelho.
 */
import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

import {
  CHAVE_DA_MARCA,
  classificarFalhaDoOficial,
  finalDoTelefone,
  numeroRecusadoVale,
  textoDoAlerta,
  tratarFalhaDoOficial,
  VALIDADE_DA_MARCA_MS,
} from "@/lib/followup/falha-do-oficial";

type Op = { metodo: string; args: unknown[] };
type Chamada = { tabela: string; ops: Op[] };
type Resposta = { data: unknown; error: { message: string; code?: string } | null };

/** PostgREST de mentira: grava cada cadeia e responde pelo `responder`. */
function fakeAdmin(responder: (c: Chamada) => Resposta) {
  const chamadas: Chamada[] = [];
  const admin = {
    from(tabela: string) {
      const chamada: Chamada = { tabela, ops: [] };
      chamadas.push(chamada);
      const builder: Record<string, unknown> = {};
      const encadear = (metodo: string) => (...args: unknown[]) => {
        chamada.ops.push({ metodo, args });
        return builder;
      };
      for (const m of ["select", "eq", "in", "neq", "or", "order", "limit", "update", "insert"]) {
        builder[m] = encadear(m);
      }
      builder.maybeSingle = () => {
        chamada.ops.push({ metodo: "maybeSingle", args: [] });
        return Promise.resolve(responder(chamada));
      };
      builder.then = (ok: (r: Resposta) => unknown, ko?: (e: unknown) => unknown) =>
        Promise.resolve(responder(chamada)).then(ok, ko);
      return builder;
    },
  };
  return { admin: admin as never, chamadas };
}

const tem = (c: Chamada, metodo: string) => c.ops.some((o) => o.metodo === metodo);
const argDe = (c: Chamada, metodo: string) => c.ops.find((o) => o.metodo === metodo)?.args[0];

const ORG = "org-1";
const CANAL = "canal-oficial";
const TELEFONE = "+5512999996762";

interface Cena {
  vinculo: boolean;
  statusDaInscricao: string;
  eventoJaExiste: boolean;
  erroNaTrilha?: boolean;
  tarefaAberta?: boolean;
}

function responderPara(cena: Cena) {
  return (c: Chamada): Resposta => {
    if (c.tabela === "contacts" && tem(c, "update")) return { data: null, error: null };
    if (c.tabela === "contacts")
      return { data: { phone_number: TELEFONE, source_metadata: { utm_source: "fb" } }, error: null };
    if (c.tabela === "followup_delivery_events") {
      if (cena.erroNaTrilha) return { data: null, error: { message: "boom" } };
      return { data: cena.vinculo ? [{ enrollment_id: "insc-1", node_id: "d0" }] : [], error: null };
    }
    if (c.tabela === "followup_enrollments" && tem(c, "update"))
      return { data: [{ id: "insc-1" }], error: null };
    if (c.tabela === "followup_enrollments")
      return {
        data: { id: "insc-1", status: cena.statusDaInscricao, current_node_id: "w1", lead_id: "lead-1" },
        error: null,
      };
    if (c.tabela === "followup_enrollment_events") {
      const evento = argDe(c, "insert") as { event_type: string };
      if (evento.event_type === "oficial_falha_de_entrega" && cena.eventoJaExiste)
        return { data: null, error: { message: "duplicate key", code: "23505" } };
      return { data: null, error: null };
    }
    if (c.tabela === "messages") return { data: { template_name: "macro_sem_d0_sjc_litoral" }, error: null };
    if (c.tabela === "crm_tasks") return { data: cena.tarefaAberta ? [{ id: "t-aberta" }] : [], error: null };
    return { data: null, error: null };
  };
}

function falha(codigo: string) {
  return {
    organizationId: ORG,
    channelSessionId: CANAL,
    messageId: "msg-1",
    contactId: "contato-1",
    telefone: TELEFONE,
    codigo,
    tituloDaMeta: "Message undeliverable",
  };
}

const AGORA = new Date("2026-12-20T14:55:50Z");

describe("classificação dos códigos da Meta", () => {
  it.each([
    ["131026", "numero_sem_whatsapp"],
    ["131049", "limite_de_marketing"],
    ["2", "transitoria"],
    ["131000", "transitoria"],
    ["130472", "recusa_da_meta"],
    ["132015", "recusa_da_meta"],
    ["", "recusa_da_meta"],
  ])("%s → %s", (codigo, classe) => {
    expect(classificarFalhaDoOficial(codigo)).toBe(classe);
  });
});

describe("tratarFalhaDoOficial", () => {
  it("131026 do follow-up: marca o número, encerra a inscrição e cria tarefa urgente", async () => {
    const { admin, chamadas } = fakeAdmin(
      responderPara({ vinculo: true, statusDaInscricao: "active", eventoJaExiste: false }),
    );
    const criarTarefa = vi.fn(async () => ({ ok: true as const, tarefa_id: "t1", assigned_to: "u1" }));

    const desfecho = await tratarFalhaDoOficial(
      admin,
      { porta: {} as never, agora: () => AGORA, criarTarefa },
      falha("131026"),
    );

    expect(desfecho).toBe("tarefa_criada");

    // A marca entra no contato SEM apagar o resto do `source_metadata` nem o telefone.
    const marcacao = chamadas.find((c) => c.tabela === "contacts" && tem(c, "update"))!;
    const gravado = argDe(marcacao, "update") as Record<string, unknown>;
    expect(Object.keys(gravado)).toEqual(["source_metadata"]);
    expect(gravado.source_metadata).toEqual({
      utm_source: "fb",
      [CHAVE_DA_MARCA]: { telefone: TELEFONE, codigo: "131026", channel_session_id: CANAL, em: AGORA.toISOString() },
    });

    // A inscrição morre com o motivo, e só se ainda estava viva.
    const encerramento = chamadas.find((c) => c.tabela === "followup_enrollments" && tem(c, "update"))!;
    expect(argDe(encerramento, "update")).toMatchObject({
      status: "cancelled",
      cancel_reason: "numero_sem_whatsapp",
    });
    expect(tem(encerramento, "in")).toBe(true);

    const eventos = chamadas
      .filter((c) => c.tabela === "followup_enrollment_events")
      .map((c) => (argDe(c, "insert") as { event_type: string }).event_type);
    expect(eventos).toEqual(["oficial_falha_de_entrega", "cancelled_numero_sem_whatsapp"]);

    expect(criarTarefa).toHaveBeenCalledTimes(1);
    const pedido = (criarTarefa.mock.calls[0] as unknown[])[1] as Record<string, unknown>;
    expect(pedido).toMatchObject({
      organizationId: ORG,
      prioridade: "urgent",
      venceEmDias: 0,
      leadId: "lead-1",
      contactId: "contato-1",
    });
    expect(String(pedido.descricao)).toContain("***6762");
    expect(String(pedido.descricao)).toContain("macro_sem_d0_sjc_litoral");
    expect(String(pedido.descricao)).not.toContain(TELEFONE);
  });

  it("131049: a régua segue (nada é encerrado), mas nasce a tarefa", async () => {
    const { admin, chamadas } = fakeAdmin(
      responderPara({ vinculo: true, statusDaInscricao: "active", eventoJaExiste: false }),
    );
    const criarTarefa = vi.fn(async () => ({ ok: true as const, tarefa_id: "t1", assigned_to: null }));

    const desfecho = await tratarFalhaDoOficial(admin, { porta: {} as never, criarTarefa }, falha("131049"));

    expect(desfecho).toBe("tarefa_criada");
    expect(chamadas.some((c) => c.tabela === "followup_enrollments" && tem(c, "update"))).toBe(false);
    expect(chamadas.some((c) => c.tabela === "contacts" && tem(c, "update"))).toBe(false);
    expect(((criarTarefa.mock.calls[0] as unknown[])[1] as { prioridade: string }).prioridade).toBe("high");
    expect(((criarTarefa.mock.calls[0] as unknown[])[1] as { descricao: string }).descricao).toContain(
      "Reenvio automático não feito: este passo não tem modelo de utilidade de reserva.",
    );
  });

  it("131049 de novo no passo seguinte: com a tarefa ainda aberta, não empilha outra", async () => {
    const { admin, chamadas } = fakeAdmin(
      responderPara({ vinculo: true, statusDaInscricao: "active", eventoJaExiste: false, tarefaAberta: true }),
    );
    const criarTarefa = vi.fn();

    const desfecho = await tratarFalhaDoOficial(admin, { porta: {} as never, criarTarefa }, falha("131049"));

    expect(desfecho).toBe("tarefa_ja_aberta");
    expect(criarTarefa).not.toHaveBeenCalled();
    const busca = chamadas.find((c) => c.tabela === "crm_tasks")!;
    expect(busca.ops).toContainEqual({ metodo: "eq", args: ["followup_node_id", "falha_oficial:limite_de_marketing"] });
  });

  it("a tarefa não nasce: o aviso vai para a Central, não morre no log", async () => {
    const { admin, chamadas } = fakeAdmin(
      responderPara({ vinculo: true, statusDaInscricao: "active", eventoJaExiste: false }),
    );
    const criarTarefa = vi.fn(async () => ({ ok: false as const, codigo: "falha" as const }));

    const desfecho = await tratarFalhaDoOficial(admin, { porta: {} as never, criarTarefa }, falha("130472"));

    expect(desfecho).toBe("tarefa_nao_criada");
    const aviso = chamadas.find((c) => c.tabela === "agent_inbox_items")!;
    expect(argDe(aviso, "insert")).toMatchObject({
      organization_id: ORG,
      kind: "followup_dead",
      ref_kind: "followup_enrollment",
      ref_id: "insc-1",
    });
  });

  it("a tarefa fica presa à inscrição, como tarefa de fluxo", async () => {
    const { admin } = fakeAdmin(
      responderPara({ vinculo: true, statusDaInscricao: "active", eventoJaExiste: false }),
    );
    const criarTarefa = vi.fn(async () => ({ ok: true as const, tarefa_id: "t1", assigned_to: null }));

    await tratarFalhaDoOficial(admin, { porta: {} as never, criarTarefa }, falha("2"));

    expect((criarTarefa.mock.calls[0] as unknown[])[1]).toMatchObject({
      sourceKind: "followup",
      followupEnrollmentId: "insc-1",
      followupNodeId: "falha_oficial:transitoria",
    });
  });

  it("a mesma falha reentregue não cria a segunda tarefa nem encerra de novo", async () => {
    const { admin, chamadas } = fakeAdmin(
      responderPara({ vinculo: true, statusDaInscricao: "active", eventoJaExiste: true }),
    );
    const criarTarefa = vi.fn();

    const desfecho = await tratarFalhaDoOficial(admin, { porta: {} as never, criarTarefa }, falha("131026"));

    expect(desfecho).toBe("ja_tratada");
    expect(criarTarefa).not.toHaveBeenCalled();
    expect(chamadas.some((c) => c.tabela === "followup_enrollments" && tem(c, "update"))).toBe(false);
  });

  it("envio fora do follow-up: só a marca do número, sem tarefa", async () => {
    const { admin, chamadas } = fakeAdmin(
      responderPara({ vinculo: false, statusDaInscricao: "active", eventoJaExiste: false }),
    );
    const criarTarefa = vi.fn();

    const desfecho = await tratarFalhaDoOficial(admin, { porta: {} as never, criarTarefa }, falha("131026"));

    expect(desfecho).toBe("fora_do_fluxo");
    expect(chamadas.some((c) => c.tabela === "contacts" && tem(c, "update"))).toBe(true);
    expect(criarTarefa).not.toHaveBeenCalled();
  });

  it("inscrição já encerrada: a tarefa nasce, o encerramento não se repete", async () => {
    const { admin, chamadas } = fakeAdmin(
      responderPara({ vinculo: true, statusDaInscricao: "cancelled", eventoJaExiste: false }),
    );
    const criarTarefa = vi.fn(async () => ({ ok: true as const, tarefa_id: "t1", assigned_to: null }));

    expect(await tratarFalhaDoOficial(admin, { porta: {} as never, criarTarefa }, falha("131026"))).toBe(
      "tarefa_criada",
    );
    expect(chamadas.some((c) => c.tabela === "followup_enrollments" && tem(c, "update"))).toBe(false);
  });

  it("nunca lança: erro de banco vira `erro`", async () => {
    const { admin } = fakeAdmin(
      responderPara({ vinculo: true, statusDaInscricao: "active", eventoJaExiste: false, erroNaTrilha: true }),
    );
    await expect(
      tratarFalhaDoOficial(admin, { porta: {} as never, criarTarefa: vi.fn() }, falha("131049")),
    ).resolves.toBe("erro");
  });

  it("sem contato na linha: nada a fazer", async () => {
    const { admin, chamadas } = fakeAdmin(() => ({ data: null, error: null }));
    expect(
      await tratarFalhaDoOficial(admin, { porta: {} as never }, { ...falha("131026"), contactId: null }),
    ).toBe("sem_contato");
    expect(chamadas).toHaveLength(0);
  });
});

describe("numeroRecusadoVale — a marca só segura o MESMO número no MESMO canal", () => {
  const marca = { telefone: TELEFONE, codigo: "131026", channel_session_id: CANAL, em: AGORA.toISOString() };

  it("mesmo número, mesmo canal, dentro da validade: segura", () => {
    expect(numeroRecusadoVale(marca, TELEFONE, CANAL, AGORA)).toBe(true);
  });
  it("a grafia sem o nono dígito é o mesmo número", () => {
    expect(numeroRecusadoVale(marca, "+551299996762", CANAL, AGORA)).toBe(true);
  });
  it("telefone corrigido no cadastro: libera", () => {
    expect(numeroRecusadoVale(marca, "+5512988887777", CANAL, AGORA)).toBe(false);
  });
  it("outro canal (o não-oficial, por exemplo): libera", () => {
    expect(numeroRecusadoVale(marca, TELEFONE, "outro-canal", AGORA)).toBe(false);
  });
  it("vencida: libera", () => {
    const depois = new Date(AGORA.getTime() + VALIDADE_DA_MARCA_MS + 1);
    expect(numeroRecusadoVale(marca, TELEFONE, CANAL, depois)).toBe(false);
  });
  it("sem marca ou marca torta: libera", () => {
    expect(numeroRecusadoVale(undefined, TELEFONE, CANAL, AGORA)).toBe(false);
    expect(numeroRecusadoVale({ telefone: TELEFONE }, TELEFONE, CANAL, AGORA)).toBe(false);
  });
});

describe("texto do alerta", () => {
  it("mostra só o final do telefone", () => {
    expect(finalDoTelefone(TELEFONE)).toBe("***6762");
    expect(finalDoTelefone(null)).toBe("número desconhecido");
  });
  it("cada classe diz o código e o que fazer", () => {
    for (const classe of ["numero_sem_whatsapp", "limite_de_marketing", "transitoria", "recusa_da_meta"] as const) {
      const t = textoDoAlerta(classe, { codigo: "999", tituloDaMeta: null, modelo: "m1", telefone: TELEFONE });
      expect(t.titulo).toContain("{{contact.name}}");
      expect(t.descricao).toContain("999");
      expect(t.descricao).toContain('"m1"');
    }
  });
});
