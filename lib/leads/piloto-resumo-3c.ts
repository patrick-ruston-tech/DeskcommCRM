/**
 * PILOTO da exibição do resumo da ligação do 3C (fork).
 *
 * Só os ids desta lista (negócio ou contato) veem o resumo inteiro na seção
 * "Atividade" do Inbox, na linha do tempo do contato e no dossiê sem recolher
 * num bloco de dia. Para todo o resto a tela fica como estava antes do piloto.
 *
 * Lista VAZIA = comportamento anterior para todos. Desfazer o piloto = tirar o
 * id daqui (PR). Liberar para todos = trocar por `PILOTO_PARA_TODOS = true`.
 *
 * Só leitura de tela: nenhum dado muda por causa desta lista.
 */
export const PILOTO_RESUMO_3C: readonly string[] = [
  // Tabatinga, piloto aprovado pelo Gabriel em 09/12: negócio e contato.
  "e895e4d7-d808-4464-98aa-1b38fba59498",
  "d2122203-9a19-4aa3-9dbd-8b62011c836a",
];

/** Liga a nova exibição para todos, sem lista. Desligado durante o piloto. */
export const PILOTO_PARA_TODOS = false;

export function noPilotoDoResumo3C(
  ids: ReadonlyArray<string | null | undefined>,
  lista: readonly string[] = PILOTO_RESUMO_3C,
  paraTodos: boolean = PILOTO_PARA_TODOS,
): boolean {
  if (paraTodos) return true;
  return ids.some((id) => typeof id === "string" && lista.includes(id));
}
