import { redirect } from "next/navigation";

import { CabecalhoDaSubTela } from "@/components/settings/CabecalhoDaSubTela";
import { requireAuth, resolveActiveOrg } from "@/lib/auth/server";
import { ROLE_RANK } from "@/lib/auth/types";
import { traduzir } from "@/lib/i18n/dicionario";
import { TelefoniaClient } from "./_client";

export const dynamic = "force-dynamic";

/**
 * Configurações › Telefonia (fork, 8004): a conta API4COM da organização e o
 * ramal de cada usuário, que ligam o botão Ligar do negócio e da conversa.
 * Manager+ vê e edita (o token só é gravado, nunca devolvido). O token nunca volta para a tela.
 */
export default async function TelefoniaPage() {
  const user = await requireAuth();
  const activeOrg = await resolveActiveOrg(user);
  if (!activeOrg) redirect("/app");
  if (ROLE_RANK[activeOrg.role] < ROLE_RANK.manager) redirect("/403");
  const idioma = user.idioma;
  const podeEditar = ROLE_RANK[activeOrg.role] >= ROLE_RANK.manager;

  return (
    <div className="flex h-full flex-col gap-6 p-6">
      <CabecalhoDaSubTela titulo={traduzir("Telefonia (API4COM)", idioma)} idioma={idioma}>
        <p className="text-sm text-muted-foreground">
          {traduzir(
            "Com a conta API4COM da empresa e o ramal de cada vendedor, o botão Ligar aparece no negócio e na conversa, e cada ligação fica registrada no negócio com status, duração e gravação.",
            idioma,
          )}
        </p>
      </CabecalhoDaSubTela>
      <TelefoniaClient podeEditar={podeEditar} />
    </div>
  );
}
