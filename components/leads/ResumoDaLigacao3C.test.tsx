import { render } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { ResumoDaLigacao3C, resumoDaLigacao3C } from "@/components/leads/ResumoDaLigacao3C";

/**
 * O resumo da ligação do 3C mora no payload da anotação. As telas que liam só o
 * `reason` (painel do Inbox, linha do tempo do contato) mostravam o título e
 * escondiam o resumo; este é o ponto único de leitura.
 */
describe("ResumoDaLigacao3C", () => {
  const resumo = "Interesse: apartamento no litoral.\nBANT: entrada possível.\nObjeções: quer a tabela.\nPróximo passo: enviar tabela.";

  it("mostra o resumo inteiro, com as quebras de linha", () => {
    const { container } = render(<ResumoDaLigacao3C payload={{ resumo_da_ligacao: resumo }} />);
    const bloco = container.querySelector("[data-resumo-da-ligacao]");
    expect(bloco?.textContent).toBe(resumo);
    expect(bloco?.className).toContain("whitespace-pre-line");
    expect(container.querySelector("[data-transcricao-da-ligacao]")).toBeNull();
  });

  it("sem resumo (outra atividade ou payload redigido pela LGPD), não renderiza nada", () => {
    expect(render(<ResumoDaLigacao3C payload={{ redacted: true }} />).container.innerHTML).toBe("");
    expect(render(<ResumoDaLigacao3C payload={null} />).container.innerHTML).toBe("");
    expect(resumoDaLigacao3C({ resumo_da_ligacao: "   " })).toBeNull();
  });

  it("se a transcrição completa estiver no payload, vira um 'ver transcrição completa' expansível", () => {
    const { container } = render(
      <ResumoDaLigacao3C payload={{ resumo_da_ligacao: resumo, transcricao_da_ligacao: "SDR: Oi...\nLead: Oi." }} />,
    );
    const d = container.querySelector("details[data-transcricao-da-ligacao]");
    expect(d).not.toBeNull();
    expect(d?.querySelector("summary")?.textContent).toBe("ver transcrição completa");
  });
});
