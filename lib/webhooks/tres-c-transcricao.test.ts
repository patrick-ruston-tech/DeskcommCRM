import { beforeEach, describe, expect, it, vi } from "vitest";

import type { EventRow } from "@/lib/event-log/dispatcher";
import { bancoFalso, operacao, type BancoFalso, type Cadeia, type Resposta } from "@/tests/helpers/banco-falso-da-cobranca";

import {
  CHAVE_DO_CONSUMIDOR,
  EVENTO_TRANSCRICAO_DO_TRES_C,
  MODULO_DA_ANOTACAO,
  agendaDeTentativas,
  hostDoTresC,
  idDaAnotacao,
  normalizarResumo,
  processarPedidoDeTranscricao,
  proximaTentativa,
  viasDaGravacao,
  type DepsDaTranscricao,
  type PedidoDeTranscricao,
} from "./tres-c-transcricao";

/**
 * TRANSCRIÇÃO E RESUMO DA LIGAÇÃO DO 3C (fork). Tudo SIMULADO: o 3C, a OpenAI
 * e o banco são dublês; nada sai para a rede.
 */

const ORG = "org-macro-teste";
const CRIADO = new Date("2026-12-08T15:00:00.000Z");
const MIN = 60_000;
const TRANSCRICAO_FICTICIA = "SDR: Oi, tudo bem? Lead: Tudo. Quero visitar o decorado no sábado às dez.";
const RESUMO_FICTICIO = "Interesse: quer conhecer o decorado.\nObjeções: nenhuma mencionada.\nPróximo passo: visita no sábado às 10h.";

const PEDIDO: PedidoDeTranscricao = {
  webhook_source_id: "fonte-3c",
  lead_id: "lead-1",
  contact_id: "contato-1",
  chamada_id: "chamada-777",
  gravacao: "https://macro.3c.plus/api/v1/calls/chamada-777/recording",
  gravada: true,
  tabulacao: "Visita agendada",
  categoria: "visita_agendada",
};

function linha(payload: Partial<PedidoDeTranscricao> = {}): EventRow {
  return {
    id: "ev-1",
    organization_id: ORG,
    event_type: EVENTO_TRANSCRICAO_DO_TRES_C,
    entity_kind: "lead",
    entity_id: "lead-1",
    payload: { ...PEDIDO, ...payload } as unknown as Record<string, unknown>,
    metadata: {},
    consumed_by: [],
    attempts: 0,
    created_at: CRIADO.toISOString(),
  };
}

interface Mundo {
  fonte: Record<string, unknown> | null;
  anotacoes: Array<{ id: string }>;
  erroDoInsert: { code?: string; message: string } | null;
}
let m: Mundo;
let banco: BancoFalso;

function responder(c: Cadeia): Resposta {
  if (c.tabela === "webhook_sources") return { data: m.fonte };
  if (c.tabela === "crm_lead_activities") {
    if (operacao(c) === "insert") return { data: null, error: m.erroDoInsert };
    return { data: m.anotacoes };
  }
  return { data: null };
}

function audio(status = 200): Response {
  if (status !== 200) return new Response("nao", { status });
  return new Response(new Uint8Array([1, 2, 3, 4]), { status: 200, headers: { "content-type": "audio/mpeg" } });
}

let fetchFalso: ReturnType<typeof vi.fn>;
let deps: DepsDaTranscricao;
let agora: Date;
const transcrever = vi.fn(async () => ({ texto: TRANSCRICAO_FICTICIA, custoCents: 1 }));
const resumir = vi.fn(async () => ({ texto: RESUMO_FICTICIO }));
const auditar = vi.fn(async () => undefined);

beforeEach(() => {
  vi.clearAllMocks();
  m = {
    fonte: { id: "fonte-3c", transcribe_calls: true, tres_c_api_token_encrypted: null, tres_c_api_base_url: null },
    anotacoes: [],
    erroDoInsert: null,
  };
  banco = bancoFalso(responder);
  agora = CRIADO;
  fetchFalso = vi.fn(async () => audio());
  transcrever.mockImplementation(async () => ({ texto: TRANSCRICAO_FICTICIA, custoCents: 1 }));
  resumir.mockImplementation(async () => ({ texto: RESUMO_FICTICIO }));
  deps = {
    admin: banco.cliente as never,
    agora: () => agora,
    fetch: fetchFalso as unknown as typeof fetch,
    decifrar: async () => "token-3c-ficticio",
    chaveOpenAI: async () => "sk-ficticia",
    transcrever,
    resumir,
    audit: auditar,
  };
});

