import type { EventHandler } from "@/lib/event-log/dispatcher";
import { createAdminClient } from "@/lib/supabase/admin";
import { moverLeadNoKommo } from "@/lib/webhooks/kommo";
import { CHAVE_DO_CONSUMIDOR_KOMMO_ETAPA, levarEtapaAoKommo } from "@/lib/webhooks/kommo-etapa";
import { decryptWebhookSecret } from "@/lib/webhooks/secrets";

/** Etapa do Manhattan → etapa do Kommo, para o lead que veio do Kommo (fork). */
export const kommoEtapaHandler: EventHandler = {
  key: CHAVE_DO_CONSUMIDOR_KOMMO_ETAPA,
  events: ["lead.stage_changed"],
  // Escreve no CRM de terceiro: em organização parada, não sai.
  naOrgParada: "pula",
  handle: (row) => {
    const admin = createAdminClient();
    return levarEtapaAoKommo(row, {
      admin,
      decifrar: (cifrado) => decryptWebhookSecret(admin, cifrado),
      mover: (args) => moverLeadNoKommo(args),
    });
  },
};
