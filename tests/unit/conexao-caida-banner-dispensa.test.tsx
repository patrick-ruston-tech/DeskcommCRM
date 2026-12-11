import { fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ConexaoCaidaBanner } from "@/components/app/ConexaoCaidaBanner";
import { AuthProvider } from "@/hooks/auth/AuthProvider";
import { IdiomaProvider } from "@/lib/i18n/IdiomaProvider";
import type { AuthUser } from "@/lib/auth/types";
import type { ConexaoCaida } from "@/lib/channels/health";
import { assinaturaDasQuedas, chaveDaDispensa, faixaDispensada } from "@/lib/channels/dispensa-da-faixa";

vi.mock("@/lib/supabase/browser", () => ({
  resetRealtimeAuthentication: vi.fn(),
  createClient: () => ({ auth: { refreshSession: vi.fn() } }),
}));

const user: AuthUser = {
  id: "u1", email: "u1@example.test", full_name: null, avatar_url: null,
  organizations: [{ organization_id: "org", organization_name: "Organização", role: "agent" }],
  idioma: "pt-BR", is_platform_admin: false,
};

function view(caidas: ConexaoCaida[]) {
  return (
    <AuthProvider user={user} activeOrg={{ orgId: "org", name: "Organização", role: "agent" }}>
      <IdiomaProvider locale="pt-BR"><ConexaoCaidaBanner caidas={caidas} /></IdiomaProvider>
    </AuthProvider>
  );
}

const falhou: ConexaoCaida = { id: "s1", apelido: "Vendas", status: "FAILED" };

describe("dispensa da faixa de conexão caída", () => {
  beforeEach(() => window.localStorage.clear());

  it("a assinatura muda com o status e com outra queda", () => {
    const a = assinaturaDasQuedas([falhou]);
    expect(faixaDispensada([falhou], a)).toBe(true);
    expect(faixaDispensada([{ ...falhou, status: "STOPPED" }], a)).toBe(false);
    expect(faixaDispensada([falhou, { id: "s2", apelido: "Outra", status: "FAILED" }], a)).toBe(false);
    expect(faixaDispensada([], a)).toBe(false);
    expect(faixaDispensada([falhou], null)).toBe(false);
  });

  it("o X fecha a faixa, deixa um ponto e grava a dispensa por usuário e organização", () => {
    render(view([falhou]));
    fireEvent.click(screen.getByRole("button", { name: "Dispensar o aviso" }));
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByTestId("ponto-da-conexao-caida")).toBeInTheDocument();
    expect(window.localStorage.getItem(chaveDaDispensa("u1", "org"))).toBe("s1:FAILED");
  });

  it("o ponto reabre a faixa", () => {
    window.localStorage.setItem(chaveDaDispensa("u1", "org"), "s1:FAILED");
    render(view([falhou]));
    fireEvent.click(screen.getByTestId("ponto-da-conexao-caida"));
    expect(screen.getByRole("alert")).toHaveTextContent("Vendas");
    expect(window.localStorage.getItem(chaveDaDispensa("u1", "org"))).toBeNull();
  });

  it("volta aberta quando o status muda ou outra conexão cai", () => {
    window.localStorage.setItem(chaveDaDispensa("u1", "org"), "s1:FAILED");
    const montado = render(view([falhou]));
    expect(screen.queryByRole("alert")).toBeNull();
    montado.rerender(view([{ ...falhou, status: "SCAN_QR_CODE" }]));
    expect(screen.getByRole("alert")).toBeInTheDocument();
    montado.rerender(view([falhou, { id: "s2", apelido: "Suporte", status: "FAILED" }]));
    expect(screen.getByRole("alert")).toBeInTheDocument();
  });
});