const insercoes = (tabela: string) => banco.cadeias.filter((c) => c.tabela === tabela && operacao(c) === "insert");
const desfechos = () => auditar.mock.calls.map((c) => ((c as unknown[])[0] as { metadata: { desfecho: string } }).metadata.desfecho);

describe("agenda de tentativas", () => {
  it("2 min, +10, +30 e depois de hora em hora até 24 h", () => {
    const a = agendaDeTentativas().map((ms) => ms / MIN);
    expect(a.slice(0, 5)).toEqual([2, 12, 42, 102, 162]);
    expect(a[a.length - 1]).toBeLessThanOrEqual(24 * 60);
    expect(proximaTentativa(CRIADO, CRIADO)!.getTime() - CRIADO.getTime()).toBe(2 * MIN);
    expect(proximaTentativa(CRIADO, new Date(CRIADO.getTime() + 3 * MIN))!.getTime() - CRIADO.getTime()).toBe(12 * MIN);
    expect(proximaTentativa(CRIADO, new Date(CRIADO.getTime() + 24 * 60 * MIN))).toBeNull();
  });

  it("o id da anotação é estável por (organização, chamada) e tem forma de UUID", () => {
    const id = idDaAnotacao(ORG, "chamada-777");
    expect(id).toBe(idDaAnotacao(ORG, "chamada-777"));
    expect(id).not.toBe(idDaAnotacao("outra-org", "chamada-777"));
    expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  });

  it("o resumo cabe no card: até 6 linhas, sem markdown", () => {
    const r = normalizarResumo("**Interesse:** a\n- b\n\nc\nd\ne\nf\ng\nh");
    expect(r.split("\n")).toHaveLength(6);
    expect(r.startsWith("Interesse:")).toBe(true);
  });
});

describe("a gravação só é buscada no 3C", () => {
  it("URL de host que não é do 3C não é seguida (evento sem assinatura: SSRF)", () => {
    expect(hostDoTresC("https://macro.3c.plus/api/v1/calls/1/recording", null)).toBe(true);
    expect(hostDoTresC("https://interno.local/recording", null)).toBe(false);
    expect(hostDoTresC("http://macro.3c.plus/x", null)).toBe(false);
    expect(viasDaGravacao({ ...PEDIDO, gravacao: "https://atacante.example/grava" }, { id: "f", transcribe_calls: true, token: "t", base: null })).toEqual([]);
  });

  it("sem URL no evento, a reserva é a rota da API pelo id da chamada (com token e base)", () => {
    const vias = viasDaGravacao({ ...PEDIDO, gravacao: null }, { id: "f", transcribe_calls: true, token: "t", base: "https://macro.3c.plus/" });
    expect(vias).toEqual(["https://macro.3c.plus/api/v1/calls/chamada-777/recording"]);
  });
});

