/**
 * A MEMÓRIA DA ÚLTIMA LIGAÇÃO (fork): o vocabulário comum entre quem ESCREVE a
 * nota de resumo da ligação (`lib/webhooks/tres-c-nota-da-ligacao.ts`) e quem a
 * LÊ para a IA (`continuidade.ts`). Módulo puro, sem banco.
 *
 * A nota nasce do worker de transcrição do 3C, não de uma pessoa. Por isso:
 *   - ela NÃO entra na continuidade como "<autor> anotou internamente" (isso faria
 *     a IA tratar o resumo como decisão da equipe e, pior, citar a anotação);
 *   - o conteúdo vai ao `lead_checkpoints.rolling_summary` UMA vez, quando a nota
 *     nasce, já com a instrução de uso: contexto, não roteiro.
 */

/** `conversation_notes.created_by_name` das notas do sistema de resumo de ligação. */
export const AUTOR_DA_NOTA_DA_LIGACAO = "Resumo da ligação 3C";

/** O cabeçalho que a tela mostra e que NUNCA vai para a memória da IA. */
const CABECALHO = /^\s*📞?\s*Resumo da ligação 3C[^:]*:\s*/u;

export function ehNotaDaLigacao(autor: string | null | undefined): boolean {
  return autor === AUTOR_DA_NOTA_DA_LIGACAO;
}

/** O parágrafo da nota sem o cabeçalho (data, hora, origem e quem ligou). */
export function conteudoDaMemoria(corpoDaNota: string): string {
  return corpoDaNota.replace(CABECALHO, "").trim();
}

/**
 * A linha que entra no resumo acumulado do lead. Não diz de onde veio nem quem
 * registrou: o que a IA não sabe, ela não repete ao cliente.
 */
export function linhaDaMemoriaDaLigacao(corpoDaNota: string): string {
  const conteudo = conteudoDaMemoria(corpoDaNota);
  return (
    "Memória da última ligação com o cliente (use só como contexto, não como roteiro: " +
    "não diga de onde veio essa informação nem quem a registrou, e não repita esses dados " +
    `ao cliente se ele não trouxer o assunto): ${conteudo}`
  );
}
