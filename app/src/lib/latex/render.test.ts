import { describe, expect, it } from "vitest";
import { findImage, isLatex, joinSources, maskLiterals, renderLatexUnsafe, type LatexSources } from "./render";
import { PageDrawer, PageInputs } from "./watch";

/** A made-up notebook: path -> text. */
function notebook(files: Record<string, string>): LatexSources & { reads: string[] } {
  const reads: string[] = [];
  return {
    reads,
    read: async (p) => {
      reads.push(p);
      return files[p] ?? null;
    },
    exists: (p) => p in files,
    imageUrl: (p) => `vault://localhost/${p}`,
  };
}

const paper = String.raw`\documentclass{amsart}
\usepackage{amsthm,toymacros}
\newtheorem{theorem}{Theorem}[section]
\title{Heat flow on a toy surface}
\begin{document}
\maketitle
\section{Introduction}\label{sec:intro}
% \input{sections/old}
\input{sections/main}
By Theorem~\ref{thm:main} and \cite{evans}, see Section~\ref{sec:intro}.
\includegraphics[width=0.5\textwidth]{figures/flow}
\bibliographystyle{plain}
\bibliography{refs}
\end{document}
`;

const files = {
  "Papers/heat.tex": paper,
  "Papers/sections/main.tex": String.raw`\begin{theorem}[Convergence]\label{thm:main}
If $M$ is compact, then $u(t) \to \bar u$ in $\R$.
\end{theorem}
\begin{proof}Multiply by $u$.\end{proof}`,
  "Papers/sections/old.tex": "OLD TEXT",
  "Papers/toymacros.sty": String.raw`\ProvidesPackage{toymacros}
\newcommand{\R}{\mathbb{R}}
\def\@internal{x}`,
  "Papers/heat.bbl": String.raw`\begin{thebibliography}{1}
\bibitem{evans} A. N. Author, \emph{Toy equations}, 2010.
\end{thebibliography}`,
  "Papers/figures/flow.png": "",
};