describe("processarPedidoDeTranscricao", () => {
  it("nota criada: transcreve, resume e grava UMA anotação no negócio, com o marcador da chamada", async () => {
    const r = await processarPedidoDeTranscricao(linha(), deps);
    expect(r).toMatchObject({ consumer_key: CHAVE_DO_CONSUMIDOR, status: "ok", detail: "resumida" });
    expect(transcrever).toHaveBeenCalledTimes(1);
    expect(resumir).toHaveBeenCalledWith(expect.objectContaining({ transcricao: TRANSCRICAO_FICTICIA, tabulacao: "Visita agendada" }));

    const ins = insercoes("crm_lead_activities");
    expect(ins).toHaveLength(1);
    const nota = ins[0]!.passos[0]!.args[0] as Record<string, unknown>;
    expect(nota).toMatchObject({
      organization_id: ORG,
      lead_id: "lead-1",
      contact_id: "contato-1",
      type: "note",
      source_module: MODULO_DA_ANOTACAO,
      source_id: idDaAnotacao(ORG, "chamada-777"),
      actor_kind: "system",
    });
    expect(String(nota.reason)).toContain("[3C chamada-777]");
    expect((nota.payload as Record<string, unknown>).resumo_da_ligacao).toBe(RESUMO_FICTICIO);
    // LGPD: a transcrição completa não vai ao card nem à auditoria.
    expect(JSON.stringify(nota)).not.toContain("Quero visitar o decorado");
    expect(JSON.stringify(auditar.mock.calls)).not.toContain("Quero visitar o decorado");
    expect(JSON.stringify(auditar.mock.calls)).not.toContain("3c.plus");
    expect(desfechos()).toEqual(["resumida"]);
    // Nunca toca etapa nem tarefa.
    expect(banco.cadeias.some((c) => c.tabela === "crm_leads" || c.tabela === "crm_tasks")).toBe(false);
  });

  it("reenvio não duplica: a anotação da chamada já existe → nada de IA, nada gravado", async () => {
    m.anotacoes = [{ id: "nota-antiga" }];
    const r = await processarPedidoDeTranscricao(linha(), deps);
    expect(r).toMatchObject({ status: "ok", detail: "ja_resumida" });
    expect(fetchFalso).not.toHaveBeenCalled();
    expect(transcrever).not.toHaveBeenCalled();
    expect(insercoes("crm_lead_activities")).toHaveLength(0);
  });

  it("corrida entre dois workers: o índice único recusa a segunda (23505) e ela vira 'já resumida'", async () => {
    m.erroDoInsert = { code: "23505", message: "duplicate key value violates unique constraint" };
    const r = await processarPedidoDeTranscricao(linha(), deps);
    expect(r).toMatchObject({ status: "ok", detail: "ja_resumida" });
    expect(desfechos()).toEqual([]);
  });

  it("gravação atrasada: 404 reagenda para +2 min; na tentativa seguinte resume", async () => {
    fetchFalso.mockImplementation(async () => audio(404));
    const r1 = await processarPedidoDeTranscricao(linha(), deps);
    expect(r1).toMatchObject({ status: "retry", retry_at: new Date(CRIADO.getTime() + 2 * MIN).toISOString() });
    expect(transcrever).not.toHaveBeenCalled();
    expect(auditar).not.toHaveBeenCalled();

    agora = new Date(CRIADO.getTime() + 2 * MIN);
    fetchFalso.mockImplementation(async () => audio());
    const r2 = await processarPedidoDeTranscricao(linha(), deps);
    expect(r2).toMatchObject({ status: "ok", detail: "resumida" });
    expect(insercoes("crm_lead_activities")).toHaveLength(1);
  });

  it("gravação inexistente: depois de 24 h desiste limpo e audita o desfecho", async () => {
    fetchFalso.mockImplementation(async () => audio(404));
    agora = new Date(CRIADO.getTime() + 24 * 60 * MIN + MIN);
    const r = await processarPedidoDeTranscricao(linha(), deps);
    expect(r).toMatchObject({ status: "ok", detail: "gravacao_indisponivel_24h" });
    expect(desfechos()).toEqual(["gravacao_indisponivel_24h"]);
    const meta = ((auditar.mock.calls[0] as unknown[])[0] as { action: string; metadata: Record<string, unknown> });
    expect(meta.action).toBe("webhook.tres_c_transcricao");
    expect(meta.metadata).toMatchObject({ chamada_id: "chamada-777", http: 404 });
    expect(insercoes("crm_lead_activities")).toHaveLength(0);
  });

  it("sem autorização no 3C: tenta o token no cabeçalho e como api_token, e reagenda", async () => {
    m.fonte = { ...m.fonte!, tres_c_api_token_encrypted: "\\xcifrado", tres_c_api_base_url: "https://macro.3c.plus" };
    fetchFalso.mockImplementation(async () => audio(401));
    const r = await processarPedidoDeTranscricao(linha({ gravacao: null }), deps);
    expect(r.status).toBe("retry");
    const chamadas = fetchFalso.mock.calls as Array<[string, RequestInit]>;
    expect(chamadas).toHaveLength(2);
    expect((chamadas[0]![1].headers as Record<string, string>).Authorization).toBe("Bearer token-3c-ficticio");
    expect(chamadas[1]![0]).toContain("api_token=");
    expect(new URL(chamadas[1]![0]).hostname).toBe("macro.3c.plus");
  });

  it("ligação não gravada no 3C (recorded=false): desiste sem baixar", async () => {
    const r = await processarPedidoDeTranscricao(linha({ gravada: false }), deps);
    expect(r).toMatchObject({ status: "ok", detail: "nao_gravada" });
    expect(fetchFalso).not.toHaveBeenCalled();
  });

  it("sem URL no evento e sem token+base na fonte: desiste (nada mudaria esperando)", async () => {
    const r = await processarPedidoDeTranscricao(linha({ gravacao: null }), deps);
    expect(r).toMatchObject({ status: "ok", detail: "sem_via_para_a_gravacao" });
  });

  it("chave desligada na fonte: nada é feito", async () => {
    m.fonte = { ...m.fonte!, transcribe_calls: false };
    const r = await processarPedidoDeTranscricao(linha(), deps);
    expect(r).toMatchObject({ status: "skipped", detail: "transcricao_desligada_na_fonte" });
    expect(fetchFalso).not.toHaveBeenCalled();
    expect(transcrever).not.toHaveBeenCalled();
  });

  it("sem credencial OpenAI da organização: desiste e audita, sem usar chave da instalação", async () => {
    deps.chaveOpenAI = async () => null;
    const r = await processarPedidoDeTranscricao(linha(), deps);
    expect(r).toMatchObject({ status: "ok", detail: "sem_credencial_openai" });
    expect(transcrever).not.toHaveBeenCalled();
  });

  it("falha da IA: reagenda (não conta tentativa), nunca toca etapa nem tarefa; em 24 h desiste", async () => {
    transcrever.mockImplementation(async () => {
      throw new Error("transcription_503");
    });
    const r = await processarPedidoDeTranscricao(linha(), deps);
    expect(r.status).toBe("retry");
    expect(banco.cadeias.some((c) => c.tabela === "crm_leads" || c.tabela === "crm_tasks")).toBe(false);

    agora = new Date(CRIADO.getTime() + 25 * 60 * MIN);
    const r2 = await processarPedidoDeTranscricao(linha(), deps);
    expect(r2).toMatchObject({ status: "ok", detail: "falha_da_ia_24h" });
  });

  it("chave da OpenAI recusada (401): desiste na hora", async () => {
    resumir.mockImplementation(async () => {
      throw Object.assign(new Error("Unauthorized"), { statusCode: 401 });
    });
    const r = await processarPedidoDeTranscricao(linha(), deps);
    expect(r).toMatchObject({ status: "ok", detail: "credencial_openai_recusada" });
  });
});

