import { describe, expect, it } from "vitest";

import {
  etapaDaCategoria,
  etapasDoFieldMap,
  ligacaoAtendida,
  regraDeRegistroDoFieldMap,
  registrarForaDoFiltro,
  motivoDaPerdaDoTresC,
  categoriaDaTabulacao,
  fonteDoTresC,
  isTresCPayload,
  lerEventoDoTresC,
  tarefaDaCategoria,
  type EventoLidoDoTresC,
} from "./tres-c";

/** Evento SIMULADO no formato que integradores descrevem (a confirmar com um evento real). */
function historico(qualificacao: string | null, extra: Record<string, unknown> = {}) {
  return {
    event: "call-history-was-created",
    body: {
      data: {
        callHistory: {
          sid: "abc123",
          number: "12997582264",
          status_id: 7,
          hangup_cause: "NORMAL_CLEARING",
          qualification: qualificacao ? { id: 55, name: qualificacao, note: "falou com a esposa" } : null,
          mailing_data: { identifier: "cv-TESTE-1", Nome: "Lead Teste" },
          agent: { id: 9, name: "Arielle" },
          campaign: { id: 3, name: "Macro · Tabatinga retomada" },
          ...extra,
        },
      },
    },
  };
}

function lido(q: string | null, extra: Record<string, unknown> = {}): EventoLidoDoTresC {
  const r = lerEventoDoTresC(historico(q, extra));
  if (!r) throw new Error("não leu");
  return r;
}

describe("fonteDoTresC: opt-in pelo nome da fonte", () => {
  it("só nomes que começam com 3C", () => {
    expect(fonteDoTresC("3C · Tabatinga")).toBe(true);
    expect(fonteDoTresC("3c tabatinga")).toBe(true);
    expect(fonteDoTresC("Kommo · Lead Ads")).toBe(false);
    expect(fonteDoTresC("Formulário 3C")).toBe(false);
    expect(fonteDoTresC("3CX")).toBe(false);
    expect(fonteDoTresC(null)).toBe(false);
  });
});

