"use client";

import { BellRing } from "lucide-react";
import Link from "next/link";
import { useEffect, useState } from "react";

import { useT } from "@/hooks/i18n/useT";
import { useNotificationPermission } from "@/hooks/notifications/useNotificationPermission";
import { pushNaoEntrega, syncPushSubscription, type ResultadoDaInscricao } from "@/lib/notifications/push_client";
import {
  CHAVE_DO_CONVITE_CALADO,
  caladoAteDepoisDeAgora,
  conviteDoPush,
  type FatosDoConvite,
} from "@/lib/pwa/convite-do-push";

interface NavegadorComExtras {
  readonly standalone?: boolean;
  readonly userAgentData?: { readonly mobile?: boolean };
}

type FatosDoAparelho = Omit<FatosDoConvite, "permissao">;

function lerCaladoAte(): number | null {
  try {
    const bruto = window.localStorage.getItem(CHAVE_DO_CONVITE_CALADO);
    const numero = bruto === null ? NaN : Number(bruto);
    return Number.isFinite(numero) ? numero : null;
  } catch {
    return null;
  }
}

/** Lido depois de montar: o servidor não conhece aparelho, navegador nem modo de abertura. */
function lerAparelho(): FatosDoAparelho {
  const extras = navigator as Navigator & NavegadorComExtras;
  return {
    ambiente: {
      seguro: window.isSecureContext,
      standalone: window.matchMedia("(display-mode: standalone)").matches || extras.standalone === true,
      ua: navigator.userAgent,
      plataforma: navigator.platform,
      toques: navigator.maxTouchPoints,
      celularPelaDica: extras.userAgentData?.mobile === true,
      dedo: window.matchMedia("(pointer: coarse)").matches,
    },
    temPush: "PushManager" in window && "serviceWorker" in navigator,
    caladoAte: lerCaladoAte(),
    agora: Date.now(),
  };
}

/** Sem VAPID, recusa do servidor ou do navegador: a pessoa permitiu e mesmo assim não vai receber. */
function inscricaoNaoPegou(r: ResultadoDaInscricao | undefined): boolean {
  return pushNaoEntrega(r) || (r?.situacao === "ignorado" && r.motivo === "sem_vapid");
}

const CLASSE_DA_FAIXA =
  "flex flex-wrap items-center justify-between gap-x-3 gap-y-1 border-b border-sky-300 bg-sky-100/95 px-4 py-1.5 text-sm text-sky-950 backdrop-blur dark:border-sky-800/60 dark:bg-sky-950/80 dark:text-sky-50";

const CLASSE_DO_BOTAO =
  "inline-flex min-h-11 items-center rounded-md border border-current px-3 py-1 font-medium hover:bg-black/5 dark:hover:bg-white/10";

/**
 * A faixa que convida a receber avisos no celular — regra em
 * `lib/pwa/convite-do-push.ts`. No iPhone pelo navegador, ensina a adicionar à
 * Tela de Início; no app instalado, traz o botão "Ativar notificações" (no iOS
 * a permissão só pode ser pedida num toque); com a permissão negada, diz onde
 * liberar. "Agora não" cala a faixa por uma semana neste aparelho.
 */
export function ConviteDoPushNoCelular() {
  const t = useT();
  const { permission, request } = useNotificationPermission();
  const [aparelho, setAparelho] = useState<FatosDoAparelho | null>(null);
  const [pedindo, setPedindo] = useState(false);
  // Permitido, mas a inscrição não pegou: a faixa diz, em vez de sumir calada.
  const [inscricaoFalhou, setInscricaoFalhou] = useState(false);

  useEffect(() => {
    setAparelho(lerAparelho());
  }, []);

  if (!aparelho) return null;
  if (inscricaoFalhou) {
    return (
      <div role="status" data-testid="convite-push-falhou" className={CLASSE_DA_FAIXA}>
        <div className="flex min-w-0 items-start gap-2">
          <BellRing aria-hidden className="mt-0.5 size-4 shrink-0" />
          <span className="break-words">{t("Os avisos não foram ligados neste aparelho.")}</span>
        </div>
        <div className="flex items-center gap-2">
          <Link href="/app/settings/notifications" className={CLASSE_DO_BOTAO}>
            {t("Ver o motivo")}
          </Link>
          <button type="button" className="inline-flex min-h-11 items-center px-2 underline-offset-4 hover:underline" onClick={() => setInscricaoFalhou(false)}>
            {t("Fechar")}
          </button>
        </div>
      </div>
    );
  }
  const convite = conviteDoPush({ ...aparelho, permissao: permission });
  if (!convite) return null;

  function agoraNao() {
    const ate = caladoAteDepoisDeAgora(Date.now());
    try {
      window.localStorage.setItem(CHAVE_DO_CONVITE_CALADO, String(ate));
    } catch {
      // sem localStorage a faixa só some nesta visita
    }
    setAparelho((atual) => (atual ? { ...atual, caladoAte: ate } : atual));
  }

  async function ativar() {
    setPedindo(true);
    try {
      if ((await request()) !== "granted") return;
      const resultado = await syncPushSubscription();
      if (inscricaoNaoPegou(resultado)) setInscricaoFalhou(true);
    } catch {
      // falha do navegador ao pedir: o botão volta e a pessoa pode tentar de novo
    } finally {
      setPedindo(false);
    }
  }

  const texto =
    convite === "instalar-iphone"
      ? t(
          "Receba os avisos no iPhone: adicione o app à Tela de Início.",
        )
      : convite === "abrir-no-safari"
        ? t(
            "Receba os avisos no iPhone: abra este endereço no Safari e adicione o app à Tela de Início.",
          )
        : convite === "ativar"
          ? t("Ative as notificações para receber os avisos com o app fechado.")
          : t(
              "Notificações bloqueadas: libere em Ajustes › Notificações, no nome do app.",
            );

  return (
    <div
      role="status"
      data-testid={`convite-push-${convite}`}
      className={CLASSE_DA_FAIXA}
    >
      <div className="flex min-w-0 items-start gap-2">
        <BellRing aria-hidden className="mt-0.5 size-4 shrink-0" />
        <span className="break-words">{texto}</span>
      </div>
      <div className="flex items-center gap-2">
        {convite === "ativar" ? (
          <button type="button" className={CLASSE_DO_BOTAO} disabled={pedindo} onClick={() => void ativar()}>
            {t("Ativar notificações")}
          </button>
        ) : convite === "bloqueado" ? null : (
          <Link href="/app/settings/aplicativo" className={CLASSE_DO_BOTAO}>
            {t("Ver como")}
          </Link>
        )}
        <button type="button" className="inline-flex min-h-11 items-center px-2 underline-offset-4 hover:underline" onClick={agoraNao}>
          {t("Agora não")}
        </button>
      </div>
    </div>
  );
}