describe("nota interna na conversa (R2)", () => {
  const anotar = vi.fn(async () => "nota_criada" as const);

  it("depois de gravar o resumo no card, pede a nota com o resumo, o agente e a chamada", async () => {
    deps.anotarNaConversa = anotar;
    const r = await processarPedidoDeTranscricao(linha({ agente: "Arielle" }), deps);
    expect(r).toMatchObject({ status: "ok", detail: "resumida" });
    expect(anotar).toHaveBeenCalledTimes(1);
    expect(anotar).toHaveBeenCalledWith(
      expect.objectContaining({
        organizationId: ORG,
        leadId: "lead-1",
        contactId: "contato-1",
        chamadaId: "chamada-777",
        agente: "Arielle",
        resumo: RESUMO_FICTICIO,
      }),
    );
    const meta = (auditar.mock.calls[0] as unknown[])[0] as { metadata: Record<string, unknown> };
    expect(meta.metadata.nota_da_conversa).toBe("nota_criada");
  });

  it("resumo já existente: sem IA, só garante a nota com o resumo gravado (backfill por reenvio)", async () => {
    deps.anotarNaConversa = anotar;
    m.anotacoes = [{ id: "nota-antiga", payload: { resumo_da_ligacao: RESUMO_FICTICIO } } as never];
    const r = await processarPedidoDeTranscricao(linha(), deps);
    expect(r).toMatchObject({ status: "ok", detail: "ja_resumida:nota_criada" });
    expect(transcrever).not.toHaveBeenCalled();
    expect(fetchFalso).not.toHaveBeenCalled();
    expect(anotar).toHaveBeenCalledWith(expect.objectContaining({ resumo: RESUMO_FICTICIO }));
    expect(insercoes("crm_lead_activities")).toHaveLength(0);
  });

  it("falha na nota não derruba o resumo do card", async () => {
    deps.anotarNaConversa = vi.fn(async () => {
      throw new Error("banco fora");
    });
    const r = await processarPedidoDeTranscricao(linha(), deps);
    expect(r).toMatchObject({ status: "ok", detail: "resumida" });
    expect(insercoes("crm_lead_activities")).toHaveLength(1);
  });

  it("sem a dependência (outros usos), nada de nota", async () => {
    const r = await processarPedidoDeTranscricao(linha(), deps);
    expect(r).toMatchObject({ status: "ok", detail: "resumida" });
    expect(anotar).not.toHaveBeenCalled();
  });
});
