/**
 * O CONVITE PARA RECEBER AVISOS NO CELULAR — a faixa que aparece sozinha.
 *
 * A tela "App no celular" (`app/app/settings/aplicativo`) já ensina a instalar,
 * mas só para quem vai procurá-la. No iPhone isso deixava gente sem aviso
 * nenhum: o Safari não recebe push fora do app da Tela de Início, então quem
 * usa o CRM pelo navegador do iPhone nunca é inscrito e nada avisa que falta
 * algo (caso real: 22/12/2026, todo push de uma vendedora ia só para o PC).
 *
 * Função pura de propósito, como `estadoDoApp`: quem lê o navegador é o
 * componente, depois de montar, e a regra fica testável sem DOM.
 *
 *   - iPhone/iPad no navegador → "instalar-iphone" (adicionar à Tela de Início);
 *   - iPhone dentro de outro aplicativo (WhatsApp, Instagram) → "abrir-no-safari";
 *   - app instalado (Tela de Início) que ainda não pediu permissão → "ativar",
 *     com o botão: no iPhone a permissão só pode ser pedida num toque;
 *   - app instalado com a permissão negada → "bloqueado", dizendo onde liberar;
 *   - o resto → nada: computador e Android (instalados ou não; lá o Chrome
 *     recebe push sem instalar e a tela de Notificações resolve), permissão já
 *     concedida, navegador sem push e iOS anterior ao 16.4 (sem push nenhum).
 *
 * "Agora não" cala a faixa por `DIAS_CALADO` dias, por aparelho.
 */
import { ehAparelhoDaApple, estadoDoApp, type AmbienteDoAparelho } from "./estado-da-instalacao";

export type ConviteDoPush = "instalar-iphone" | "abrir-no-safari" | "ativar" | "bloqueado";

export type PermissaoDoAparelho = NotificationPermission | "unsupported";

export interface FatosDoConvite {
  readonly ambiente: Omit<AmbienteDoAparelho, "swOk" | "temPedido">;
  readonly permissao: PermissaoDoAparelho;
  /** `PushManager` existe neste navegador (iOS 16.4+ só dentro do app instalado). */
  readonly temPush: boolean;
  /** Até quando a pessoa calou a faixa (ms desde a época), ou `null`. */
  readonly caladoAte: number | null;
  readonly agora: number;
}

export const DIAS_CALADO = 7;
export const CHAVE_DO_CONVITE_CALADO = "convite-push.calado-ate";

/** A versão do iOS no UA (`OS 18_7`), ou `null` quando ele não a diz (iPad que se diz Mac). */
export function versaoDoIos(ua: string): [number, number] | null {
  const m = /\bOS (\d+)_(\d+)/.exec(ua);
  return m ? [Number(m[1]), Number(m[2])] : null;
}

/** Push na web só existe no iOS 16.4 em diante; sem versão no UA, presume que sim. */
function iosComPush(ua: string): boolean {
  const v = versaoDoIos(ua);
  if (!v) return true;
  return v[0] > 16 || (v[0] === 16 && v[1] >= 4);
}

export function conviteDoPush(f: FatosDoConvite): ConviteDoPush | null {
  if (f.caladoAte !== null && f.caladoAte > f.agora) return null;
  // Só iPhone e iPad: é onde o push depende de instalar o app.
  if (!ehAparelhoDaApple(f.ambiente) || !iosComPush(f.ambiente.ua)) return null;
  // `swOk` e `temPedido` não mudam a resposta para iPhone nem para o app
  // instalado, que são os únicos casos em que a faixa fala.
  const estado = estadoDoApp({ ...f.ambiente, swOk: true, temPedido: false });
  switch (estado) {
    case "iphone":
    case "iphone-outro-navegador":
      return "instalar-iphone";
    case "iphone-embutido":
      return "abrir-no-safari";
    case "instalado":
      if (!f.temPush) return null;
      if (f.permissao === "default") return "ativar";
      if (f.permissao === "denied") return "bloqueado";
      return null;
    default:
      return null;
  }
}

/** O instante até o qual a faixa fica calada depois do "Agora não". */
export function caladoAteDepoisDeAgora(agora: number): number {
  return agora + DIAS_CALADO * 24 * 60 * 60 * 1000;
}