describe("isTresCPayload / lerEventoDoTresC", () => {
  it("reconhece o histórico em body.data.callHistory e lê os campos", () => {
    const r = lido("Visita agendada");
    expect(r.evento).toBe("call-history-was-created");
    expect(r.chamadaId).toBe("abc123");
    expect(r.identificador).toBe("cv-TESTE-1");
    expect(r.telefone).toBe("+5512997582264");
    expect(r.qualificacao).toEqual({ id: "55", nome: "Visita agendada", nota: "falou com a esposa" });
    expect(r.agente).toBe("Arielle");
    expect(r.campanha).toBe("Macro · Tabatinga retomada");
  });

  it("aceita outros envelopes e nomes de campo (callHistory na raiz, qualification_name, mailing_data em texto)", () => {
    const r = lerEventoDoTresC({
      callHistory: {
        id: 991,
        phone: "(12) 99758-2264",
        qualification_name: "Sem interesse",
        mailing_data: JSON.stringify({ identifier: "cv-10931" }),
      },
    });
    expect(r?.evento).toBe("call-history-was-created");
    expect(r?.chamadaId).toBe("991");
    expect(r?.identificador).toBe("cv-10931");
    expect(r?.qualificacao.nome).toBe("Sem interesse");
  });

  it("call-was-connected: call + mailing", () => {
    const r = lerEventoDoTresC({ call: { id: "c-1", telephony_id: "t-1" }, mailing: { data: { identifier: "cv-1" } } });
    expect(r?.evento).toBe("call-was-connected");
    expect(r?.chamadaId).toBe("c-1");
    expect(r?.identificador).toBe("cv-1");
  });

  it("evento REAL do 3C (09/12): corpo dentro da chave com o nome do evento; causa em hangupCause.text", () => {
    const corpo = {
      bootTime: "2026-12-09T14:14:52.077726132Z",
      callHistory: {
        _id: "6b19625ce43c25de010e7784",
        sid: "",
        list: { id: 5404645, name: "tab_c11_altus_perdido_intencao_20261209.csv" },
        agent: { id: 0, name: null },
        number: "5512900000000",
        status: 15,
        campaign: { id: 348218, name: "Macro · Tabatinga retomada" },
        recorded: true,
        hangup_cause: 131,
        mailing_data: {
          _id: "m1",
          data: { Nome: "Lead Teste", cluster_origem: "11 - altus_perdido_intencao" },
          phone: "5512900000000",
          identifier: "cv-TESTE-REAL",
        },
        telephony_id: "UwSkkkqf9b",
        qualification: null,
      },
      hangupCause: { id: 131, text: "Recurring iOS voicemail", color: "#505050" },
      webhookEvent: null,
      qualificationList: { id: 40407, name: "Macro · Ativações", type: 1 },
    };
    const real = { "call-history-was-created": corpo };
    expect(isTresCPayload(real)).toBe(true);
    const r = lerEventoDoTresC(real);
    expect(r?.evento).toBe("call-history-was-created");
    expect(r?.chamadaId).toBe("6b19625ce43c25de010e7784");
    expect(r?.identificador).toBe("cv-TESTE-REAL");
    expect(r?.campanha).toBe("Macro · Tabatinga retomada");
    expect(r?.causaDoDesligamento).toBe("Recurring iOS voicemail");
    expect(r && categoriaDaTabulacao(r)).toBe("nao_atendeu");
    for (const texto of ["No answer from user (user alerted)", "Unallocated (unassigned) number", "Outgoing calls barred"]) {
      const x = lerEventoDoTresC({ "call-history-was-created": { ...corpo, hangupCause: { id: 1, text: texto } } });
      expect(x && categoriaDaTabulacao(x)).toBe("nao_atendeu");
    }
  });

  it("corpo de formulário não é do 3C", () => {
    expect(isTresCPayload({ nome: "Maria", telefone: "11999990000" })).toBe(false);
    expect(isTresCPayload({ call: { id: 1 } })).toBe(false);
    expect(lerEventoDoTresC({ email: "x@y.com" })).toBeNull();
  });
});

describe("categoriaDaTabulacao", () => {
  const casos: Array<[string, string]> = [
    ["Visita agendada", "visita_agendada"],
    ["VA", "visita_agendada"],
    ["Agendou visita no plantão", "visita_agendada"],
    ["Retornar", "retorno"],
    ["RT", "retorno"],
    ["Ligar depois", "retorno"],
    ["Sem interesse", "sem_interesse"],
    ["Já comprou", "sem_interesse"],
    ["SI", "sem_interesse"],
    ["Não atendeu", "nao_atendeu"],
    ["Caixa postal", "nao_atendeu"],
    ["NA", "nao_atendeu"],
    ["Limite de tempo excedido", "nao_atendeu"],
    ["Número inválido", "numero_invalido"],
    ["NI", "numero_invalido"],
    ["Atendeu", "em_atendimento"],
    ["AT", "em_atendimento"],
    ["QG", "em_atendimento"],
    ["BANT incompleto", "em_atendimento"],
    // Tabulação personalizada da campanha "Macro · Tabatinga retomada" (08/12, Andreia ficou em Repescagem).
    ["Conectou", "em_atendimento"],
    ["CONECTOU", "em_atendimento"],
    ["Conectado", "em_atendimento"],
    ["Não conectou", "nao_atendeu"],
    ["Sem conexão", "nao_atendeu"],
    ["Desconectou", "nao_atendeu"],
    ["Cliente bravo com a obra", "nao_mapeada"],
  ];
  for (const [tabulacao, esperado] of casos) {
    it(`"${tabulacao}" → ${esperado}`, () => {
      expect(categoriaDaTabulacao(lido(tabulacao))).toBe(esperado);
    });
  }

  it("sem tabulação, o status de não atendida vira nao_atendeu; o resto fica nao_mapeada", () => {
    expect(categoriaDaTabulacao(lido(null, { status_id: "not_answered" }))).toBe("nao_atendeu");
    expect(categoriaDaTabulacao(lido(null, { status_id: 7, hangup_cause: "NORMAL_CLEARING" }))).toBe("nao_mapeada");
  });
});

