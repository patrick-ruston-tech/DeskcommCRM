"use client";

import { BellRing } from "lucide-react";
import Link from "next/link";
import { useEffect, useState } from "react";

import { useT } from "@/hooks/i18n/useT";
import { useNotificationPermission } from "@/hooks/notifications/useNotificationPermission";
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

  useEffect(() => {
    setAparelho(lerAparelho());
  }, []);

  if (!aparelho) return null;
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
      await request();
    } finally {
      setPedindo(false);
    }
  }

  const texto =
    convite === "instalar-iphone"
      ? t(
          "Para receber os avisos no iPhone, adicione o app à Tela de Início: toque em Compartilhar, escolha Adicionar à Tela de Início e abra pelo ícone novo.",
        )
      : convite === "abrir-no-safari"
        ? t(
            "Para receber os avisos no iPhone, abra este endereço no Safari (menu ⋯, Abrir no Safari) e adicione o app à Tela de Início.",
          )
        : convite === "ativar"
          ? t("Ative as notificações para receber avisos de leads e mensagens mesmo com o app fechado.")
          : t(
              "As notificações deste app estão bloqueadas. Libere em Ajustes, Notificações, no nome do app, e abra o app de novo.",
            );

  return (
    <div
      role="status"
      data-testid={`convite-push-${convite}`}
      className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2 border-b border-sky-300 bg-sky-100/95 px-4 py-2 text-sm text-sky-950 backdrop-blur dark:border-sky-800/60 dark:bg-sky-950/80 dark:text-sky-50"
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
