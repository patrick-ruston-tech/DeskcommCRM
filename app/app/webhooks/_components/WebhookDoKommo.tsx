"use client";

import * as React from "react";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { usePermission } from "@/hooks/auth/AuthProvider";
import { useT } from "@/hooks/i18n/useT";
import { useUpdateWebhookSource, type WebhookSourceRow } from "@/hooks/webhooks/useWebhookSources";
import { copyToClipboard } from "@/lib/clipboard";
import { Copy } from "@/lib/ui/icons";

interface EstadoDoKommo {
  id: string;
  subdominio: string | null;
  temToken: boolean;
}

/**
 * O webhook do Kommo, dentro da fonte (fork, migration 8003).
 *
 * O Kommo avisa só os ids do lead; com o subdomínio e o token de longa duração
 * da integração privada da conta, a captação busca nome, telefone e e-mail. Só
 * quem administra grava (o PATCH cobra `admin` e confere o token no Kommo). O
 * token vai de ida e nunca volta.
 */
export function WebhookDoKommo({ source }: { source: WebhookSourceRow }) {
  const t = useT();
  const update = useUpdateWebhookSource();
  const podeAdministrar = usePermission("settings.write");
  const [salvo, setSalvo] = React.useState<EstadoDoKommo | null>(null);
  const estado: EstadoDoKommo =
    salvo?.id === source.id
      ? salvo
      : { id: source.id, subdominio: source.kommo_subdomain ?? null, temToken: Boolean(source.has_kommo_token) };
  const [subdominio, setSubdominio] = React.useState(estado.subdominio ?? "");
  const [token, setToken] = React.useState("");
  const idDoRascunho = React.useRef(source.id);
  React.useEffect(() => {
    if (idDoRascunho.current === source.id) return;
    idDoRascunho.current = source.id;
    setSubdominio(source.kommo_subdomain ?? "");
    setToken("");
  }, [source.id, source.kommo_subdomain]);

  const base = typeof window !== "undefined" ? window.location.origin : "";
  const endereco = `${base}/api/v1/webhooks/in/${source.path_token}`;

  const aplicar = (corpo: { kommo_subdomain?: string | null; kommo_token?: string | null }, aviso: string) =>
    update.mutate(
      { id: source.id, ...corpo },
      {
        onSuccess: (res) => {
          setSalvo({
            id: source.id,
            subdominio: res.data.kommo_subdomain ?? null,
            temToken: Boolean(res.data.has_kommo_token),
          });
          setSubdominio(res.data.kommo_subdomain ?? "");
          setToken("");
          toast.success(aviso);
        },
      },
    );

  const subDigitado = subdominio.trim();
  const tokenDigitado = token.trim();

  return (
    <section className="space-y-3 rounded-sm border border-border p-3">
      <div className="space-y-1">
        <p className="text-sm font-medium text-text">{t("Webhook do Kommo")}</p>
        <p className="text-xs text-muted-foreground">
          {t(
            "Os leads que entram no Kommo (por exemplo, dos formulários de anúncio) chegam neste funil. No Kommo, cadastre o endereço abaixo como webhook de lead adicionado ou de mudança de etapa e cole aqui o subdomínio e o token de longa duração de uma integração privada da conta.",
          )}
        </p>
      </div>

      <div className="flex items-center gap-2">
        <code className="flex-1 truncate rounded-sm border border-border bg-muted px-3 py-2 text-xs">{endereco}</code>
        <Button
          type="button"
          variant="secondary"
          size="icon"
          aria-label={t("Copiar endereço para o Kommo")}
          onClick={async () => {
            if (await copyToClipboard(endereco)) toast.success(t("Endereço copiado."));
            else toast.error(t("Não foi possível copiar — selecione e copie manualmente."));
          }}
        >
          <Copy />
        </Button>
      </div>

      {podeAdministrar ? (
        <>
          <div className="space-y-1">
            <label htmlFor="kommo-subdomain" className="block text-sm text-text">
              {t("Subdomínio do Kommo")}
            </label>
            <Input
              id="kommo-subdomain"
              value={subdominio}
              placeholder={t("o que vem antes de .kommo.com")}
              onChange={(e) => setSubdominio(e.target.value)}
            />
          </div>
          <div className="space-y-1">
            <label htmlFor="kommo-token" className="block text-sm text-text">
              {t("Token de longa duração do Kommo")}
            </label>
            <Input
              id="kommo-token"
              type="password"
              autoComplete="off"
              value={token}
              placeholder={
                estado.temToken ? t("Token guardado. Cole outro só para trocar.") : t("Cole o token do Kommo")
              }
              onChange={(e) => setToken(e.target.value)}
            />
          </div>
          <div className="flex flex-wrap gap-2">
            <Button
              type="button"
              disabled={update.isPending || !subDigitado || (!tokenDigitado && !estado.temToken)}
              onClick={() =>
                aplicar(
                  { kommo_subdomain: subDigitado, ...(tokenDigitado ? { kommo_token: tokenDigitado } : {}) },
                  t("Kommo conectado."),
                )
              }
            >
              {t("Salvar Kommo")}
            </Button>
            {estado.temToken ? (
              <Button
                type="button"
                variant="secondary"
                disabled={update.isPending}
                onClick={() => aplicar({ kommo_subdomain: null, kommo_token: null }, t("Kommo desconectado."))}
              >
                {t("Desconectar Kommo")}
              </Button>
            ) : null}
          </div>
        </>
      ) : (
        <p className="text-xs text-muted-foreground">
          {estado.subdominio
            ? `${t("Conta do Kommo ligada:")} ${estado.subdominio}`
            : t("Só quem administra a organização liga esta opção.")}
        </p>
      )}
    </section>
  );
}