describe("tarefaDaCategoria", () => {
  // Segunda-feira, 07/12/2026, 15h de SP (18h UTC).
  const agora = new Date("2026-12-07T18:00:00Z");

  it("BANT incompleto: retorno no próximo dia útil às 10h de SP, com o marcador da chamada", () => {
    const t = tarefaDaCategoria("em_atendimento", lido("Atendeu"), agora);
    expect(t?.venceEm).toBe("2026-12-08T13:00:00.000Z");
    expect(t?.descricao).toContain("[3C abc123]");
    expect(t?.titulo).toContain("{{contact.name}}");
  });

  it("sexta-feira pula para segunda", () => {
    const sexta = new Date("2026-12-11T18:00:00Z");
    expect(tarefaDaCategoria("em_atendimento", lido("Atendeu"), sexta)?.venceEm).toBe("2026-12-14T13:00:00.000Z");
  });

  it("pediu retorno: usa a data informada", () => {
    const t = tarefaDaCategoria("retorno", lido("Retornar", { schedule: "2026-12-15" }), agora);
    expect(t?.venceEm).toBe("2026-12-15T13:00:00.000Z");
    expect(tarefaDaCategoria("retorno", lido("Retornar", { schedule: "16/12/2026 14:30" }), agora)?.venceEm).toBe(
      "2026-12-16T17:30:00.000Z",
    );
  });

  it("pediu retorno sem data: próximo dia útil", () => {
    expect(tarefaDaCategoria("retorno", lido("Retornar"), agora)?.venceEm).toBe("2026-12-08T13:00:00.000Z");
  });

  it("visita agendada: confirmar na véspera; sem data, próximo dia útil; prioridade alta", () => {
    const t = tarefaDaCategoria("visita_agendada", lido("Visita agendada", { schedule: "2026-12-12" }), agora);
    expect(t?.venceEm).toBe("2026-12-11T13:00:00.000Z");
    expect(t?.prioridade).toBe("high");
    expect(tarefaDaCategoria("visita_agendada", lido("Visita agendada"), agora)?.venceEm).toBe("2026-12-08T13:00:00.000Z");
  });

  it("sem interesse, não atendeu, número inválido e não mapeada: sem tarefa", () => {
    for (const c of ["sem_interesse", "nao_atendeu", "numero_invalido", "nao_mapeada"] as const) {
      expect(tarefaDaCategoria(c, lido("x"), agora)).toBeNull();
    }
  });
});

describe("gravação no evento", () => {
  it("lê `recording` (URL da API do 3C) e `recorded`", () => {
    const l = lerEventoDoTresC(
      historico("Atendeu", { recording: "https://macro.3c.plus/api/v1/calls/abc123/recording", recorded: true }),
    )!;
    expect(l.gravacao).toBe("https://macro.3c.plus/api/v1/calls/abc123/recording");
    expect(l.gravada).toBe(true);
  });

  it("tolera `recording_url` e `recordings[]`; ignora o que não é https", () => {
    expect(lerEventoDoTresC(historico("Atendeu", { recording_url: "https://x.3c.plus/r.mp3" }))!.gravacao).toBe("https://x.3c.plus/r.mp3");
    expect(lerEventoDoTresC(historico("Atendeu", { recordings: [{ url: "https://x.3c.plus/a.mp3" }] }))!.gravacao).toBe("https://x.3c.plus/a.mp3");
    expect(lerEventoDoTresC(historico("Atendeu", { recording: "2023/06/29/arquivo" }))!.gravacao).toBeNull();
    expect(lerEventoDoTresC(historico("Atendeu"))!.gravada).toBeNull();
  });
});

