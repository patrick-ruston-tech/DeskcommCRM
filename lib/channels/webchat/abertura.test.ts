import { beforeEach, describe, expect, it, vi } from "vitest";

const garantir = vi.fn();
const transferir = vi.fn();
const enviar = vi.fn();
const consulta = vi.fn();
const ordem: string[] = [];

vi.mock("./ingest", () => ({ garantirConversaDoVisitante: (...a: unknown[]) => garantir(...a) }));
vi.mock("@/app/api/v1/messages/_handler", () => ({ sendMessageHandler: (...a: unknown[]) => enviar(...a) }));
vi.mock("@/lib/agent-engine/db/request-pool", () => ({ getRequestPool: () => ({ query: (...a: unknown[]) => consulta(...a) }) }));
vi.mock("@/lib/logger", () => ({ logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn() } }));
vi.mock("@/lib/agent-engine/agent/transferir-agente", () => {
  class TransferenciaDeAgenteRecusada extends Error {
    constructor(
      readonly codigo: string,
      mensagem: string,
    ) {
      super(mensagem);
    }
  }
  return { TransferenciaDeAgenteRecusada, transferirAgenteDaConversa: (...a: unknown[]) => transferir(...a) };
});

import { TransferenciaDeAgenteRecusada } from "@/lib/agent-engine/agent/transferir-agente";

import { abrirConversaPeloBotao, configuracaoPublica, escolherAbertura } from "./abertura";
import { configuracaoDoChatSchema } from "./config";

const AGENTE = "99221ab7-fe4a-4294-bacc-e6b9b5a87f93";
const CONFIG = {
  aberturas: [{ botao: "Tabatinga", agent_id: AGENTE, texto: "Oi, tudo bem? Aqui é a Ari, da Macro." }],
};

function adminCom(mensagens: unknown[]) {
  const chain: Record<string, unknown> = {};
  Object.assign(chain, {
    select: () => chain,
    eq: () => chain,
    limit: () => Promise.resolve({ data: mensagens, error: null }),
  });
  return { from: vi.fn(() => chain) } as never;
}

const BASE = { organizationId: "org-1", channelSessionId: "canal-1", visitanteId: "vis-1", indice: 0, config: CONFIG };

beforeEach(() => {
  garantir.mockReset().mockResolvedValue({ contactId: "contato-1", conversationId: "conversa-1" });
  transferir.mockReset().mockResolvedValue({});
  ordem.length = 0;
  enviar.mockReset().mockImplementation(async () => {
    ordem.push("envio");
    return { id: "m-1", sent_at: "2026-12-10T22:30:00.000Z" };
  });
  consulta.mockReset().mockImplementation(async () => {
    ordem.push("inicio_do_atendimento");
    return { rows: [] };
  });
});

describe("configuração das aberturas", () => {
  it("o schema aceita até 5 aberturas e recusa agente que não é uuid", () => {
    expect(configuracaoDoChatSchema.safeParse(CONFIG).success).toBe(true);
    expect(
      configuracaoDoChatSchema.safeParse({ aberturas: [{ ...CONFIG.aberturas[0], agent_id: "x" }] }).success,
    ).toBe(false);
  });

  it("a configuração pública leva só os rótulos (sem texto e sem agente)", () => {
    expect(configuracaoPublica(CONFIG as never)).toEqual({ aberturas: ["Tabatinga"] });
    expect(configuracaoPublica({ titulo: "x" })).toEqual({ titulo: "x" });
  });

  it("índice fora da lista não escolhe nada", () => {
    expect(escolherAbertura(CONFIG as never, 0)?.botao).toBe("Tabatinga");
    expect(escolherAbertura(CONFIG as never, 1)).toBeNull();
    expect(escolherAbertura(CONFIG as never, -1)).toBeNull();
    expect(escolherAbertura({}, 0)).toBeNull();
  });
});

describe("abrirConversaPeloBotao", () => {
  it("prende a conversa no agente e envia o texto fixo como saída", async () => {
    const r = await abrirConversaPeloBotao(adminCom([]), BASE as never);
    // A rota devolve a abertura no formato do evento do fluxo, para a janela mostrar na hora.
    expect(r).toEqual({
      status: "aberta",
      conversationId: "conversa-1",
      mensagem: { id: "m-1", texto: CONFIG.aberturas[0]!.texto, em: "2026-12-10T22:30:00.000Z" },
    });
    expect(transferir).toHaveBeenCalledWith(expect.anything(), {
      organizationId: "org-1",
      conversationId: "conversa-1",
      agenteDestinoId: AGENTE,
      motivo: "regra_de_automacao",
    });
    const [, ctx, entrada] = enviar.mock.calls[0]!;
    expect(ctx.actor).toEqual({
      type: "webhook_source",
      id: "webchat-abertura:canal-1",
      agent_id: AGENTE,
      textoEscritoPelaIA: true,
    });
    expect(entrada).toEqual({ conversation_id: "conversa-1", type: "text", body: CONFIG.aberturas[0]!.texto });
  });

  it("a abertura entra no histórico do agente: o atendimento começa ANTES do envio, na criação da conversa", async () => {
    await abrirConversaPeloBotao(adminCom([]), BASE as never);
    expect(ordem).toEqual(["inicio_do_atendimento", "envio"]);
    const [sql, params] = consulta.mock.calls[0]!;
    expect(String(sql)).toMatch(/service_started_at\s*=\s*coalesce\(service_started_at,\s*created_at\)/);
    expect(String(sql)).toMatch(/organization_id\s*=\s*\$2/);
    expect(params).toEqual(["conversa-1", "org-1"]);
  });

  it("conversa que já tem mensagem não abre de novo", async () => {
    const r = await abrirConversaPeloBotao(adminCom([{ id: "m-0" }]), BASE as never);
    expect(r.status).toBe("ja_aberta");
    expect(transferir).not.toHaveBeenCalled();
    expect(enviar).not.toHaveBeenCalled();
    expect(consulta).not.toHaveBeenCalled();
  });

  it("botão inexistente é recusado sem criar nada", async () => {
    const r = await abrirConversaPeloBotao(adminCom([]), { ...BASE, indice: 3 } as never);
    expect(r).toEqual({ status: "recusada", motivo: "sem_abertura" });
    expect(garantir).not.toHaveBeenCalled();
  });

  it("agente fora do roteador: recusa e não envia", async () => {
    transferir.mockRejectedValue(new TransferenciaDeAgenteRecusada("agente_fora_do_roteador" as never, "fora"));
    const r = await abrirConversaPeloBotao(adminCom([]), BASE as never);
    expect(r).toEqual({ status: "recusada", motivo: "agente_indisponivel" });
    expect(enviar).not.toHaveBeenCalled();
  });

  it("a conversa já estar no agente não impede a abertura", async () => {
    transferir.mockRejectedValue(new TransferenciaDeAgenteRecusada("ja_esta_no_agente" as never, "já"));
    const r = await abrirConversaPeloBotao(adminCom([]), BASE as never);
    expect(r.status).toBe("aberta");
    expect(enviar).toHaveBeenCalledTimes(1);
  });
});
