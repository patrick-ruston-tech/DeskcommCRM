import { describe, expect, it } from "vitest";

import {
  acharCdrDaLigacao,
  cdrEncerrado,
  instante4com,
  interpretarDiscagem,
  resultadoDoCdr,
  rotulo4com,
  telefoneE164,
  telefoneMascarado,
  textoDaLigacao,
} from "./api4com";

describe("telefoneE164", () => {
  it("normaliza máscara, DDI e zero de tronco", () => {
    expect(telefoneE164("(47) 99999-1234")).toBe("+5547999991234");
    expect(telefoneE164("+55 47 99999-1234")).toBe("+5547999991234");
    expect(telefoneE164("047999991234")).toBe("+5547999991234");
    expect(telefoneE164("4733334444")).toBe("+554733334444");
  });
  it("põe o 9 em celular antigo de 8 dígitos", () => {
    expect(telefoneE164("47 8888-1234")).toBe("+5547988881234");
  });
  it("recusa o que não é número brasileiro plausível", () => {
    expect(telefoneE164("")).toBeNull();
    expect(telefoneE164("123")).toBeNull();
    expect(telefoneE164("10 99999-1234")).toBeNull();
    expect(telefoneE164("47 89999-1234")).toBeNull();
  });
});

describe("telefoneMascarado", () => {
  it("mostra só DDD e os 4 finais", () => {
    expect(telefoneMascarado("+5547999991234")).toBe("+55 47 *****-1234");
    expect(telefoneMascarado(null)).toBe("***");
  });
});

describe("interpretarDiscagem", () => {
  it("2xx = ok com o id", () => {
    expect(interpretarDiscagem(200, { id: "abc" })).toEqual({ ok: true, chamadaId: "abc" });
  });
  it("401/429/5xx/4xx viram erros distintos; só falha de rede/5xx é incerta", () => {
    expect(interpretarDiscagem(401, {})).toMatchObject({ ok: false, erro: "provedor_auth", incerto: false });
    expect(interpretarDiscagem(429, {})).toMatchObject({ ok: false, erro: "provedor_limite", incerto: false });
    expect(interpretarDiscagem(0, null)).toMatchObject({ ok: false, erro: "provedor_indisponivel", incerto: true });
    expect(interpretarDiscagem(502, {})).toMatchObject({ ok: false, incerto: true });
    expect(interpretarDiscagem(422, { error: { message: "ramal offline" } })).toMatchObject({
      ok: false,
      erro: "provedor_recusou",
      mensagem: "ramal offline",
    });
  });
});

describe("horário da API4COM (Brasília rotulado Z)", () => {
  it("instante4com e rotulo4com são inversos", () => {
    const real = Date.parse("2026-12-18T18:00:00Z") / 1000;
    expect(instante4com(rotulo4com(real))).toBe(real);
    expect(instante4com("2026-12-18T15:00:00.000Z")).toBe(real);
    expect(instante4com("2026-12-18 15:00:00")).toBe(real);
    expect(instante4com(null)).toBeNull();
  });
});

describe("resultadoDoCdr", () => {
  it("atendida: conversa > 0 com encerramento normal, com gravação", () => {
    const r = resultadoDoCdr({ hangup_cause: "NORMAL_CLEARING", duration: 95, record_url: "https://listener.api4com.com/x.mp3" });
    expect(r).toMatchObject({ atendida: true, rotulo: "atendida", duracaoS: 95, fim: "user_ended" });
    expect(r.gravacao).toBe("https://listener.api4com.com/x.mp3");
  });
  it("não atendida, ocupado e número inexistente; sem gravação", () => {
    expect(resultadoDoCdr({ hangup_cause: "NO_ANSWER", duration: 0, record_url: "https://x/y" })).toMatchObject({
      atendida: false,
      rotulo: "não atendida",
      gravacao: null,
    });
    expect(resultadoDoCdr({ hangupCause: "USER_BUSY", duration: 0 })).toMatchObject({ rotulo: "ocupado", fim: "busy" });
    expect(resultadoDoCdr({ hangup_cause: "UNALLOCATED_NUMBER" }).rotulo).toBe("número inexistente");
  });
  it("aceita o formato do webhook (camelCase)", () => {
    expect(resultadoDoCdr({ hangupCause: "NORMAL_CLEARING", duration: "12", recordUrl: "https://a/b" })).toMatchObject({
      atendida: true,
      duracaoS: 12,
      gravacao: "https://a/b",
    });
  });
  it("cdrEncerrado exige fim e causa", () => {
    expect(cdrEncerrado({ ended_at: "2026-12-18T15:00:00Z", hangup_cause: "NO_ANSWER" })).toBe(true);
    expect(cdrEncerrado({ hangup_cause: "NO_ANSWER" })).toBe(false);
    expect(cdrEncerrado({ ended_at: "2026-12-18T15:00:00Z" })).toBe(false);
  });
});

describe("acharCdrDaLigacao", () => {
  const org = "11111111-1111-4111-8111-111111111111";
  const id = "22222222-2222-4222-8222-222222222222";
  it("casa pelo voice_call_id E pela organização (nunca o de outra org)", () => {
    const lista = [
      { id: "a", metadata: { voice_call_id: id, org: "outra" } },
      { id: "b", metadata: JSON.stringify({ voice_call_id: id, org }) },
    ];
    expect(acharCdrDaLigacao(lista, id, org)?.id).toBe("b");
    expect(acharCdrDaLigacao([{ metadata: { widget_ev: 1 } }], id, org)).toBeNull();
    expect(acharCdrDaLigacao(null, id, org)).toBeNull();
  });
});

describe("textoDaLigacao", () => {
  it("não leva telefone e mostra duração e gravação", () => {
    const t = textoDaLigacao({
      provedor: "api4com",
      final: { atendida: true, rotulo: "atendida", duracaoS: 130, gravacao: "https://g" },
      ramal: "1055",
    });
    expect(t).toContain("ramal 1055");
    expect(t).toContain("2 min 10 s");
    expect(t).toContain("Gravação: https://g");
  });
  it("3C mostra agente e tabulação", () => {
    const t = textoDaLigacao({
      provedor: "3c",
      final: { atendida: false, rotulo: "não atendida", duracaoS: 0, gravacao: null },
      agente: "Arielle",
      tabulacao: "Caixa postal",
    });
    expect(t).toBe("📞 Ligação 3C · Arielle — não atendida\nTabulação: Caixa postal");
  });
});