// ─── fork 8004: mapa de etapas da fonte, atendida sem tabulação, registro fora do filtro ───
describe("fork 8004", () => {
  it("field_map.etapas sobrepõe o padrão por categoria; null explícito = não move", () => {
    const m = etapasDoFieldMap({ etapas: { nao_atendeu: "Em contato", retorno: null, lixo: "x" } });
    expect(etapaDaCategoria("nao_atendeu", m)).toBe("Em contato");
    expect(etapaDaCategoria("retorno", m)).toBeNull();
    expect(etapaDaCategoria("visita_agendada", m)).toBe("Visita Agendada");
    expect(etapasDoFieldMap({ campanhas: ["1"] })).toBeNull();
  });
  it("atendida: pela tabulação, ou 20 s de conversa quando não há tabulação", () => {
    expect(ligacaoAtendida("visita_agendada", 0)).toBe(true);
    expect(ligacaoAtendida("nao_atendeu", 300)).toBe(false);
    expect(ligacaoAtendida("nao_mapeada", 478)).toBe(true);
    expect(ligacaoAtendida("nao_mapeada", 4)).toBe(false);
    expect(ligacaoAtendida("nao_mapeada", null)).toBe(false);
  });
  it("registro fora do filtro exige campanha E agente das listas", () => {
    const regra = regraDeRegistroDoFieldMap({ registrar_ligacoes: { campanhas: ["MANUAL"], agentes: ["Arielle"] } });
    expect(registrarForaDoFiltro({ campanha: "MANUAL", campanhaId: "1", agente: "Arielle" }, regra)).toBe(true);
    expect(registrarForaDoFiltro({ campanha: "manual", campanhaId: null, agente: "arielle" }, regra)).toBe(true);
    expect(registrarForaDoFiltro({ campanha: "MANUAL", campanhaId: null, agente: "Lucas Ribeiro" }, regra)).toBe(false);
    expect(registrarForaDoFiltro({ campanha: "Outra", campanhaId: null, agente: "Arielle" }, regra)).toBe(false);
    expect(registrarForaDoFiltro({ campanha: "MANUAL", campanhaId: null, agente: "Arielle" }, null)).toBe(false);
    expect(regraDeRegistroDoFieldMap({ registrar_ligacoes: {} })).toBeNull();
    // Sem agentes não há regra: "MANUAL" sozinho pegaria ligação de outro cliente do 3C.
    expect(regraDeRegistroDoFieldMap({ registrar_ligacoes: { campanhas: ["MANUAL"] } })).toBeNull();
    expect(registrarForaDoFiltro({ campanha: "MANUAL", campanhaId: null, agente: "Arielle" }, { campanhas: ["MANUAL"], agentes: null })).toBe(false);
  });
});

describe("pedido Sem interesse/Perdidos (itens 1 e 4)", () => {
  const cat = (nome: string) =>
    categoriaDaTabulacao({ qualificacao: { nome }, statusId: null, causaDoDesligamento: null } as unknown as EventoLidoDoTresC);

  it("'Não qualificada' não cai em em_atendimento (nem cria 'Completar o BANT')", () => {
    expect(cat("Não qualificada")).toBe("nao_mapeada");
    expect(cat("NAO QUALIFICADO")).toBe("nao_mapeada");
    expect(cat("Qualificado")).toBe("em_atendimento");
  });

  it("motivo da perda do sem_interesse vem do funil; sem rótulo continua 'other'", () => {
    expect(motivoDaPerdaDoTresC("sem_interesse", null)).toBe("other");
    expect(motivoDaPerdaDoTresC("sem_interesse", { lost_reasons: ["Preço"] })).toBe("other");
    expect(
      motivoDaPerdaDoTresC("sem_interesse", { lost_reasons: [{ label: "Sem interesse", categoria: "Desqualificação" }] }),
    ).toBe("Sem interesse");
    expect(motivoDaPerdaDoTresC("sem_interesse", { lost_reasons: ["Não tem interesse"] })).toBe("Não tem interesse");
    expect(motivoDaPerdaDoTresC("numero_invalido", { lost_reasons: ["Sem interesse"] })).toBe("other");
  });
});
