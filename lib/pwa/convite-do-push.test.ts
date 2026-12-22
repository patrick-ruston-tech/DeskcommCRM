import { describe, expect, it } from "vitest";

import { caladoAteDepoisDeAgora, conviteDoPush, DIAS_CALADO, type FatosDoConvite } from "./convite-do-push";

const IPHONE_SAFARI =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/27.2 Mobile/15E148 Safari/604.1";
const IPHONE_CHROME =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/128.0 Mobile/15E148 Safari/604.1";
const IPHONE_WHATSAPP_INSTAGRAM = `${IPHONE_SAFARI} Instagram 340.0.0`;
const ANDROID = "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0 Mobile Safari/537.36";
const WINDOWS =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36";

const AGORA = Date.UTC(2026, 11, 22, 18, 0, 0);

const base: FatosDoConvite = {
  ambiente: {
    seguro: true,
    standalone: false,
    ua: IPHONE_SAFARI,
    plataforma: "iPhone",
    toques: 5,
    celularPelaDica: false,
    dedo: true,
  },
  permissao: "unsupported",
  temPush: false,
  caladoAte: null,
  agora: AGORA,
};
const com = (extra: Partial<Omit<FatosDoConvite, "ambiente">> & { ambiente?: Partial<FatosDoConvite["ambiente"]> }) =>
  conviteDoPush({ ...base, ...extra, ambiente: { ...base.ambiente, ...extra.ambiente } });

describe("convite para receber avisos no celular", () => {
  it("iPhone no Safari (o caso real de 22/12): convida a adicionar à Tela de Início", () => {
    expect(com({})).toBe("instalar-iphone");
  });

  it("iPhone em outro navegador também é convidado a instalar", () => {
    expect(com({ ambiente: { ua: IPHONE_CHROME } })).toBe("instalar-iphone");
  });

  it("iPhone dentro de outro aplicativo: manda abrir no Safari primeiro", () => {
    expect(com({ ambiente: { ua: IPHONE_WHATSAPP_INSTAGRAM } })).toBe("abrir-no-safari");
  });

  it("app aberto pela Tela de Início sem permissão pedida: botão de ativar", () => {
    expect(com({ ambiente: { standalone: true }, permissao: "default", temPush: true })).toBe("ativar");
  });

  it("app instalado com a permissão negada: diz onde liberar", () => {
    expect(com({ ambiente: { standalone: true }, permissao: "denied", temPush: true })).toBe("bloqueado");
  });

  it("app instalado com permissão concedida: nada a dizer", () => {
    expect(com({ ambiente: { standalone: true }, permissao: "granted", temPush: true })).toBeNull();
  });

  it("app instalado num iOS antigo, sem push: não promete o que o aparelho não faz", () => {
    expect(com({ ambiente: { standalone: true }, permissao: "unsupported", temPush: false })).toBeNull();
  });

  it("computador e Android no navegador não ganham faixa (o Chrome recebe push sem instalar)", () => {
    expect(
      com({ ambiente: { ua: WINDOWS, plataforma: "Win32", toques: 0, dedo: false }, permissao: "default", temPush: true }),
    ).toBeNull();
    expect(com({ ambiente: { ua: ANDROID, plataforma: "Linux armv8l" }, permissao: "default", temPush: true })).toBeNull();
  });

  it("sem conexão segura não há app nem push: nada a convidar", () => {
    expect(com({ ambiente: { seguro: false } })).toBeNull();
  });

  it("'Agora não' cala por uma semana e depois volta", () => {
    const ate = caladoAteDepoisDeAgora(AGORA);
    expect(ate - AGORA).toBe(DIAS_CALADO * 24 * 60 * 60 * 1000);
    expect(com({ caladoAte: ate })).toBeNull();
    expect(com({ caladoAte: ate, agora: ate + 1 })).toBe("instalar-iphone");
  });
});
