import { describe, expect, it } from "vitest";

import { noPilotoDoResumo3C, PILOTO_PARA_TODOS, PILOTO_RESUMO_3C } from "@/lib/leads/piloto-resumo-3c";

describe("piloto do resumo do 3C", () => {
  it("lista vazia = ninguém no piloto (comportamento anterior)", () => {
    expect(noPilotoDoResumo3C(["qualquer", null, undefined], [], false)).toBe(false);
  });

  it("libera quando o negócio OU o contato está na lista", () => {
    expect(noPilotoDoResumo3C([null, "c-1"], ["c-1"], false)).toBe(true);
    expect(noPilotoDoResumo3C(["l-1", "c-9"], ["l-1"], false)).toBe(true);
    expect(noPilotoDoResumo3C(["l-2", "c-2"], ["l-1"], false)).toBe(false);
  });

  it("o piloto em produção é só o negócio e o contato aprovados, e não vale para todos", () => {
    expect(PILOTO_PARA_TODOS).toBe(false);
    expect(PILOTO_RESUMO_3C).toEqual([
      "e895e4d7-d808-4464-98aa-1b38fba59498",
      "d2122203-9a19-4aa3-9dbd-8b62011c836a",
    ]);
  });
});
