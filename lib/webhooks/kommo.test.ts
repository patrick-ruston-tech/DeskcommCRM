import { describe, expect, it, vi } from "vitest";

import {
  buscarLeadNoKommo,
  conferirTokenDoKommo,
  isKommoPayload,
  lerAvisoDoKommo,
  normalizarSubdominioDoKommo,
} from "./kommo";

/** O corpo form-urlencoded do Kommo, como a rota o lê (`Object.fromEntries`). */
const corpo = (q: string) => Object.fromEntries(new URLSearchParams(q));

function json(c: unknown, status = 200): Response {
  return new Response(JSON.stringify(c), { status, headers: { "content-type": "application/json" } });
}

describe("aviso do Kommo", () => {
  it("reconhece lead adicionado e mudança de etapa; não confunde com formulário comum", () => {
    expect(isKommoPayload(corpo("leads%5Badd%5D%5B0%5D%5Bid%5D=1&account%5Bsubdomain%5D=x"))).toBe(true);
    expect(isKommoPayload(corpo("leads[status][0][id]=1&leads[status][0][status_id]=2"))).toBe(true);
    expect(isKommoPayload({ nome: "Ana", telefone: "11999999999" })).toBe(false);
    expect(isKommoPayload({ "fields[name][value]": "Ana" })).toBe(false);
  });

  it("lê os ids sem repetir e o subdomínio em minúsculas", () => {
    const aviso = lerAvisoDoKommo(
      corpo(
        "leads[add][0][id]=10&leads[add][1][id]=11&leads[status][0][id]=10&leads[status][0][status_id]=5&account[subdomain]=Hair",
      ),
    );
    expect(aviso).toEqual({ subdominio: "hair", leadIds: ["10", "11"] });
  });

  it("id que não é número é ignorado", () => {
    expect(lerAvisoDoKommo({ "leads[add][0][id]": "abc" }).leadIds).toEqual([]);
  });

  it("normaliza o subdomínio colado na tela", () => {
    expect(normalizarSubdominioDoKommo("hair")).toBe("hair");
    expect(normalizarSubdominioDoKommo("Hair.kommo.com")).toBe("hair");
    expect(normalizarSubdominioDoKommo("https://hair.kommo.com/leads/")).toBe("hair");
    expect(normalizarSubdominioDoKommo("não vale")).toBeNull();
  });
});

describe("busca no Kommo", () => {
  it("monta o envio plano com nome, telefone, e-mail, external_id e UTM", async () => {
    const fetchImpl = vi.fn(async (url: string | URL) => {
      const u = String(url);
      if (u.endsWith("/api/v4/leads/5?with=contacts"))
        return json({ id: 5, _embedded: { contacts: [{ id: 8, is_main: false }, { id: 9, is_main: true }] } });
      if (u.endsWith("/api/v4/contacts/9"))
        return json({
          id: 9,
          name: "",
          first_name: "João",
          last_name: "Silva",
          custom_fields_values: [
            { field_code: "PHONE", values: [{ value: "+55 21 97777-6666" }] },
            { field_code: "EMAIL", values: [{ value: "joao@exemplo.com" }] },
          ],
        });
      return new Response(null, { status: 204 });
    });
    const r = await buscarLeadNoKommo({ subdominio: "hair", token: "t", leadId: "5", fetchImpl: fetchImpl as typeof fetch });
    expect(r).toEqual({
      ok: true,
      envio: {
        external_id: "kommo:hair:5",
        kommo_lead_id: "5",
        nome: "João Silva",
        telefone: "+55 21 97777-6666",
        email: "joao@exemplo.com",
        utm_source: "kommo",
        utm_medium: "lead_ads",
      },
      funil: null,
    });
  });

  it("lead sem contato, lead inexistente, token recusado e Kommo fora têm motivos distintos", async () => {
    const semContato = vi.fn(async () => json({ id: 5, _embedded: { contacts: [] } }));
    expect(await buscarLeadNoKommo({ subdominio: "h", token: "t", leadId: "5", fetchImpl: semContato as typeof fetch })).toEqual({
      ok: false,
      motivo: "sem_contato",
    });
    const inexistente = vi.fn(async () => new Response(null, { status: 204 }));
    expect(
      (await buscarLeadNoKommo({ subdominio: "h", token: "t", leadId: "5", fetchImpl: inexistente as typeof fetch })),
    ).toMatchObject({ ok: false, motivo: "lead_nao_encontrado" });
    const recusado = vi.fn(async () => json({}, 401));
    expect(
      (await buscarLeadNoKommo({ subdominio: "h", token: "t", leadId: "5", fetchImpl: recusado as typeof fetch })),
    ).toMatchObject({ ok: false, motivo: "token_recusado" });
    const fora = vi.fn(async () => {
      throw new TypeError("fetch failed");
    });
    expect(
      (await buscarLeadNoKommo({ subdominio: "h", token: "t", leadId: "5", fetchImpl: fora as typeof fetch })),
    ).toMatchObject({ ok: false, motivo: "erro_do_kommo" });
  });

  it("conferência do token recusa token de outra conta", async () => {
    const outra = vi.fn(async () => json({ id: 1, subdomain: "outra" }));
    expect(await conferirTokenDoKommo({ subdominio: "hair", token: "t", fetchImpl: outra as typeof fetch })).toEqual({
      ok: false,
      motivo: "token_recusado",
    });
    const mesma = vi.fn(async () => json({ id: 1, subdomain: "hair" }));
    expect(await conferirTokenDoKommo({ subdominio: "hair", token: "t", fetchImpl: mesma as typeof fetch })).toEqual({
      ok: true,
    });
  });
});
