/**
 * A DISPENSA da faixa de conexão caída (fork).
 *
 * A faixa vermelha é fixa no topo de toda tela de /app e, no celular, cobre
 * parte do Inbox enquanto uma conexão estiver fora do ar. Quem já sabe da
 * queda pode fechá-la, mas fechar nunca vale para sempre:
 *
 *   - a dispensa guarda a ASSINATURA das quedas ("sessão:status", ordenadas);
 *   - se o status de uma conexão mudar, ou outra conexão cair, a assinatura
 *     muda e a faixa volta sozinha;
 *   - fechada, a faixa vira um ponto vermelho discreto (o aviso não some).
 *
 * Mora no `localStorage` do navegador, por usuário e organização: é preferência
 * de tela, não dado do produto. Nenhuma tabela, nenhuma policy. Falha de acesso
 * ao armazenamento (aba privada, cota) = faixa aberta, como era antes.
 *
 * O alarme de saúde, os avisos da Central e o cron não passam por aqui.
 */
import type { ConexaoCaida } from "@/lib/channels/health";

const PREFIXO = "deskcomm:faixa-conexao-caida:dispensa";

export function chaveDaDispensa(userId: string, orgId: string): string {
  return `${PREFIXO}:${userId}:${orgId}`;
}

/** A assinatura das quedas de agora: muda quando o status muda ou outra cai. */
export function assinaturaDasQuedas(caidas: ReadonlyArray<Pick<ConexaoCaida, "id" | "status">>): string {
  return caidas
    .map((c) => `${c.id}:${c.status}`)
    .sort()
    .join("|");
}

/** A faixa está dispensada se a assinatura gravada é exatamente a de agora. */
export function faixaDispensada(
  caidas: ReadonlyArray<Pick<ConexaoCaida, "id" | "status">>,
  gravada: string | null,
): boolean {
  if (caidas.length === 0 || !gravada) return false;
  return gravada === assinaturaDasQuedas(caidas);
}

export function lerDispensa(chave: string): string | null {
  try {
    return window.localStorage.getItem(chave);
  } catch {
    return null;
  }
}

export function gravarDispensa(chave: string, assinatura: string | null): void {
  try {
    if (assinatura) window.localStorage.setItem(chave, assinatura);
    else window.localStorage.removeItem(chave);
  } catch {
    // Sem armazenamento a faixa só não lembra da dispensa: volta aberta.
  }
}
