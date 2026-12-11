/**
 * A DISPENSA da faixa de conexão caída (fork).
 *
 * A faixa vermelha é fixa no topo de toda tela de /app e, no celular, cobre
 * parte do Inbox enquanto uma conexão estiver fora do ar. Quem já sabe da
 * queda pode fechá-la, mas fechar nunca vale para sempre:
 *
 *   - a dispensa guarda a ASSINATURA das quedas ("sessão:status", ordenadas);
 *   - se o status de uma conexão mudar, ou outra conexão cair, a assinatura
 *     muda, a dispensa é apagada e a faixa volta sozinha;
 *   - a dispensa VENCE em 24 h: uma queda que voltou e caiu de novo com a
 *     pessoa fora do app tem a mesma assinatura, e sem prazo ficaria escondida
 *     para sempre (o defeito que a faixa existe para evitar);
 *   - fechada, a faixa vira uma barra vermelha fina (o aviso não some).
 *
 * Mora no `localStorage` do navegador, por usuário e organização: é preferência
 * de tela, não dado do produto. Nenhuma tabela, nenhuma policy. Falha de acesso
 * ao armazenamento (aba privada, cota) = faixa aberta, como era antes.
 *
 * O alarme de saúde, os avisos da Central e o cron não passam por aqui.
 */
import type { ConexaoCaida } from "@/lib/channels/health";

const PREFIXO = "deskcomm:faixa-conexao-caida:dispensa";

/** Quanto uma dispensa vale, mesmo com a mesma queda. */
export const VALIDADE_DA_DISPENSA_MS = 24 * 60 * 60 * 1000;

export interface Dispensa {
  assinatura: string;
  /** Epoch em ms de quando foi dispensada. */
  em: number;
}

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

/** A dispensa ainda vale para as quedas de agora (mesma assinatura, dentro do prazo)? */
export function faixaDispensada(
  caidas: ReadonlyArray<Pick<ConexaoCaida, "id" | "status">>,
  dispensa: Dispensa | null,
  agora: number = Date.now(),
): boolean {
  if (caidas.length === 0 || !dispensa) return false;
  if (agora - dispensa.em >= VALIDADE_DA_DISPENSA_MS) return false;
  return dispensa.assinatura === assinaturaDasQuedas(caidas);
}

export function lerDispensa(chave: string): Dispensa | null {
  try {
    const bruto = window.localStorage.getItem(chave);
    if (!bruto) return null;
    const lido = JSON.parse(bruto) as Partial<Dispensa>;
    if (typeof lido.assinatura !== "string" || typeof lido.em !== "number") return null;
    return { assinatura: lido.assinatura, em: lido.em };
  } catch {
    return null;
  }
}

export function gravarDispensa(chave: string, dispensa: Dispensa | null): void {
  try {
    if (dispensa) window.localStorage.setItem(chave, JSON.stringify(dispensa));
    else window.localStorage.removeItem(chave);
  } catch {
    // Sem armazenamento a faixa só não lembra da dispensa: volta aberta.
  }
}
