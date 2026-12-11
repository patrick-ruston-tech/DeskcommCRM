import { fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ConexaoCaidaBanner } from "@/components/app/ConexaoCaidaBanner";
import { AuthProvider } from "@/hooks/auth/AuthProvider";
import { IdiomaProvider } from "@/lib/i18n/IdiomaProvider";
import type { AuthUser } from "@/lib/auth/types";
import type { ConexaoCaida } from "@/lib/channels/health";
import {
  VALIDADE_DA_DISPENSA_MS,
  assinaturaDasQuedas,
  chaveDaDispensa,
  faixaDispensada,
} from "@/lib/channels/dispensa-da-faixa";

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
const chave = chaveDaDispensa("u1", "org");
const gravar = (assinatura: string, em = Date.now()) =>
  window.localStorage.setItem(chave, JSON.stringify({ assinatura, em }));

describe("dispensa da faixa de conexão caída", () => {
  beforeEach(() => window.localStorage.clear());

  it("vale só para a mesma assinatura e dentro do prazo", () => {
    const agora = 1_000_000_000;
    const d = { assinatura: assinaturaDasQuedas([falhou]), em: agora };
    expect(faixaDispensada([falhou], d, agora + 1000)).toBe(true);
    expect(faixaDispensada([falhou], d, agora + VALIDADE_DA_DISPENSA_MS)).toBe(false);
    expect(faixaDispensada([{ ...falhou, status: "STOPPED" }], d, agora)).toBe(false);
    expect(faixaDispensada([falhou, { id: "s2", apelido: "Outra", status: "FAILED" }], d, agora)).toBe(false);
    expect(faixaDispensada([], d, agora)).toBe(false);
    expect(faixaDispensada([falhou], null, agora)).toBe(false);
  });

  it("o X fecha a faixa, deixa a barra vermelha com foco e grava a dispensa", () => {
    render(view([falhou]));
    fireEvent.click(screen.getByRole("button", { name: "Dispensar o aviso" }));
    expect(screen.queryByRole("alert")).toBeNull();
    const barra = screen.getByTestId("barra-da-conexao-caida");
    expect(barra).toHaveFocus();
    expect(JSON.parse(window.localStorage.getItem(chave) ?? "{}").assinatura).toBe("s1:FAILED");
  });

  it("a barra reabre a faixa e devolve o foco ao X", () => {
    gravar("s1:FAILED");
    render(view([falhou]));
    fireEvent.click(screen.getByTestId("barra-da-conexao-caida"));
    expect(screen.getByRole("alert")).toHaveTextContent("Vendas");
    expect(screen.getByRole("button", { name: "Dispensar o aviso" })).toHaveFocus();
    expect(window.localStorage.getItem(chave)).toBeNull();
  });

  it("volta aberta quando o status muda ou outra conexão cai", () => {
    gravar("s1:FAILED");
    const montado = render(view([falhou]));
    expect(screen.queryByRole("alert")).toBeNull();
    montado.rerender(view([{ ...falhou, status: "SCAN_QR_CODE" }]));
    expect(screen.getByRole("alert")).toBeInTheDocument();
    montado.rerender(view([falhou, { id: "s2", apelido: "Suporte", status: "FAILED" }]));
    expect(screen.getByRole("alert")).toBeInTheDocument();
  });

  it("a mesma queda, depois de a conexão voltar, reabre a faixa", () => {
    gravar("s1:FAILED");
    const montado = render(view([falhou]));
    expect(screen.queryByRole("alert")).toBeNull();
    montado.rerender(view([]));
    montado.rerender(view([falhou]));
    expect(screen.getByRole("alert")).toBeInTheDocument();
  });

  it("dispensa vencida não esconde a faixa", () => {
    gravar("s1:FAILED", Date.now() - VALIDADE_DA_DISPENSA_MS - 1);
    render(view([falhou]));
    expect(screen.getByRole("alert")).toBeInTheDocument();
  });
});
