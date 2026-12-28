/**
 * A renovação sob demanda do espelho dos modelos (`renovarEspelhoDosModelos`):
 * o link da mídia do cabeçalho vence em cerca de 30 dias, e o worker pede a
 * MESMA sincronização do botão "Sincronizar com a Meta".
 *
 * Sabotagem prevista: tirar a trava de `INTERVALO_MS` deixa vermelho o caso do
 * lote (uma ida à plataforma por conta, não uma por inscrição).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const sessao = vi.hoisted(() => ({ atual: null as Record<string, unknown> | null }));
const syncTemplates = vi.hoisted(() => vi.fn(async () => ({ inserted: 0, updated: 1, unchanged: 0, disabled: 0 })));
const resolveMetaCreds = vi.hoisted(() =>
  vi.fn(async () => ({ token: "t", graphVersion: "v22.0", phoneNumberId: "p" }) as unknown),
);

vi.mock("@/lib/supabase/admin", () => ({
  createAdminClient: () => {
    const q = {
      select: () => q,
      eq: () => q,
      maybeSingle: async () => ({ data: sessao.atual, error: null }),
    };
    return { from: () => q };
  },
}));
vi.mock("@/lib/channels/meta/template-sync", () => ({ syncTemplates }));
vi.mock("@/lib/channels/meta/credentials", () => ({ resolveMetaCreds }));

import { esquecerTentativas, INTERVALO_MS, renovarEspelhoDosModelos } from "@/lib/channels/meta/renovar-espelho";

const ALVO = { organizationId: "org-1", channelSessionId: "sess-1" };

beforeEach(() => {
  esquecerTentativas();
  sessao.atual = { meta_waba_id: "waba-1", meta_phone_number_id: "pn-1" };
  syncTemplates.mockClear();
  resolveMetaCreds.mockClear();
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-12-18T20:00:00Z"));
});
afterEach(() => {
  vi.useRealTimers();
});

describe("renovarEspelhoDosModelos", () => {
  it("⭐ sincroniza a conta da conexão com a credencial dela", async () => {
    expect(await renovarEspelhoDosModelos(ALVO)).toBe(true);
    expect(resolveMetaCreds).toHaveBeenCalledWith(expect.anything(), { organizationId: "org-1", phoneNumberId: "pn-1" });
    expect(syncTemplates).toHaveBeenCalledWith({ organizationId: "org-1", wabaId: "waba-1", token: "t", graphVersion: "v22.0" });
  });

  it("lote no mesmo D3 vencido: UMA ida à plataforma por conta dentro do intervalo", async () => {
    await renovarEspelhoDosModelos(ALVO);
    expect(await renovarEspelhoDosModelos(ALVO)).toBe(true);
    expect(syncTemplates).toHaveBeenCalledTimes(1);

    vi.setSystemTime(new Date(Date.now() + INTERVALO_MS + 1));
    expect(await renovarEspelhoDosModelos(ALVO)).toBe(true);
    expect(syncTemplates).toHaveBeenCalledTimes(2);
  });

  it("turnos SIMULTÂNEOS no mesmo D3 vencido: uma ida à plataforma e todos recebem true (relêem o espelho)", async () => {
    const respostas = await Promise.all([1, 2, 3].map(() => renovarEspelhoDosModelos(ALVO)));
    expect(respostas).toEqual([true, true, true]);
    expect(syncTemplates).toHaveBeenCalledTimes(1);
  });

  it("dentro do intervalo depois de uma FALHA: false de novo, sem martelar a plataforma", async () => {
    syncTemplates.mockRejectedValueOnce(new Error("Graph 500"));
    const aviso = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    expect(await renovarEspelhoDosModelos(ALVO)).toBe(false);
    expect(await renovarEspelhoDosModelos(ALVO)).toBe(false);
    expect(syncTemplates).toHaveBeenCalledTimes(1);
    aviso.mockRestore();
  });

  it("conexão sem conta oficial (parceiro, ou sem WABA): false, sem ir à plataforma", async () => {
    sessao.atual = null;
    expect(await renovarEspelhoDosModelos(ALVO)).toBe(false);
    expect(syncTemplates).not.toHaveBeenCalled();
  });

  it("sem credencial: false", async () => {
    resolveMetaCreds.mockResolvedValueOnce(null);
    expect(await renovarEspelhoDosModelos(ALVO)).toBe(false);
    expect(syncTemplates).not.toHaveBeenCalled();
  });

  it("a plataforma falhou: false, sem lançar", async () => {
    syncTemplates.mockRejectedValueOnce(new Error("syncTemplates: Graph API respondeu 500"));
    const aviso = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    expect(await renovarEspelhoDosModelos(ALVO)).toBe(false);
    expect(aviso).toHaveBeenCalledTimes(1);
    aviso.mockRestore();
  });
});
