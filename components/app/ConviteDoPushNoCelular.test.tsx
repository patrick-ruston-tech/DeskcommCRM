// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type * as PushClient from "@/lib/notifications/push_client";
import { CHAVE_DO_CONVITE_CALADO } from "@/lib/pwa/convite-do-push";
import { ConviteDoPushNoCelular } from "./ConviteDoPushNoCelular";

const IPHONE_SAFARI =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/27.2 Mobile/15E148 Safari/604.1";
const WINDOWS =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36";

const estado = vi.hoisted(() => ({
  permission: "default" as NotificationPermission | "unsupported",
  request: vi.fn(async () => "granted" as const),
}));

vi.mock("@/hooks/i18n/useT", () => ({ useT: () => (texto: string) => texto }));
const sync = vi.hoisted(() => ({ resultado: { situacao: "ativo", motivo: "" } as { situacao: string; motivo: string } }));
vi.mock("@/lib/notifications/push_client", async (original) => ({
  ...(await original<typeof PushClient>()),
  syncPushSubscription: vi.fn(async () => sync.resultado),
}));
vi.mock("@/hooks/notifications/useNotificationPermission", () => ({
  useNotificationPermission: () => ({
    permission: estado.permission,
    enabled: false,
    request: estado.request,
    setEnabled: vi.fn(),
  }),
}));

function aparelho({ ua, standalone, push }: { ua: string; standalone: boolean; push: boolean }) {
  Object.defineProperty(window.navigator, "userAgent", { value: ua, configurable: true });
  Object.defineProperty(window.navigator, "platform", {
    value: ua.includes("iPhone") ? "iPhone" : "Win32",
    configurable: true,
  });
  Object.defineProperty(window.navigator, "maxTouchPoints", { value: ua.includes("iPhone") ? 5 : 0, configurable: true });
  Object.defineProperty(window, "isSecureContext", { value: true, configurable: true });
  window.matchMedia = ((consulta: string) => ({
    matches: consulta.includes("standalone") ? standalone : consulta.includes("coarse") && ua.includes("iPhone"),
    media: consulta,
    addEventListener: () => {},
    removeEventListener: () => {},
  })) as unknown as typeof window.matchMedia;
  if (push) {
    Object.defineProperty(window, "PushManager", { value: function PushManager() {}, configurable: true });
    Object.defineProperty(window.navigator, "serviceWorker", { value: {}, configurable: true });
  } else {
    delete (window as unknown as Record<string, unknown>).PushManager;
  }
}

beforeEach(() => {
  window.localStorage.clear();
  estado.permission = "default";
  estado.request.mockClear();
});
afterEach(cleanup);

describe("faixa de convite para os avisos no celular", () => {
  it("iPhone no Safari: ensina a adicionar à Tela de Início e leva ao passo a passo", () => {
    aparelho({ ua: IPHONE_SAFARI, standalone: false, push: false });
    estado.permission = "unsupported";
    render(<ConviteDoPushNoCelular />);
    const faixa = screen.getByTestId("convite-push-instalar-iphone");
    expect(faixa).toHaveTextContent("Tela de Início");
    expect(screen.getByRole("link", { name: "Ver como" })).toHaveAttribute("href", "/app/settings/aplicativo");
  });

  it("app da Tela de Início sem permissão: o botão pede a permissão no toque", async () => {
    aparelho({ ua: IPHONE_SAFARI, standalone: true, push: true });
    render(<ConviteDoPushNoCelular />);
    expect(screen.getByTestId("convite-push-ativar")).toBeInTheDocument();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Ativar notificações" }));
    });
    expect(estado.request).toHaveBeenCalledTimes(1);
  });

  it("permitiu, mas a inscrição não pegou: a faixa diz e leva a Notificações", async () => {
    aparelho({ ua: IPHONE_SAFARI, standalone: true, push: true });
    sync.resultado = { situacao: "recusado", motivo: "" };
    render(<ConviteDoPushNoCelular />);
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Ativar notificações" }));
    });
    expect(screen.getByTestId("convite-push-falhou")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Ver o motivo" })).toHaveAttribute("href", "/app/settings/notifications");
    fireEvent.click(screen.getByRole("button", { name: "Fechar" }));
    expect(screen.queryByTestId("convite-push-falhou")).toBeNull();
    sync.resultado = { situacao: "ativo", motivo: "" };
  });

  it("permissão negada no pedido não tenta inscrever", async () => {
    aparelho({ ua: IPHONE_SAFARI, standalone: true, push: true });
    const { syncPushSubscription } = await import("@/lib/notifications/push_client");
    vi.mocked(syncPushSubscription).mockClear();
    estado.request.mockResolvedValueOnce("denied" as never);
    render(<ConviteDoPushNoCelular />);
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Ativar notificações" }));
    });
    expect(syncPushSubscription).not.toHaveBeenCalled();
  });

  it("permissão negada no app: diz onde liberar, sem botão de ativar", () => {
    aparelho({ ua: IPHONE_SAFARI, standalone: true, push: true });
    estado.permission = "denied";
    render(<ConviteDoPushNoCelular />);
    expect(screen.getByTestId("convite-push-bloqueado")).toHaveTextContent("Ajustes");
    expect(screen.queryByRole("button", { name: "Ativar notificações" })).toBeNull();
  });

  it("permissão concedida e computador: nenhuma faixa", () => {
    aparelho({ ua: IPHONE_SAFARI, standalone: true, push: true });
    estado.permission = "granted";
    const tela = render(<ConviteDoPushNoCelular />);
    expect(screen.queryByRole("status")).toBeNull();
    tela.unmount();

    aparelho({ ua: WINDOWS, standalone: false, push: true });
    estado.permission = "default";
    render(<ConviteDoPushNoCelular />);
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("'Agora não' some com a faixa e guarda o silêncio neste aparelho", () => {
    aparelho({ ua: IPHONE_SAFARI, standalone: false, push: false });
    estado.permission = "unsupported";
    render(<ConviteDoPushNoCelular />);
    fireEvent.click(screen.getByRole("button", { name: "Agora não" }));
    expect(screen.queryByRole("status")).toBeNull();
    expect(Number(window.localStorage.getItem(CHAVE_DO_CONVITE_CALADO))).toBeGreaterThan(Date.now());
  });
});
