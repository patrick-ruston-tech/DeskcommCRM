/**
 * A REGRA "IA com o dono quando o dono sai" (migration 8011), nas partes puras:
 *
 *   - a configuração por organização (desligada por padrão, faixa de minutos);
 *   - a presença: plantão/jornada que já existe + atividade REAL com histerese;
 *   - o modo ATIVO para turno novo (`iaComDonoAtiva`): pausado, dono trocado e
 *     dono desconhecido calam a IA; ligado à mão segue como sempre;
 *   - o gate lê o modo pela mesma função.
 */
import { describe, expect, it, vi } from "vitest";

import {
  donoAusente,
  lerConfigIaComDonoAusente,
  regraValeParaUsuario,
} from "@/lib/atendimento/ia-com-dono-ausente";
import { estaAtivoNaTela } from "@/lib/atendimento/presenca";
import {
  iaComDonoAtiva,
  lerModoAutomatico,
  lerModoIaComDono,
  metadataComModoIaComDono,
} from "@/lib/ai/elegibilidade/ia-com-dono";
import { decidirElegibilidade, montarEstadoDeElegibilidade } from "@/lib/ai/elegibilidade/gate";

const DONA = "11111111-1111-4111-8111-111111111111";
const OUTRA = "22222222-2222-4222-8222-222222222222";
const AGORA = new Date("2026-12-18T22:00:00Z");
const minAtras = (m: number) => new Date(AGORA.getTime() - m * 60_000);

describe("configuração por organização", () => {
  it("desligada por padrão: sem chave, ativo≠true ou lixo", () => {
    expect(lerConfigIaComDonoAusente(null)).toBeNull();
    expect(lerConfigIaComDonoAusente({})).toBeNull();
    expect(lerConfigIaComDonoAusente({ atendimento: { ia_com_dono_ausente: { ativo: false } } })).toBeNull();
    expect(lerConfigIaComDonoAusente({ atendimento: { ia_com_dono_ausente: { ativo: "true" } } })).toBeNull();
  });

  it("ligada: minutos padrão 10, faixa 3–240, lista de usuários opcional", () => {
    expect(lerConfigIaComDonoAusente({ atendimento: { ia_com_dono_ausente: { ativo: true } } })).toEqual({
      minutos: 10,
      usuarios: null,
    });
    expect(lerConfigIaComDonoAusente({ atendimento: { ia_com_dono_ausente: { ativo: true, minutos: 1 } } })?.minutos).toBe(3);
    expect(lerConfigIaComDonoAusente({ atendimento: { ia_com_dono_ausente: { ativo: true, minutos: 999 } } })?.minutos).toBe(240);
    const c = lerConfigIaComDonoAusente({ atendimento: { ia_com_dono_ausente: { ativo: true, usuarios: [DONA, 3] } } })!;
    expect(c.usuarios).toEqual([DONA]);
    expect(regraValeParaUsuario(c, DONA)).toBe(true);
    expect(regraValeParaUsuario(c, OUTRA)).toBe(false);
    expect(regraValeParaUsuario({ minutos: 10, usuarios: null }, OUTRA)).toBe(true);
  });
});

