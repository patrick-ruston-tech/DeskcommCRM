import { describe, expect, it } from "vitest";

import { filtroDoGeral, podarArquivoDeWebhooks } from "@/lib/channels/retencao-do-arquivo";

/**
 * O CORPO DAS LIGAÇÕES DO 3C FICA MAIS TEMPO — e SÓ o delas (fork Ruston,
 * 12/12/2026).
 *
 * O painel comercial lê as ligações (`3c.call-history-was-created`) do
 * `webhook_events_log`; com o corpo esvaziado em D+7 o histórico sumia em uma
 * semana. O conserto é uma EXCEÇÃO por `event_type` exato, e não o prazo geral:
 * o geral vale para WAHA/Meta e para `3c.campanha_fora_do_filtro` (lead de
 * outro cliente), e a cascata LGPD não limpa este arquivo — só a poda limpa.
 *
 * 18/12/2026 (decisão do Gabriel): a exceção passou a ser por PREFIXO `3c.` —
 * todo evento do 3C, inclusive `3c.campanha_fora_do_filtro` (campanha MANUAL) e
 * `3c.formato_nao_reconhecido`, guarda o corpo 90 dias. Os outros provedores
 * seguem os 7.
 *
 * O dublê aqui é uma tabela em memória que AVALIA os filtros (inclusive o `or`
 * do passo geral), para que o caso reprove se o UPDATE perder o filtro ou se o
 * `event_type` nulo cair fora do passo geral.
 */

const DIA = 86_400_000;
const LIGACAO = "3c.call-history-was-created";

interface Linha {
  id: string;
  event_type: string | null;
  received_at: string;
  archived_at: string | null;
  raw_body: string | null;
}

type Pred = (l: Linha) => boolean;

/** Uma condição simples do `or`/`and` do PostgREST, nas formas que a poda usa. */
function condicao(expr: string): Pred {
  if (expr === "event_type.is.null") return (l) => l.event_type === null;
  const notIn = /^event_type\.not\.in\.\((.*)\)$/.exec(expr);
  if (notIn) {
    const lista = (notIn[1] ?? "").split(",").map((v) => v.replace(/^"|"$/g, ""));
    return (l) => l.event_type !== null && !lista.includes(l.event_type);
  }
  const notLike = /^event_type\.not\.like\."([^"*]*)\*"$/.exec(expr);
  if (notLike) {
    const pre = notLike[1] ?? "";
    return (l) => l.event_type !== null && !l.event_type.startsWith(pre);
  }
  throw new Error(`condição não suportada pelo dublê: ${expr}`);
}

/** Separa por vírgula no nível de cima (fora de parênteses e aspas). */
function partes(expr: string): string[] {
  const out: string[] = [];
  let nivel = 0;
  let aspas = false;
  let atual = "";
  for (const ch of expr) {
    if (ch === '"') aspas = !aspas;
    if (!aspas && ch === "(") nivel++;
    if (!aspas && ch === ")") nivel--;
    if (!aspas && nivel === 0 && ch === ",") {
      out.push(atual);
      atual = "";
    } else atual += ch;
  }
  out.push(atual);
  return out;
}

function termo(expr: string): Pred {
  const e = /^and\((.*)\)$/.exec(expr);
  if (e) {
    const ps = partes(e[1] ?? "").map(termo);
    return (l) => ps.every((p) => p(l));
  }
  return condicao(expr);
}

function interpretaOr(expr: string): Pred {
  const ps = partes(expr).map(termo);
  return (l) => ps.some((p) => p(l));
}

