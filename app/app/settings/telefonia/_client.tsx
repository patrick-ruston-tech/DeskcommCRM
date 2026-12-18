"use client";

import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";

import { showApiError } from "@/components/feedback/ApiErrorToast";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { useT } from "@/hooks/i18n/useT";
import { apiClient } from "@/lib/api/client";
import { copyToClipboard } from "@/lib/clipboard";

interface Conta {
  token_last4: string;
  api_base: string;
  is_active: boolean;
  tem_webhook: boolean;
  updated_at: string;
  webhook_url?: string | null;
}

interface Ramal {
  user_id: string;
  role: string;
  nome: string | null;
  email: string | null;
  ramal: string | null;
}

export function TelefoniaClient({ podeEditar }: { podeEditar: boolean }) {
  const t = useT();
  const qc = useQueryClient();
  const conta = useQuery({
    queryKey: ["telefonia", "api4com"],
    queryFn: async () => (await apiClient.get<{ data: Conta | null }>("/api/v1/telefonia/api4com")).data,
  });
  const ramais = useQuery({
    queryKey: ["telefonia", "ramais"],
    queryFn: async () => (await apiClient.get<{ data: Ramal[] }>("/api/v1/telefonia/ramais")).data,
  });

  const [token, setToken] = useState("");
  const [ativa, setAtiva] = useState<boolean | null>(null);
  const [webhookUrl, setWebhookUrl] = useState<string | null>(null);
  const salvarConta = useMutation({
    mutationFn: async (gerarWebhook: boolean) => {
      const body: Record<string, unknown> = { is_active: ativa ?? conta.data?.is_active ?? true, gerar_webhook: gerarWebhook };
      if (token.trim()) body.token = token.trim();
      return (await apiClient.put<{ data: Conta }>("/api/v1/telefonia/api4com", body)).data;
    },
    onSuccess: (c) => {
      setToken("");
      setWebhookUrl(c.webhook_url ?? null);
      void qc.invalidateQueries({ queryKey: ["telefonia", "api4com"] });
    },
    onError: (e) => showApiError(e),
  });

  const [edicao, setEdicao] = useState<Record<string, string>>({});
  const salvarRamal = useMutation({
    mutationFn: async (p: { user_id: string; ramal: string | null }) => apiClient.put("/api/v1/telefonia/ramais", p),
    onSuccess: (_r, p) => {
      setEdicao((e) => {
        const n = { ...e };
        delete n[p.user_id];
        return n;
      });
      void qc.invalidateQueries({ queryKey: ["telefonia", "ramais"] });
    },
    onError: (e) => showApiError(e),
  });

  const c = conta.data;
  return (
    <div className="flex max-w-3xl flex-col gap-6">
      <Card>
        <CardHeader>
          <CardTitle>{t("Conta API4COM da empresa")}</CardTitle>
        </CardHeader>
        <CardContent className="flex flex-col gap-4">
          <p className="text-sm text-text-muted">
            {c
              ? `${t("Token configurado, termina em")} ${c.token_last4}.`
              : t("Nenhuma conta configurada: o botão Ligar não aparece para ninguém.")}
          </p>
          {podeEditar && (
            <>
              <div className="flex flex-col gap-1.5">
                <Label htmlFor="api4com-token">{c ? t("Trocar o token (opcional)") : t("Token da API4COM")}</Label>
                <Input
                  id="api4com-token"
                  type="password"
                  autoComplete="off"
                  value={token}
                  onChange={(e) => setToken(e.target.value)}
                  placeholder={c ? t("Deixe em branco para manter o atual") : ""}
                />
              </div>
              <div className="flex items-center gap-2">
                <Switch
                  id="api4com-ativa"
                  checked={ativa ?? c?.is_active ?? true}
                  onCheckedChange={(v) => setAtiva(v)}
                />
                <Label htmlFor="api4com-ativa">{t("Ligações ativas nesta organização")}</Label>
              </div>
              <div className="flex flex-wrap gap-2">
                <Button disabled={salvarConta.isPending || (!c && !token.trim())} onClick={() => salvarConta.mutate(false)}>
                  {t("Salvar")}
                </Button>
                {c && (
                  <Button variant="outline" disabled={salvarConta.isPending} onClick={() => salvarConta.mutate(true)}>
                    {t("Gerar novo endereço de webhook")}
                  </Button>
                )}
              </div>
              {webhookUrl && (
                <div className="flex flex-col gap-1.5 rounded-md border border-border p-3">
                  <p className="text-xs text-text-muted">
                    {t(
                      "Endereço do webhook (aparece só agora). Só aponte o webhook da conta para cá se ela for só desta empresa: sem webhook, o resultado vem do histórico da API4COM.",
                    )}
                  </p>
                  <code className="break-all text-xs">{webhookUrl}</code>
                  <Button size="sm" variant="outline" className="self-start" onClick={() => void copyToClipboard(webhookUrl)}>
                    {t("Copiar")}
                  </Button>
                </div>
              )}
            </>
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>{t("Ramal de cada usuário")}</CardTitle>
        </CardHeader>
        <CardContent className="flex flex-col gap-2">
          <p className="text-sm text-text-muted">
            {t("Quem tem ramal vê o botão Ligar. A API4COM toca primeiro o ramal (app, extensão ou webphone da 4com) e depois o cliente.")}
          </p>
          {(ramais.data ?? []).map((r) => {
            const valor = edicao[r.user_id] ?? r.ramal ?? "";
            return (
              <div key={r.user_id} className="flex flex-wrap items-center gap-2 border-b border-border py-2 last:border-0">
                <span className="min-w-0 flex-1 truncate text-sm">
                  {r.nome ?? r.email ?? r.user_id}
                  {r.email && r.nome ? <span className="text-text-muted"> · {r.email}</span> : null}
                </span>
                {podeEditar ? (
                  <>
                    <Input
                      aria-label={t("Ramal")}
                      className="w-28"
                      inputMode="numeric"
                      value={valor}
                      onChange={(e) => setEdicao((x) => ({ ...x, [r.user_id]: e.target.value.replace(/\D/g, "").slice(0, 8) }))}
                    />
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={salvarRamal.isPending || valor === (r.ramal ?? "")}
                      onClick={() => salvarRamal.mutate({ user_id: r.user_id, ramal: valor ? valor : null })}
                    >
                      {t("Salvar")}
                    </Button>
                  </>
                ) : (
                  <span className="text-sm tabular-nums">{r.ramal ?? "—"}</span>
                )}
              </div>
            );
          })}
        </CardContent>
      </Card>
    </div>
  );
}
