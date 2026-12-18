import { describe, expect, it } from "vitest";
import {
  caminhoGovernadoPeloEscopo,
  caminhoLiberadoAoEscopo,
  normalizarEscopo,
} from "@/lib/auth/escopo";

const ID = "423f7fee-e361-406e-acd6-6c2aa8c5c529";

describe("vínculo só agenda (8010): a régua de caminhos", () => {
  it("libera a tela da agenda e as do próprio perfil, só por GET", () => {
    expect(caminhoLiberadoAoEscopo("/app/agenda", "GET")).toBe("pagina");
    expect(caminhoLiberadoAoEscopo("/app/agenda/", "GET")).toBe("pagina");
    expect(caminhoLiberadoAoEscopo("/app/settings/profile", "GET")).toBe("pagina");
    expect(caminhoLiberadoAoEscopo("/app/agenda", "POST")).toBeNull();
  });

  it("barra as telas da empresa, inclusive as filhas da agenda", () => {
    for (const p of ["/app", "/app/inbox", "/app/kanban", "/app/contacts", "/app/agenda/lista-de-espera", "/app/agenda/avisos", "/app/settings/tenant/agenda", "/onboarding/funil"]) {
      expect(caminhoLiberadoAoEscopo(p, "GET")).toBeNull();
    }
  });

  it("libera só a leitura da própria agenda e a própria conexão", () => {
    expect(caminhoLiberadoAoEscopo("/api/v1/agenda/agendamentos", "GET")).toBe("api");
    expect(caminhoLiberadoAoEscopo(`/api/v1/agenda/agendamentos/${ID}`, "GET")).toBe("api");
    expect(caminhoLiberadoAoEscopo("/api/v1/agenda/google/connect", "GET")).toBe("api");
    expect(caminhoLiberadoAoEscopo("/api/v1/agenda/google/calendarios", "PATCH")).toBe("api");
    expect(caminhoLiberadoAoEscopo("/api/v1/agenda/google/desconectar", "DELETE")).toBe("api");
  });

  it("barra escrita na agenda e toda API de contato, funil e conversa", () => {
    const barradas: Array<[string, string]> = [
      ["/api/v1/agenda/agendamentos", "POST"],
      ["/api/v1/agenda/agendamentos", "PATCH"],
      [`/api/v1/agenda/agendamentos/${ID}/google/meet/retry`, "POST"],
      ["/api/v1/agenda/vinculos", "GET"],
      ["/api/v1/agenda/lista-de-espera", "GET"],
      ["/api/v1/contacts", "GET"],
      [`/api/v1/contacts/${ID}/avatar`, "GET"],
      [`/api/v1/leads/${ID}`, "GET"],
      ["/api/v1/conversations", "GET"],
      ["/api/v1/conversations/counts", "GET"],
      ["/api/v1/pipelines", "GET"],
      ["/api/v1/tasks", "GET"],
      ["/api/v1/team/assignable", "GET"],
    ];
    for (const [p, m] of barradas) expect(caminhoLiberadoAoEscopo(p, m), `${m} ${p}`).toBeNull();
  });

  it("governa /app, /api e /onboarding; deixa login e auth de fora", () => {
    expect(caminhoGovernadoPeloEscopo("/app")).toBe(true);
    expect(caminhoGovernadoPeloEscopo("/api/v1/contacts")).toBe(true);
    expect(caminhoGovernadoPeloEscopo("/onboarding")).toBe(true);
    expect(caminhoGovernadoPeloEscopo("/login")).toBe(false);
    expect(caminhoGovernadoPeloEscopo("/auth/callback")).toBe(false);
    expect(caminhoGovernadoPeloEscopo("/trocar-senha")).toBe(false);
  });
});

describe("normalizarEscopo", () => {
  it("nulo, lixo e tipo desconhecido não restringem", () => {
    expect(normalizarEscopo(null)).toBeNull();
    expect(normalizarEscopo("agenda")).toBeNull();
    expect(normalizarEscopo({ tipo: "outro" })).toBeNull();
  });
  it("guarda só ids de funil com forma de UUID", () => {
    expect(normalizarEscopo({ tipo: "agenda", funis: [ID, "x", 3] })).toEqual({ tipo: "agenda", funis: [ID] });
    expect(normalizarEscopo({ tipo: "agenda" })).toEqual({ tipo: "agenda", funis: [] });
  });
});