function tabela(linhas: Linha[]) {
  const admin = {
    from() {
      const preds: Pred[] = [];
      let op: "select" | "update" | "delete" = "select";
      let valores: Partial<Linha> = {};
      let limite = Infinity;
      let ordem: keyof Linha = "received_at";
      const executa = () => {
        let alvo = linhas.filter((l) => preds.every((p) => p(l)));
        alvo = [...alvo].sort((a, b) => String(a[ordem]).localeCompare(String(b[ordem])));
        alvo = alvo.slice(0, limite);
        if (op === "update") for (const l of alvo) Object.assign(l, valores);
        if (op === "delete") for (const l of alvo) linhas.splice(linhas.indexOf(l), 1);
        return { data: alvo.map((l) => ({ ...l })), error: null };
      };
      const q: Record<string, unknown> = {
        select: () => q,
        update: (v: Partial<Linha>) => { op = "update"; valores = v; return q; },
        delete: () => { op = "delete"; return q; },
        is: (c: keyof Linha) => { preds.push((l) => l[c] === null); return q; },
        eq: (c: keyof Linha, v: unknown) => { preds.push((l) => l[c] === v); return q; },
        like: (c: keyof Linha, padrao: string) => {
          if (!/^[^%_]*%$/.test(padrao)) throw new Error(`like não suportado pelo dublê: ${padrao}`);
          const pre = padrao.slice(0, -1);
          preds.push((l) => typeof l[c] === "string" && (l[c] as string).startsWith(pre));
          return q;
        },
        lt: (c: keyof Linha, v: string) => { preds.push((l) => String(l[c]) < v); return q; },
        lte: (c: keyof Linha, v: string) => { preds.push((l) => String(l[c]) <= v); return q; },
        or: (expr: string) => { preds.push(interpretaOr(expr)); return q; },
        order: (c: keyof Linha) => { ordem = c; return q; },
        limit: (n: number) => { limite = n; return q; },
        then: (r: (v: unknown) => unknown) => Promise.resolve(executa()).then(r),
      };
      return q;
    },
  };
  return admin as never;
}

const haDias = (d: number) => new Date(Date.now() - d * DIA).toISOString();
const linha = (id: string, event_type: string | null, dias: number): Linha => ({
  id,
  event_type,
  received_at: haDias(dias),
  archived_at: null,
  raw_body: "{corpo}",
});

const OPCOES = {
  diasComCorpo: 7,
  diasParaApagar: 365,
  excecoes: [{ prefixo: "3c.", diasComCorpo: 90 }],
};

const corpoDe = (linhas: Linha[], id: string) => linhas.find((l) => l.id === id)?.raw_body;

