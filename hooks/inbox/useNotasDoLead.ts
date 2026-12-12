"use client";
import { useEffect, useState } from "react";

import { apiClient } from "@/lib/api/client";
import type { NotaDoLead } from "@/lib/conversas/notas-do-lead";

/**
 * Todas as notas do lead vistas desta conversa (fork, 12/12): as desta
 * conversa, as das conversas irmãs e as do negócio. O fio usa só as de fora
 * (`notasDeFora`); as da conversa aberta continuam vindo de
 * `useConversationNotes`, que é por onde criar e apagar já funcionam.
 *
 * Só leitura, e de propósito sem react-query nem `usePermission`: o fio e a
 * lateral também renderizam isolados (testes, prévias) sem provider. Quem
 * barra é a rota (`requireRole("agent")`, o mesmo piso de `inbox.notes.view`).
 * Falha aqui não derruba nada: sem toast, a lista fica vazia.
 *
 * `gatilho` muda quando vale reler (o fio passa a contagem das notas desta
 * conversa: nota criada ou apagada aqui faz o fio reler as de fora).
 */
export function useNotasDoLead(conversationId: string | null, gatilho: unknown = null): NotaDoLead[] {
  const [estado, setEstado] = useState<{ conversa: string | null; notas: NotaDoLead[] }>({ conversa: null, notas: VAZIO });

  useEffect(() => {
    if (!conversationId) return;
    const controle = new AbortController();
    // `Promise.resolve().then`: um `apiClient` dublado que devolve algo que não
    // é promessa vira erro capturado abaixo, e não exceção no efeito.
    Promise.resolve()
      .then(() =>
        apiClient.get<{ data: NotaDoLead[] }>(`/api/v1/conversations/${conversationId}/notas-do-lead`, {
          signal: controle.signal,
        }),
      )
      .then((res) => {
        if (!controle.signal.aborted) setEstado({ conversa: conversationId, notas: Array.isArray(res?.data) ? res.data : VAZIO });
      })
      .catch(() => {
        // Silencioso: as notas de fora são acréscimo, não a conversa.
      });
    return () => controle.abort();
  }, [conversationId, gatilho]);

  // Trocou de conversa: nunca mostrar as notas da anterior enquanto a nova carrega.
  return estado.conversa === conversationId ? estado.notas : VAZIO;
}

const VAZIO: NotaDoLead[] = [];
