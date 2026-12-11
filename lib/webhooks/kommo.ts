/**
 * Webhook do Kommo na captação de leads (fork, migration 8003).
 *
 * O Kommo (Configurações › Integrações › Webhooks, ou a ação "Enviar webhook"
 * do Digital Pipeline) avisa que um lead foi criado ou mudou de etapa, mas
 * manda SÓ os ids, em `application/x-www-form-urlencoded`:
 *
 *   leads[add][0][id]=123&leads[add][0][pipeline_id]=9&account[subdomain]=hair
 *   leads[status][0][id]=123&leads[status][0][status_id]=55&...
 *
 * Nome, telefone e e-mail moram no CONTATO do lead, atrás da API v4 do Kommo.
 * Por isso a captação busca o lead (`with=contacts`) e o contato principal com
 * o token de longa duração da conta, guardado cifrado na fonte
 * (`webhook_sources.kommo_token_encrypted`), e devolve um envio PLANO
 * (`nome`, `telefone`, `email`, `external_id`, `utm_*`) que segue o caminho de
 * sempre da rota `webhooks/in/[token]`: deduplicação por telefone e e-mail,
 * funil e etapa da fonte, IA só se a fonte autorizar.
 *
 * Tudo aqui é puro ou recebe o `fetch` por parâmetro, para o teste não sair
 * para a rede.
 */

/** Teto de leads por aviso. O Kommo agrupa eventos; acima disso é configuração errada. */
export const MAX_LEADS_POR_AVISO_DO_KOMMO = 20;

const TEMPO_MAXIMO_DA_BUSCA_MS = 4000;

const SUBDOMINIO_VALIDO = /^[a-z0-9][a-z0-9-]{0,62}$/;

export interface AvisoDoKommo {
  subdominio: string | null;
  leadIds: string[];
}

/** O corpo é um aviso de webhook do Kommo (forma estrita: `leads[<evento>][N][id]`). */
export function isKommoPayload(payload: Record<string, unknown>): boolean {
  return Object.keys(payload).some((k) => /^leads\[[a-z_]+\]\[\d+\]\[id\]$/.test(k));
}

/** Os ids dos leads do aviso, sem repetição, na ordem em que chegaram. */
export function lerAvisoDoKommo(payload: Record<string, unknown>): AvisoDoKommo {
  const ids: string[] = [];
  for (const [chave, valor] of Object.entries(payload)) {
    if (!/^leads\[[a-z_]+\]\[\d+\]\[id\]$/.test(chave)) continue;
    const id = typeof valor === "string" || typeof valor === "number" ? String(valor).trim() : "";
    if (/^\d{1,20}$/.test(id) && !ids.includes(id)) ids.push(id);
  }
  const sub = payload["account[subdomain]"];
  const subdominio = typeof sub === "string" && SUBDOMINIO_VALIDO.test(sub.trim().toLowerCase())
    ? sub.trim().toLowerCase()
    : null;
  return { subdominio, leadIds: ids };
}

