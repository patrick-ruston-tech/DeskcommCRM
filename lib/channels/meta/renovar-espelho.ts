/**
 * Renova o espelho dos modelos de UMA conexão oficial, sob demanda.
 *
 * Existe por causa do cabeçalho de mídia (`midiaDoCabecalhoDoModelo`). O link de
 * exemplo que a plataforma devolve é assinado e vence em cerca de 30 dias, e o
 * espelho só era relido quando alguém clicava "Sincronizar com a Meta". Uma régua
 * com D3 de foto parava de mandar o D3, sem aviso, um mês depois da última
 * sincronização manual. Com isto, o worker que encontra o link vencido pede a
 * sincronização da conta, que é a mesma do botão (`syncTemplates`), e lê de novo.
 *
 * Só conexão OFICIAL direta, com conta (WABA) gravada: é a ela que o link da CDN
 * pertence. Conexão por parceiro tem o seu próprio espelho e responde `false`.
 *
 * Uma tentativa por conta a cada `INTERVALO_MS`, por processo. Um lote de 50
 * inscrições no mesmo D3 vencido gera UMA ida à plataforma, e não 50: os turnos que
 * chegam durante ou depois dela, dentro do intervalo, ESPERAM a mesma promessa e
 * recebem o mesmo desfecho, então também releem o espelho renovado. Responder
 * `false` a eles faria o D3 dos turnos simultâneos ser pulado. Falha (rede, token
 * vencido) responde `false`: o passo segue recusado com o motivo, como antes.
 * Nunca lança, nunca registra o token.
 */
import { createAdminClient } from "@/lib/supabase/admin";

import { CHANNEL_PROVIDER_META } from "@/lib/channels/capabilities";
import { resolveMetaCreds } from "./credentials";
import { syncTemplates } from "./template-sync";

export type RenovarEspelhoDosModelos = (alvo: {
  organizationId: string;
  channelSessionId: string;
}) => Promise<boolean>;

export const INTERVALO_MS = 10 * 60_000;

const ultimaTentativa = new Map<string, { em: number; desfecho: Promise<boolean> }>();

/** Para os testes: esquece as tentativas já feitas. */
export function esquecerTentativas(): void {
  ultimaTentativa.clear();
}

async function sincronizar(organizationId: string, wabaId: string, phoneNumberId: string): Promise<boolean> {
  try {
    const creds = await resolveMetaCreds(createAdminClient(), { organizationId, phoneNumberId });
    if (!creds) return false;
    await syncTemplates({ organizationId, wabaId, token: creds.token, graphVersion: creds.graphVersion });
    return true;
  } catch (err) {
    console.warn(
      `[renovar-espelho] sincronização dos modelos falhou (org ${organizationId}): ${
        err instanceof Error ? err.message.slice(0, 200) : "erro"
      }`,
    );
    return false;
  }
}

export const renovarEspelhoDosModelos: RenovarEspelhoDosModelos = async ({ organizationId, channelSessionId }) => {
  let wabaId: string | null;
  let phoneNumberId: string;
  try {
    const { data: sessao } = await createAdminClient()
      .from("channel_sessions")
      .select("meta_waba_id, meta_phone_number_id")
      .eq("organization_id", organizationId)
      .eq("id", channelSessionId)
      .eq("provider", CHANNEL_PROVIDER_META)
      .maybeSingle();
    wabaId = sessao?.meta_waba_id ?? null;
    phoneNumberId = sessao?.meta_phone_number_id ?? "";
  } catch {
    return false;
  }
  if (!wabaId) return false;

  const chave = `${organizationId}:${wabaId}`;
  const agora = Date.now();
  const anterior = ultimaTentativa.get(chave);
  if (anterior !== undefined && anterior.em + INTERVALO_MS > agora) return anterior.desfecho;
  const desfecho = sincronizar(organizationId, wabaId, phoneNumberId);
  ultimaTentativa.set(chave, { em: agora, desfecho });
  return desfecho;
};
