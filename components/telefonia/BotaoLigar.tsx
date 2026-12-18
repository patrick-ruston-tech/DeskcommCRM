"use client";

/**
 * O BOTÃO LIGAR pela API4COM (fork, 8004) — no negócio e na conversa.
 *
 * Só aparece quando a organização tem conta API4COM ativa E o usuário tem
 * ramal (`GET /api/v1/telefonia/me`). Sem isso, nada é desenhado: quem não usa
 * telefonia não vê botão cinza.
 *
 * O clique pede a ligação (`POST /api/v1/telefonia/ligar`): a API4COM toca
 * primeiro o RAMAL do vendedor (app, extensão ou webphone da 4com) e, quando
 * ele atende, liga para o cliente. A faixa ao lado acompanha o status
 * (`GET /api/v1/telefonia/ligacoes/<id>`, a cada 3 s) até o fim: atendida com
 * duração, ou não atendida com o motivo, e o link da gravação quando houver.
 * O registro no negócio (Ligações e linha do tempo) é feito pelo servidor.
 */
import { useCallback, useEffect, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { useT } from "@/hooks/i18n/useT";
import { Phone } from "@/lib/ui/icons";

type Alvo = { leadId: string } | { conversationId: string } | { contactId: string };

interface Status {
  fase: "chamando" | "em_conversa" | "atendida" | "nao_atendida";
  resultado: string | null;
  duracao_s: number | null;
  gravacao: string | null;
}

// Cache curto: vários botões na tela fazem UMA consulta, e trocar de organização
// sem recarregar a página não deixa a resposta da anterior valendo por muito tempo.
const ME_TTL_MS = 30_000;
let mePromise: Promise<{ pode_ligar: boolean; ramal: string | null }> | null = null;
let meEm = 0;
function carregarMe() {
  if (!mePromise || Date.now() - meEm > ME_TTL_MS) {
    meEm = Date.now();
    mePromise = fetch("/api/v1/telefonia/me", { credentials: "same-origin" })
      .then((r) => (r.ok ? r.json() : null))
      .then((j) => ({ pode_ligar: !!j?.data?.pode_ligar, ramal: j?.data?.ramal ?? null }))
      .catch(() => ({ pode_ligar: false, ramal: null }));
  }
  return mePromise;
}

function fmtDuracao(s: number): string {
  return s >= 60 ? `${Math.floor(s / 60)}min ${String(s % 60).padStart(2, "0")}s` : `${s}s`;
}

export function BotaoLigar(props: Alvo & { className?: string; compacto?: boolean }) {
  const t = useT();
  const [podeLigar, setPodeLigar] = useState(false);
  const [ramal, setRamal] = useState<string | null>(null);
  const [enviando, setEnviando] = useState(false);
  const [ligacaoId, setLigacaoId] = useState<string | null>(null);
  const [status, setStatus] = useState<Status | null>(null);
  const [erro, setErro] = useState<string | null>(null);
  const timer = useRef<ReturnType<typeof setInterval> | null>(null);

  useEffect(() => {
    let vivo = true;
    void carregarMe().then((me) => {
      if (!vivo) return;
      setPodeLigar(me.pode_ligar);
      setRamal(me.ramal);
    });
    return () => {
      vivo = false;
    };
  }, []);

  const parar = useCallback(() => {
    if (timer.current) clearInterval(timer.current);
    timer.current = null;
  }, []);
  useEffect(() => parar, [parar]);

  useEffect(() => {
    if (!ligacaoId) return;
    let tentativas = 0;
    const consultar = async () => {
      tentativas++;
      try {
        const r = await fetch(`/api/v1/telefonia/ligacoes/${ligacaoId}`, { credentials: "same-origin" });
        if (!r.ok) return;
        const j = (await r.json()) as { data: Status };
        setStatus(j.data);
        if (j.data.fase === "atendida" || j.data.fase === "nao_atendida") parar();
      } catch {
        /* tenta de novo */
      }
      // 20 min: a varredura do servidor termina o resto.
      if (tentativas > 400) parar();
    };
    void consultar();
    timer.current = setInterval(() => void consultar(), 3000);
    return parar;
  }, [ligacaoId, parar]);

  if (!podeLigar) return null;

  const emAndamento = !!ligacaoId && (!status || status.fase === "chamando" || status.fase === "em_conversa");

  async function ligar() {
    setErro(null);
    setStatus(null);
    setEnviando(true);
    try {
      const corpo =
        "leadId" in props
          ? { lead_id: props.leadId }
          : "conversationId" in props
            ? { conversation_id: props.conversationId }
            : { contact_id: props.contactId };
      const r = await fetch("/api/v1/telefonia/ligar", {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(corpo),
      });
      const j = (await r.json().catch(() => null)) as
        | { data?: { voice_call_id: string }; error?: { message?: string; details?: { voice_call_id?: string } } }
        | null;
      if (r.ok && j?.data?.voice_call_id) {
        setLigacaoId(j.data.voice_call_id);
      } else if (r.status === 409 && j?.error?.details?.voice_call_id) {
        setLigacaoId(j.error.details.voice_call_id);
      } else {
        setErro(j?.error?.message ?? t("Não foi possível ligar."));
      }
    } catch {
      setErro(t("Não foi possível ligar."));
    } finally {
      setEnviando(false);
    }
  }

  let texto: string | null = null;
  if (ligacaoId && !status) texto = t("Chamando seu ramal…");
  else if (status?.fase === "chamando") texto = `${t("Chamando")}${ramal ? ` (${t("ramal")} ${ramal})` : ""}…`;
  else if (status?.fase === "em_conversa") texto = t("Em conversa");
  else if (status?.fase === "atendida")
    texto = `${t("Atendida")}${status.duracao_s != null ? ` · ${fmtDuracao(status.duracao_s)}` : ""}`;
  else if (status?.fase === "nao_atendida") texto = status.resultado ? `${t("Não atendida")} (${status.resultado})` : t("Não atendida");

  return (
    <div className={`flex flex-wrap items-center gap-2 ${props.className ?? ""}`} data-testid="botao-ligar-api4com">
      <Button
        type="button"
        size="sm"
        variant="outline"
        className="shrink-0"
        disabled={enviando || emAndamento}
        title={t("Liga pela API4COM: toca primeiro o seu ramal e, quando você atende, liga para o cliente. A ligação fica registrada no negócio.")}
        onClick={() => void ligar()}
      >
        <Phone size={14} weight="bold" aria-hidden />
        {!props.compacto && <span>{emAndamento ? t("Em ligação") : t("Ligar")}</span>}
      </Button>
      {texto && (
        <span
          className={`text-xs ${status?.fase === "nao_atendida" ? "text-destructive" : "text-text-muted"}`}
          aria-live="polite"
          data-testid="status-da-ligacao"
        >
          {texto}
        </span>
      )}
      {status?.gravacao && (
        <a href={status.gravacao} target="_blank" rel="noreferrer noopener" className="text-xs underline">
          {t("Gravação")}
        </a>
      )}
      {erro && (
        <span className="text-xs text-destructive" role="alert">
          {erro}
        </span>
      )}
    </div>
  );
}