/** Normaliza o que a pessoa colou na tela: "hair", "hair.kommo.com" ou a URL inteira. */
export function normalizarSubdominioDoKommo(entrada: string): string | null {
  let s = entrada.trim().toLowerCase();
  s = s.replace(/^https?:\/\//, "").replace(/\/.*$/, "");
  s = s.replace(/\.kommo\.com$/, "");
  return SUBDOMINIO_VALIDO.test(s) ? s : null;
}

export type MotivoDaFalhaNoKommo =
  | "token_recusado"
  | "lead_nao_encontrado"
  | "sem_contato"
  | "erro_do_kommo"
  | "tempo_esgotado";

export type BuscaNoKommo =
  | { ok: true; envio: Record<string, string>; funil: string | null }
  | { ok: false; motivo: MotivoDaFalhaNoKommo; status?: number };

interface CampoDoKommo {
  field_code?: string | null;
  field_name?: string | null;
  values?: Array<{ value?: unknown }> | null;
}

function primeiroValor(campos: CampoDoKommo[] | null | undefined, codigo: string): string | null {
  for (const campo of campos ?? []) {
    if ((campo.field_code ?? "").toUpperCase() !== codigo) continue;
    for (const v of campo.values ?? []) {
      const s = typeof v.value === "string" ? v.value.trim() : typeof v.value === "number" ? String(v.value) : "";
      if (s) return s;
    }
  }
  return null;
}

type Fetch = typeof fetch;

async function getDoKommo(
  fetchImpl: Fetch,
  subdominio: string,
  token: string,
  caminho: string,
): Promise<{ ok: true; corpo: Record<string, unknown> } | { ok: false; motivo: MotivoDaFalhaNoKommo; status?: number }> {
  let res: Response;
  try {
    res = await fetchImpl(`https://${subdominio}.kommo.com${caminho}`, {
      method: "GET",
      headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
      signal: AbortSignal.timeout(TEMPO_MAXIMO_DA_BUSCA_MS),
      cache: "no-store",
    });
  } catch (e) {
    const nome = (e as { name?: string } | null)?.name;
    return { ok: false, motivo: nome === "TimeoutError" || nome === "AbortError" ? "tempo_esgotado" : "erro_do_kommo" };
  }
  if (res.status === 401 || res.status === 403) return { ok: false, motivo: "token_recusado", status: res.status };
  // O Kommo responde 204 (sem corpo) para id que não existe.
  if (res.status === 204 || res.status === 404) return { ok: false, motivo: "lead_nao_encontrado", status: res.status };
  if (!res.ok) return { ok: false, motivo: "erro_do_kommo", status: res.status };
  try {
    return { ok: true, corpo: (await res.json()) as Record<string, unknown> };
  } catch {
    return { ok: false, motivo: "erro_do_kommo", status: res.status };
  }
}

/**
 * Busca o lead e o contato principal no Kommo e monta o envio plano da captação.
 *
 * `external_id` = `kommo:<subdomínio>:<id do lead>`: o reenvio do Kommo (que
 * repete o aviso quando a resposta demora) e o mesmo lead entrando em outra
 * etapa caem no MESMO card, pelo índice único da captação.
 */
export async function buscarLeadNoKommo(args: {
  subdominio: string;
  token: string;
  leadId: string;
  fetchImpl?: Fetch;
}): Promise<BuscaNoKommo> {
  const fetchImpl = args.fetchImpl ?? fetch;
  const lead = await getDoKommo(fetchImpl, args.subdominio, args.token, `/api/v4/leads/${args.leadId}?with=contacts`);
  if (!lead.ok) return lead;

  const embutidos = (lead.corpo._embedded ?? {}) as { contacts?: Array<{ id?: unknown; is_main?: boolean }> };
  const contatos = embutidos.contacts ?? [];
  const principal = contatos.find((c) => c.is_main) ?? contatos[0];
  const contatoId = principal && (typeof principal.id === "number" || typeof principal.id === "string")
    ? String(principal.id)
    : null;
  if (!contatoId || !/^\d{1,20}$/.test(contatoId)) return { ok: false, motivo: "sem_contato" };

  const contato = await getDoKommo(fetchImpl, args.subdominio, args.token, `/api/v4/contacts/${contatoId}`);
  if (!contato.ok) return contato.motivo === "lead_nao_encontrado" ? { ok: false, motivo: "sem_contato" } : contato;

  const c = contato.corpo as {
    name?: string | null;
    first_name?: string | null;
    last_name?: string | null;
    custom_fields_values?: CampoDoKommo[] | null;
  };
  const nome =
    (typeof c.name === "string" && c.name.trim()) ||
    [c.first_name, c.last_name].filter((p) => typeof p === "string" && p.trim()).join(" ").trim() ||
    null;
  const telefone = primeiroValor(c.custom_fields_values, "PHONE");
  const email = primeiroValor(c.custom_fields_values, "EMAIL");

  const envio: Record<string, string> = {
    external_id: `kommo:${args.subdominio}:${args.leadId}`,
    kommo_lead_id: args.leadId,
  };
  if (nome) envio.nome = nome;
  if (telefone) envio.telefone = telefone;
  if (email) envio.email = email;

  // A campanha que o Kommo gravou no lead (o Lead Ads da Meta preenche os UTM).
  const camposDoLead = (lead.corpo.custom_fields_values ?? null) as CampoDoKommo[] | null;
  for (const codigo of ["UTM_SOURCE", "UTM_MEDIUM", "UTM_CAMPAIGN", "UTM_CONTENT", "UTM_TERM"]) {
    const v = primeiroValor(camposDoLead, codigo);
    if (v) envio[codigo.toLowerCase()] = v;
  }
  envio.utm_source ??= "kommo";
  envio.utm_medium ??= "lead_ads";
  const funil =
    typeof lead.corpo.pipeline_id === "number" || typeof lead.corpo.pipeline_id === "string"
      ? String(lead.corpo.pipeline_id)
      : null;
  return { ok: true, envio, funil };
}

/** Os funis do Kommo aceitos pela fonte (`field_map.kommo_funis`); `null` = sem filtro. */
export function funisDoKommoDoFieldMap(fieldMap: unknown): string[] | null {
  const lista = (fieldMap as { kommo_funis?: unknown } | null)?.kommo_funis;
  if (!Array.isArray(lista)) return null;
  const limpos = lista.map((v) => String(v).trim()).filter((v) => /^\d{1,20}$/.test(v));
  return limpos.length > 0 ? limpos : null;
}

export interface EtapaNoKommo {
  pipeline_id: number;
  status_id: number;
}

/** A etapa do Kommo mapeada para uma etapa do Manhattan (`field_map.kommo_etapas`). */
export function etapaNoKommoDoFieldMap(fieldMap: unknown, etapaDoManhattan: string): EtapaNoKommo | null {
  const mapa = (fieldMap as { kommo_etapas?: unknown } | null)?.kommo_etapas;
  if (!mapa || typeof mapa !== "object" || Array.isArray(mapa)) return null;
  const alvo = (mapa as Record<string, unknown>)[etapaDoManhattan] as Partial<EtapaNoKommo> | undefined;
  if (!alvo || typeof alvo !== "object") return null;
  const p = Number(alvo.pipeline_id);
  const s = Number(alvo.status_id);
  return Number.isInteger(p) && p > 0 && Number.isInteger(s) && s > 0 ? { pipeline_id: p, status_id: s } : null;
}

/** O id do lead no Kommo a partir do `external_id` da captação (`kommo:<sub>:<id>`). */
export function leadDoKommoNoExternalId(
  externalId: string | null | undefined,
): { subdominio: string; leadId: string } | null {
  const m = /^kommo:([a-z0-9][a-z0-9-]{0,62}):(\d{1,20})$/.exec(externalId ?? "");
  return m ? { subdominio: m[1]!, leadId: m[2]! } : null;
}

/** Move UM lead para outra etapa no Kommo (`PATCH /api/v4/leads/{id}`). Só etapa e funil. */
export async function moverLeadNoKommo(args: {
  subdominio: string;
  token: string;
  leadId: string;
  etapa: EtapaNoKommo;
  fetchImpl?: Fetch;
}): Promise<{ ok: true } | { ok: false; motivo: MotivoDaFalhaNoKommo; status?: number }> {
  const fetchImpl = args.fetchImpl ?? fetch;
  let res: Response;
  try {
    res = await fetchImpl(`https://${args.subdominio}.kommo.com/api/v4/leads/${args.leadId}`, {
      method: "PATCH",
      headers: {
        Authorization: `Bearer ${args.token}`,
        Accept: "application/json",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ pipeline_id: args.etapa.pipeline_id, status_id: args.etapa.status_id }),
      signal: AbortSignal.timeout(TEMPO_MAXIMO_DA_BUSCA_MS),
      cache: "no-store",
    });
  } catch (e) {
    const nome = (e as { name?: string } | null)?.name;
    return { ok: false, motivo: nome === "TimeoutError" || nome === "AbortError" ? "tempo_esgotado" : "erro_do_kommo" };
  }
  if (res.status === 401 || res.status === 403) return { ok: false, motivo: "token_recusado", status: res.status };
  if (res.status === 204 || res.status === 404) return { ok: false, motivo: "lead_nao_encontrado", status: res.status };
  if (!res.ok) return { ok: false, motivo: "erro_do_kommo", status: res.status };
  return { ok: true };
}

/** Confere token × subdomínio na hora de salvar (GET /api/v4/account). */
export async function conferirTokenDoKommo(args: {
  subdominio: string;
  token: string;
  fetchImpl?: Fetch;
}): Promise<{ ok: true } | { ok: false; motivo: MotivoDaFalhaNoKommo; status?: number }> {
  const r = await getDoKommo(args.fetchImpl ?? fetch, args.subdominio, args.token, "/api/v4/account");
  if (!r.ok) return r;
  const sub = typeof r.corpo.subdomain === "string" ? r.corpo.subdomain.toLowerCase() : null;
  if (sub && sub !== args.subdominio) return { ok: false, motivo: "token_recusado" };
  return { ok: true };
}