describe("a exceção de TODO evento do 3C (prefixo `3c.`)", () => {
  it("(a) ligação do 3C com 10 dias MANTÉM o corpo", async () => {
    const linhas = [linha("lig10", LIGACAO, 10), linha("waha10", "waha.message", 10)];
    await podarArquivoDeWebhooks(tabela(linhas), OPCOES);
    expect(corpoDe(linhas, "lig10")).toBe("{corpo}");
    // Mesma idade, prazos diferentes: a de outro provedor segue o geral.
    expect(corpoDe(linhas, "waha10")).toBeNull();
  });

  it("(a') o UPDATE geral não leva a ligação que está ANTES do corte do lote", async () => {
    // A ligação (9 dias) é mais velha que a última linha do lote geral (8 dias):
    // o `lte(received_at, corte)` a alcançaria se o UPDATE não repetisse o filtro.
    const linhas = [linha("lig9", LIGACAO, 9), linha("waha8", "waha.message", 8)];
    await podarArquivoDeWebhooks(tabela(linhas), OPCOES);
    expect(corpoDe(linhas, "lig9")).toBe("{corpo}");
    expect(corpoDe(linhas, "waha8")).toBeNull();
  });

  it("(b) ligação do 3C com 91 dias PERDE o corpo", async () => {
    const linhas = [linha("lig91", LIGACAO, 91)];
    const r = await podarArquivoDeWebhooks(tabela(linhas), OPCOES);
    expect(corpoDe(linhas, "lig91")).toBeNull();
    expect(linhas[0]?.archived_at).toBeTypeOf("string");
    expect(r.esvaziadas).toBe(1);
  });

  it("(c) WAHA/outro provedor com 10 dias perde (prazo geral)", async () => {
    const linhas = [linha("waha", "waha.message", 10), linha("meta", "meta.messages", 10)];
    await podarArquivoDeWebhooks(tabela(linhas), OPCOES);
    expect(corpoDe(linhas, "waha")).toBeNull();
    expect(corpoDe(linhas, "meta")).toBeNull();
  });

  it("(d) `3c.campanha_fora_do_filtro` (MANUAL) e `3c.formato_nao_reconhecido` com 10 dias MANTÊM o corpo", async () => {
    const linhas = [
      linha("fora", "3c.campanha_fora_do_filtro", 10),
      linha("formato", "3c.formato_nao_reconhecido", 10),
      linha("waha", "waha.message", 10),
    ];
    await podarArquivoDeWebhooks(tabela(linhas), OPCOES);
    expect(corpoDe(linhas, "fora")).toBe("{corpo}");
    expect(corpoDe(linhas, "formato")).toBe("{corpo}");
    expect(corpoDe(linhas, "waha")).toBeNull();
  });

  it("(d') o prefixo é `3c.` com ponto: `3cx.algo` e `3c` sozinho seguem o geral", async () => {
    const linhas = [linha("x", "3cx.algo", 10), linha("so", "3c", 10), linha("fora91", "3c.campanha_fora_do_filtro", 91)];
    await podarArquivoDeWebhooks(tabela(linhas), OPCOES);
    expect(corpoDe(linhas, "x")).toBeNull();
    expect(corpoDe(linhas, "so")).toBeNull();
    expect(corpoDe(linhas, "fora91")).toBeNull();
  });

  it("(e) `event_type` nulo com 10 dias perde — o `not in` sozinho deixaria o nulo de fora", async () => {
    const linhas = [linha("nulo", null, 10)];
    await podarArquivoDeWebhooks(tabela(linhas), OPCOES);
    expect(corpoDe(linhas, "nulo")).toBeNull();
  });

  it("(f) idempotente: a segunda rodada não escreve nada", async () => {
    const linhas = [
      linha("lig91", LIGACAO, 91),
      linha("lig10", LIGACAO, 10),
      linha("waha", "waha.message", 10),
      linha("nulo", null, 10),
    ];
    const primeira = await podarArquivoDeWebhooks(tabela(linhas), OPCOES);
    expect(primeira.esvaziadas).toBe(3);
    const carimbos = linhas.map((l) => l.archived_at);
    const segunda = await podarArquivoDeWebhooks(tabela(linhas), OPCOES);
    expect(segunda).toEqual({ esvaziadas: 0, apagadas: 0, temMais: false });
    expect(linhas.map((l) => l.archived_at)).toEqual(carimbos);
    expect(corpoDe(linhas, "lig10")).toBe("{corpo}");
  });

  it("`temMais` acende se o lote da exceção encher, mesmo com o geral vazio", async () => {
    const linhas = [linha("l1", LIGACAO, 95), linha("l2", LIGACAO, 94), linha("l3", LIGACAO, 93)];
    const r = await podarArquivoDeWebhooks(tabela(linhas), { ...OPCOES, lote: 2 });
    expect(r).toMatchObject({ esvaziadas: 2, temMais: true });
  });

  it("o passo 2 (apagar a linha) não conhece exceção", async () => {
    const linhas = [linha("ligVelha", LIGACAO, 400), linha("wahaVelha", "waha.message", 400)];
    const r = await podarArquivoDeWebhooks(tabela(linhas), OPCOES);
    expect(r.apagadas).toBe(2);
    expect(linhas).toHaveLength(0);
  });
});

describe("o filtro do passo geral", () => {
  it("prefixo vira `not.like` entre aspas, com o nulo dentro", () => {
    expect(filtroDoGeral([{ prefixo: "3c.", diasComCorpo: 90 }])).toBe(
      'event_type.is.null,event_type.not.like."3c.*"',
    );
  });

  it("exato e prefixo juntos vão num `and(...)`", () => {
    expect(
      filtroDoGeral([
        { eventType: LIGACAO, diasComCorpo: 90 },
        { prefixo: "3c.", diasComCorpo: 90 },
      ]),
    ).toBe(`event_type.is.null,and(event_type.not.in.("${LIGACAO}"),event_type.not.like."3c.*")`);
  });

  it("sem exceção, sem filtro", () => {
    expect(filtroDoGeral([])).toBeNull();
  });

  it.each(["", "3c_", "3c%", "3c*", 'a"b', "a\\b"])("recusa prefixo com curinga ou aspas: %j", (p) => {
    expect(() => filtroDoGeral([{ prefixo: p, diasComCorpo: 90 }])).toThrow(/prefixo de retenção inválido/);
  });

  it("exato continua funcionando (molde de 12/12)", async () => {
    const linhas = [linha("lig10", LIGACAO, 10), linha("fora10", "3c.campanha_fora_do_filtro", 10)];
    await podarArquivoDeWebhooks(tabela(linhas), {
      ...OPCOES,
      excecoes: [{ eventType: LIGACAO, diasComCorpo: 90 }],
    });
    expect(corpoDe(linhas, "lig10")).toBe("{corpo}");
    expect(corpoDe(linhas, "fora10")).toBeNull();
  });
});