describe("presença: plantão que já existe + atividade real com histerese", () => {
  const base = {
    isAvailable: true,
    schedule: {},
    onlineAnyTime: true,
    ultimaAtividadeEm: null as Date | string | null,
    ultimaMensagemManualEm: null as Date | string | null,
  };

  it("atividade há menos de N min = presente; há mais de N = ausente (histerese)", () => {
    expect(donoAusente({ ...base, ultimaAtividadeEm: minAtras(9) }, AGORA, 10)).toBe(false);
    expect(donoAusente({ ...base, ultimaAtividadeEm: minAtras(11) }, AGORA, 10)).toBe(true);
  });

  it("nunca houve atividade = ausente", () => {
    expect(donoAusente(base, AGORA, 10)).toBe(true);
  });

  it("mensagem manual recente conta como atividade (aba antiga sem o emissor novo)", () => {
    expect(
      donoAusente({ ...base, ultimaAtividadeEm: minAtras(60), ultimaMensagemManualEm: minAtras(2) }, AGORA, 10),
    ).toBe(false);
  });

  it("plantão desligado = ausente mesmo com a tela ativa", () => {
    expect(donoAusente({ ...base, isAvailable: false, ultimaAtividadeEm: minAtras(1) }, AGORA, 10)).toBe(true);
  });

  it("fora da jornada publicada = ausente; dentro dela vale a atividade", () => {
    // 22:00Z de sexta = 19:00 em São Paulo.
    const jornada = { timezone: "America/Sao_Paulo", windows: [{ dow: 5, start: "08:00", end: "18:00" }] };
    const f = { ...base, onlineAnyTime: false, schedule: jornada, ultimaAtividadeEm: minAtras(1) };
    expect(donoAusente(f, AGORA, 10)).toBe(true);
    const dentro = { ...f, schedule: { ...jornada, windows: [{ dow: 5, start: "08:00", end: "20:00" }] } };
    expect(donoAusente(dentro, AGORA, 10)).toBe(false);
  });

  it("atividade com relógio adiantado (no futuro) conta como recente", () => {
    expect(donoAusente({ ...base, ultimaAtividadeEm: new Date(AGORA.getTime() + 60_000) }, AGORA, 10)).toBe(false);
  });
});

describe("atividade na tela (o emissor)", () => {
  it("só conta com a aba visível e interação nos últimos 5 min", () => {
    expect(estaAtivoNaTela({ visivel: true, ultimaInteracaoEm: minAtras(4), now: AGORA })).toBe(true);
    expect(estaAtivoNaTela({ visivel: true, ultimaInteracaoEm: minAtras(6), now: AGORA })).toBe(false);
    expect(estaAtivoNaTela({ visivel: false, ultimaInteracaoEm: minAtras(0), now: AGORA })).toBe(false);
    expect(estaAtivoNaTela({ visivel: true, ultimaInteracaoEm: null, now: AGORA })).toBe(false);
  });
});

describe("o modo ATIVO para turno novo", () => {
  const auto = (extra: Record<string, unknown> = {}) => ({
    ai_com_dono: true,
    ia_com_dono_auto: { dono_user_id: DONA, ativado_em: "2026-12-18T21:00:00Z", ...extra },
  });

  it("ligado à mão (sem marca): ativo como sempre", () => {
    expect(iaComDonoAtiva({ ai_com_dono: true }, DONA)).toBe(true);
    expect(iaComDonoAtiva({ ai_com_dono: true })).toBe(true);
  });

  it("ligado pela regra: ativo só para o dono da marca e sem pausa", () => {
    expect(iaComDonoAtiva(auto(), DONA)).toBe(true);
    expect(iaComDonoAtiva(auto({ pausado_em: "2026-12-18T21:59:00Z" }), DONA)).toBe(false);
    expect(iaComDonoAtiva(auto(), OUTRA)).toBe(false);
    // quem não sabe o dono: falha fechada.
    expect(iaComDonoAtiva(auto())).toBe(false);
  });

  it("a pausa NÃO muda o que o guarda de envio lê (turno em andamento termina)", () => {
    expect(lerModoIaComDono(auto({ pausado_em: "2026-12-18T21:59:00Z" }))).toBe(true);
  });

  it("a marca é lida sem confiar na forma", () => {
    expect(lerModoAutomatico({ ia_com_dono_auto: "x" })).toBeNull();
    expect(lerModoAutomatico(auto())).toEqual({ donoUserId: DONA, pausado: false });
  });

  it("o interruptor da tela tira a marca; desligar à mão grava a recusa", () => {
    expect(metadataComModoIaComDono(auto(), true)).toEqual({ ai_com_dono: true });
    const off = metadataComModoIaComDono({ ...auto(), outra: 1 }, false, { agora: AGORA });
    expect(off).toEqual({ outra: 1, ia_com_dono_recusado_em: { em: AGORA.toISOString(), dono_user_id: null } });
    const offDono = metadataComModoIaComDono(auto(), false, { agora: AGORA, donoUserId: DONA });
    expect(offDono).toEqual({ ia_com_dono_recusado_em: { em: AGORA.toISOString(), dono_user_id: DONA } });
    expect(metadataComModoIaComDono({ ia_com_dono_recusado_em: "x" }, true)).toEqual({ ai_com_dono: true });
  });
});