describe("LaTeX files", () => {
  it("knows .tex files", () => {
    expect(isLatex("a/Paper.TEX")).toBe(true);
    expect(isLatex("a/notes.tmd")).toBe(false);
    expect(isLatex("tex")).toBe(false);
  });

  it("draws a paper: title, numbered sections and theorems, references, proof", async () => {
    const page = await renderLatexUnsafe("Papers/heat.tex", notebook(files));
    expect(page.title).toBe("Heat flow on a toy surface");
    expect(page.html).toContain('<span class="secnum">1</span>Introduction');
    expect(page.html).toContain("Theorem 1.1");
    expect(page.html).toMatch(/<a class="ref" href="#[^"]+" data-label="thm:main">1\.1<\/a>/);
    expect(page.html).toContain('class="proof"');
    expect(page.html).toContain('class="katex"');
    expect(page.warnings).toEqual([]);
  });

  it("puts \\input files and the author's .sty in place, not commented-out ones", async () => {
    const nb = notebook(files);
    const page = await renderLatexUnsafe("Papers/heat.tex", nb);
    expect(page.files).toEqual(["Papers/heat.tex", "Papers/sections/main.tex", "Papers/toymacros.sty", "Papers/heat.bbl"]);
    expect(page.html).not.toContain("OLD TEXT");
    // \R from the .sty reached KaTeX: no red error box.
    expect(page.html).not.toContain("math-error");
    expect(page.html).not.toContain("ProvidesPackage");
  });

  it("puts the .bbl in place of \\bibliography", async () => {
    const page = await renderLatexUnsafe("Papers/heat.tex", notebook(files));
    expect(page.html).toContain('class="bibliography"');
    expect(page.html).toMatch(/<span class="cite">\[<a href="#[^"]+">1<\/a>\]<\/span>/);
  });

  it("shows images of the notebook, found without their extension", async () => {
    const page = await renderLatexUnsafe("Papers/heat.tex", notebook(files));
    expect(page.html).toContain('src="vault://localhost/Papers/figures/flow.png"');
    expect(page.html).toContain('style="width:50%"');
    expect(findImage("Papers", "figures/flow.pdf", (p) => p in files)).toBe("Papers/figures/flow.png");
    expect(findImage("Papers", "../../outside", () => true)).toBeNull();
  });

  it("does not \\input in a loop, and says which files are missing", async () => {
    const nb = notebook({ "a.tex": String.raw`\input{b}\input{gone}`, "b.tex": String.raw`B\input{a}` });
    const joined = await joinSources("a.tex", nb);
    expect(joined.text).toBe("B");
    expect(joined.warnings.some((w) => w.includes('"gone"'))).toBe(true);
    expect(joined.warnings.some((w) => w.includes("loops"))).toBe(true);
  });

  it("keeps \\input inside the notebook", async () => {
    const joined = await joinSources("a/main.tex", notebook({ "a/main.tex": String.raw`\input{../../x}`, x: "X" }));
    expect(joined.text).toBe("");
  });

  it("does not take \\includegraphics for \\include", async () => {
    const joined = await joinSources("m.tex", notebook({ "m.tex": String.raw`\includegraphics{p}` }));
    expect(joined.text).toBe(String.raw`\includegraphics{p}`);
    expect(joined.warnings).toEqual([]);
  });
});

describe("literal LaTeX", () => {
  const verbatim = String.raw`Write \verb|\input{chapter}| or \lstinline[language=TeX]{\include{chapter}}.
\begin{verbatim}
\input{chapter}
\usepackage{toymacros}
\bibliography{refs}
\end{verbatim}
`;

  it("leaves \\verb and verbatim examples byte for byte, and reads no file for them", async () => {
    const nb = notebook({ "m.tex": verbatim, "chapter.tex": "CHAPTER", "toymacros.sty": "STY", "m.bbl": "BBL" });
    const joined = await joinSources("m.tex", nb);
    expect(joined.text).toBe(verbatim);
    expect(joined.warnings).toEqual([]);
    expect(nb.reads).toEqual(["m.tex"]);
  });

  it("does not drop an example whose file is missing", async () => {
    const joined = await joinSources("m.tex", notebook({ "m.tex": verbatim }));
    expect(joined.text).toBe(verbatim);
    expect(joined.warnings).toEqual([]);
  });

  it("masks comments, \\verb and verbatim, keeping offsets and newlines", () => {
    const src = "a % \\input{x}\n\\verb+\\input{y}+ b \\% c\n\\begin{comment}\n\\input{z}\n\\end{comment}d";
    const masked = maskLiterals(src);
    expect(masked.length).toBe(src.length);
    expect(masked.split("\n").length).toBe(src.split("\n").length);
    expect(masked).not.toContain("input");
    expect(masked).toContain("b \\% c");
    expect(masked.endsWith("d")).toBe(true);
  });
});

describe("redrawing after changes on disk", () => {
  async function drawn(files: Record<string, string>) {
    const rec = new PageInputs();
    await renderLatexUnsafe("Papers/heat.tex", rec.record(notebook(files)));
    return rec;
  }

  it("keeps the page when an unrelated file changes", async () => {
    const rec = await drawn(files);
    expect(await rec.stale(notebook({ ...files, "Attachments/photo.png": "", "Other note.tmd": "x" }))).toBe(false);
  });

  it("draws again when a file it read changes", async () => {
    const rec = await drawn(files);
    expect(await rec.stale(notebook({ ...files, "Papers/sections/main.tex": "changed" }))).toBe(true);
  });

  it("draws again when a missing \\input file appears", async () => {
    const without = { ...files } as Record<string, string>;
    delete without["Papers/sections/main.tex"];
    const rec = await drawn(without);
    expect(await rec.stale(notebook(without))).toBe(false);
    expect(await rec.stale(notebook(files))).toBe(true);
  });

  it("draws again when an image it shows changes", async () => {
    const rec = await drawn(files);
    const nb = notebook(files);
    expect(await rec.stale({ ...nb, imageUrl: (p) => `vault://localhost/${p}?v=2` })).toBe(true);
  });
});

describe("more pieces", () => {
  it("puts only a subfile's body in place", async () => {
    const nb = notebook({
      "main.tex": String.raw`\begin{document}Before. \subfile{child} After.\end{document}`,
      "child.tex": String.raw`\documentclass[main]{subfiles}\begin{document}Child.\end{document}`,
    });
    const page = await renderLatexUnsafe("main.tex", nb);
    expect(page.html).toContain("Child.");
    expect(page.html).toContain("After.");
  });

  it("lists unknown commands among the warnings", async () => {
    const page = await renderLatexUnsafe("m.tex", notebook({ "m.tex": String.raw`\toyunknown{visible}` }));
    expect(page.warnings.some((w) => w.includes("\\toyunknown"))).toBe(true);
  });

  it("reads the .bbl when the only thebibliography is commented out", async () => {
    const nb = notebook({
      "m.tex": "% \\begin{thebibliography}{1}\n\\cite{a}\\bibliography{refs}",
      "m.bbl": String.raw`\begin{thebibliography}{1}\bibitem{a} A. Author.\end{thebibliography}`,
    });
    const page = await renderLatexUnsafe("m.tex", nb);
    expect(page.files).toContain("m.bbl");
    expect(page.html).toContain("A. Author.");
  });
});

describe("a change while the page is being drawn", () => {
  it("is checked once the page is shown, and draws it again", async () => {
    const disk: Record<string, string> = { "m.tex": String.raw`\input{a}\input{b}`, "a.tex": "OLD", "b.tex": "B" };
    let release!: () => void;
    const paused = new Promise<void>((r) => (release = r));
    let pause = true;
    const sources = (): LatexSources => ({
      read: async (p) => {
        if (p === "b.tex" && pause) {
          pause = false;
          await paused;
        }
        return disk[p] ?? null;
      },
      exists: (p) => p in disk,
      imageUrl: (p) => p,
    });
    const shown: string[] = [];
    const drawer = new PageDrawer(renderLatexUnsafe, sources, (page) => page && shown.push(page.html));
    const first = drawer.draw("m.tex");
    await new Promise((r) => setTimeout(r, 0));
    // a.tex was read; b.tex is still being read when a.tex changes.
    disk["a.tex"] = "NEW";
    await drawer.changed();
    release();
    await first;
    expect(shown.length).toBe(2);
    expect(shown[0]).toContain("OLD");
    expect(shown[1]).toContain("NEW");
  });
});