describe("o gate lê o modo pela mesma função", () => {
  const raw = (metadata: unknown, assignedToUserId?: string | null) =>
    montarEstadoDeElegibilidade({
      aiGate: "open",
      orgStatus: "active",
      forceHuman: false,
      aiOptOut: false,
      assigneeKind: "user",
      metadataDaConversa: metadata,
      assignedToUserId,
      botSilencedUntil: null,
      aiAuthorizedAt: null,
      agora: AGORA,
      ttlMs: 1,
    });

  it("regra ativa e dono ausente: a IA responde sem soltar o dono", () => {
    const d = decidirElegibilidade(raw({ ai_com_dono: true, ia_com_dono_auto: { dono_user_id: DONA } }, DONA));
    expect(d.permite).toBe(true);
  });

  it("dono voltou (pausa): veto de turno novo", () => {
    const d = decidirElegibilidade(
      raw({ ai_com_dono: true, ia_com_dono_auto: { dono_user_id: DONA, pausado_em: "x" } }, DONA),
    );
    expect(d).toMatchObject({ permite: false, motivo: "conversa_de_humano" });
  });

  it("opt-out/force_human seguem vetando com o modo ligado pela regra", () => {
    const e = raw({ ai_com_dono: true, ia_com_dono_auto: { dono_user_id: DONA } }, DONA);
    expect(decidirElegibilidade({ ...e, aiOptOut: true }).permite).toBe(false);
    expect(decidirElegibilidade({ ...e, forceHuman: true }).permite).toBe(false);
  });
});

describe("o apêndice do baseline espelha a migration 8011", () => {
  it("o conteúdo da migration aparece no baseline, sem uma única diferença", async () => {
    const { readFileSync } = await import("node:fs");
    const { join } = await import("node:path");
    const raiz = join(__dirname, "..", "..");
    const migration = readFileSync(
      join(raiz, "supabase/migrations/20261218223000_8011_ia_com_dono_quando_o_dono_sai.sql"),
      "utf8",
    );
    const baseline = readFileSync(join(raiz, "supabase", "baseline.sql"), "utf8");
    expect(migration.length).toBeGreaterThan(1000);
    expect(baseline.replace(/\r\n/g, "\n").includes(migration.replace(/\r\n/g, "\n").trimEnd())).toBe(true);
  });
});

describe("a volta do dono só pausa dentro do plantão", () => {
  function admin(disp: Record<string, unknown> | null) {
    const rpc = vi.fn(async () => ({ data: 3, error: null }));
    const from = (tabela: string) => {
      const q = {
        select: () => q,
        eq: () => q,
        maybeSingle: async () =>
          tabela === "organizations"
            ? { data: { settings: { atendimento: { ia_com_dono_ausente: { ativo: true } } } }, error: null }
            : { data: disp, error: null },
      };
      return q;
    };
    return { rpc, from };
  }

  it("de plantão: pausa", async () => {
    const { pausarIaComDonoDoDono } = await import("@/lib/atendimento/ia-com-dono-ausente");
    const a = admin({ is_available: true, schedule: {}, online_any_time: true });
    expect(await pausarIaComDonoDoDono(a as never, "org", DONA)).toBe(3);
    expect(a.rpc).toHaveBeenCalledWith("fn_ia_com_dono_auto_pausar", { p_org: "org", p_user: DONA });
  });

  it("fora do plantão (chave desligada): não pausa — senão brigaria com o cron", async () => {
    const { pausarIaComDonoDoDono } = await import("@/lib/atendimento/ia-com-dono-ausente");
    const a = admin({ is_available: false, schedule: {}, online_any_time: true });
    expect(await pausarIaComDonoDoDono(a as never, "org", DONA)).toBe(0);
    expect(a.rpc).not.toHaveBeenCalled();
  });
});
