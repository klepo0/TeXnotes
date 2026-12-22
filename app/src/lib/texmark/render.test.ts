import { describe, expect, it } from "vitest";
import { renderUnsafe, texmarkLayout } from "../markdown";
import { collectMacros, parseOpening, refText } from "./render";
import texmark from "./vendor/texmark.mjs";

const tmd = (src: string) => renderUnsafe(src, { links: null, sourcePath: "paper.tmd", properties: true });
const md = (src: string) => renderUnsafe(src, { links: null, sourcePath: "note.md", properties: true });
/** The HTML without KaTeX's markup: each formula as [tex]. */
const plain = (html: string) =>
  html.replace(/<span class="katex(?:-display)?">[\s\S]*?<annotation encoding="application\/x-tex">([\s\S]*?)<\/annotation>[\s\S]*?<\/span><\/span><\/span>(?:<\/span>)*/g, "[$1]");

describe("maths", () => {
  it("draws $...$ and \\(...\\) with KaTeX, by TeXmark's dollar rule", () => {
    const html = md("Let $x^2$ and \\(y\\) be. It costs $5 and $6.\n");
    expect(html.match(/class="katex"/g)?.length).toBe(2);
    expect(html).toContain("It costs $5 and $6.");
  });

  it("keeps Markdown marks inside maths as TeX", () => {
    const html = md("$a_1 * b_2 * c$\n");
    expect(html).not.toContain("<em>");
    expect(html).toContain("a_1 * b_2 * c");
  });

  it("numbers labelled $$ blocks and equation rows, as the PDF does", () => {
    const src = [
      "$$ a = b $$ {#eq:one}",
      "",
      "$$",
      "c = d",
      "$$",
      "",
      "\\begin{align}",
      "x &= 1 \\label{eq:x} \\\\",
      "y &= 2 \\nonumber \\\\",
      "z &= 3",
      "\\end{align}",
      "",
      "See @eq:one, \\eqref{eq:x} and \\ref{eq:x}.",
    ].join("\n");
    const html = md(src);
    expect(html).toContain("\\tag{1}");
    expect(html).toContain("\\tag{2}");
    expect(html).toContain("\\tag{3}");
    expect(html).not.toContain("\\tag{4}");
    expect(html).toContain(">Equation (1)</a>");
    expect(html).toContain(">(2)</a>");
    expect(html).toContain(">2</a>");
    expect(html).not.toContain("\\label");
  });

  it("uses the note's \\newcommand and \\DeclareMathOperator, and hides their lines", () => {
    const src = "\\newcommand{\\R}{\\mathbb{R}}\n\\DeclareMathOperator{\\vol}{vol}\n\\newcommand{\\pair}[2]{\\langle #1, #2 \\rangle}\n\n$\\vol \\R \\pair{a}{b}$\n";
    const html = md(src);
    expect(html).not.toContain("newcommand");
    expect(html).not.toContain("katex-error");
    expect(html).toContain("mathbb");
    expect(collectMacros(src)).toEqual({ "\\R": "\\mathbb{R}", "\\vol": "\\operatorname{vol}", "\\pair": "\\langle #1, #2 \\rangle" });
  });

  it("shows a TeX error in the formula's place instead of failing", () => {
    expect(md("$\\frac{a$\n")).toContain("katex-error");
  });
});

describe("theorem blocks", () => {
  const src = [
    "# Intro {#sec:intro}",
    "",
    "::: theorem [Main] {#thm:main}",
    "If $x$ then $y$.",
    ":::",
    "",
    "::: proof",
    "Clear from @sec:intro.",
    ":::",
    "",
    "::: lem",
    "Small. \\label{lem:small}",
    ":::",
    "",
    "::: remark*",
    "Unnumbered.",
    ":::",
    "",
    "# Next {-}",
    "",
    "\\begin{definition}[Word]\\label{def:w}",
    "A *word*.",
    "\\end{definition}",
    "",
    "By @thm:main and [@lem:small; @def:w].",
  ].join("\n");

  it("numbers kinds on one counter within the section, as texmark.js declares them", () => {
    const html = tmd(src);
    expect(html).toContain('<span class="tmd-head">Theorem 1.1 (Main).</span>');
    expect(html).toContain('<span class="tmd-head">Lemma 1.2.</span>');
    expect(html).toContain('<span class="tmd-head">Remark.</span>');
    expect(html).toContain('<span class="tmd-head">Proof.</span>');
    // An unnumbered section does not start a new number.
    expect(html).toContain('<span class="tmd-head">Definition 1.3 (Word).</span>');
    expect(html).toContain(">Theorem 1.1</a> and <a");
    expect(html).toContain(">Lemma 1.2</a>; <a");
    expect(html).toContain(">Definition 1.3</a>");
    expect(html).toContain(">Section 1</a>");
  });

  it("puts plain kinds in italics, others upright", () => {
    const html = tmd(src);
    expect(html).toContain('class="tmd-thm tmd-plain tmd-kind-theorem"');
    expect(html).toContain('class="tmd-thm tmd-definition tmd-kind-definition"');
    expect(html).toContain('class="tmd-thm tmd-remark tmd-kind-remark"');
  });

  it("counts through the note in Markdown notes, which have no section numbers", () => {
    expect(md("::: lemma\nA.\n:::\n\n::: theorem\nB.\n:::\n")).toMatch(/Lemma 1\.[\s\S]*Theorem 2\./);
  });

  it("numbers globally with numbering: global", () => {
    const html = tmd(`---\nnumbering: global\n---\n${src}`);
    expect(html).toContain("Theorem 1 (Main).");
    expect(html).toContain("Lemma 2.");
  });

  it("reads the openings TeXmark allows", () => {
    expect(parseOpening("::: theorem [A title] {#thm:a}")).toEqual({ name: "theorem", title: "A title", label: "thm:a", fence: true });
    expect(parseOpening("::: {#thm:b .lemma}")).toEqual({ name: "lemma", title: null, label: "thm:b", fence: true });
    expect(parseOpening("::: center")).toEqual({ name: "center", title: null, label: null, fence: true });
    expect(parseOpening("\\begin{prop}[X]")).toEqual({ name: "prop", title: "X", label: null, fence: false });
    expect(parseOpening("\\begin{tikzpicture}")).toBeNull();
  });

  it("nests blocks", () => {
    const html = tmd("::: theorem\nOuter.\n\n::: proof\nInner.\n:::\n\nAfter.\n:::\n");
    expect(html.indexOf("Inner.")).toBeLessThan(html.indexOf("After."));
    expect(html.match(/<\/div>/g)?.length).toBe(2);
  });
});

describe("sections, references and the rest", () => {
  it("numbers sections in .tmd notes only", () => {
    expect(tmd("# A\n## B\n# C\n")).toMatch(/<h1><span class="tmd-secnum">1<\/span> A<\/h1>[\s\S]*<span class="tmd-secnum">1\.1<\/span>[\s\S]*<span class="tmd-secnum">2<\/span> C/);
    expect(md("# A\n")).toBe("<h1>A</h1>\n");
  });

  it("marks references to labels that are not there", () => {
    expect(tmd("See @thm:none.\n")).toContain('class="tmd-ref is-unresolved"');
    // Without a colon, @word is text unless it is a label (e-mail addresses too).
    expect(tmd("Ask @bob or ann@example.org.\n")).not.toContain("tmd-ref");
  });

  it("shows citations with their keys and notes", () => {
    const html = tmd("As in [@evans2010, Ch. 7] and [see @a; @b].\n");
    expect(html).toContain('[<span class="tmd-cite-key">evans2010</span>, Ch. 7]');
    expect(html).toContain('see <span class="tmd-cite"');
    expect(tmd("By \\cite[Thm. 2]{knuth}.\n")).toContain('<span class="tmd-cite-key">knuth</span>, Thm. 2');
  });

  it("collects footnotes at the end", () => {
    const html = tmd("Sharp.^[Take $\\phi_1$.] And\\footnote{Two.}\n");
    expect(html).toContain('<sup class="tmd-fnref"><a href="#tmd-fn-1"');
    expect(html).toContain('<li id="tmd-fn-2">Two.');
  });

  it("drops % comments in .tmd notes, but not 50% or \\%", () => {
    const html = tmd("a % hidden\nb 50% c \\% d\n% whole line\ne\n");
    expect(html).not.toContain("hidden");
    expect(html).not.toContain("whole line");
    expect(html).toContain("50% c % d");
  });

  it("keeps % as text in plain Markdown notes, as Cairn did", () => {
    const src = "Use %PATH% and see [[Setup]].\n% not a comment here\n";
    const html = md(src);
    expect(html).toContain("Use %PATH% and see");
    expect(html).toContain('data-href="Setup"');
    expect(html).toContain("% not a comment here");
    const layout = texmarkLayout(src, "note.md");
    expect(layout.maths).toEqual([]);
    expect(tmd(src)).not.toContain("PATH");
  });

  it("reads LaTeX text commands and characters in prose", () => {
    const html = md("\\emph{a *b*} \\textbf{c} \\texttt{d} --- e -- f ``g'' h~i \\url{https://x.org}\n");
    expect(html).toContain("<em>a <em>b</em></em>");
    expect(html).toContain("<strong>c</strong>");
    expect(html).toContain("<code>d</code>");
    expect(html).toContain("— e – f “g” h\u00a0i");
    expect(html).toContain('<a href="https://x.org">');
  });

  it("shows raw LaTeX environments it cannot draw as their source", () => {
    const html = md("\\begin{tikzpicture}\n\\draw (0,0) -- (1,1);\n\\end{tikzpicture}\n\nAfter.\n");
    expect(html).toContain('<div class="tmd-raw"><div class="tmd-raw-label">tikzpicture');
    expect(html).toContain("\\draw (0,0) -- (1,1);");
    expect(html).toContain("<p>After.</p>");
  });

  it("shows the title block of a paper-like .tmd note, with HTML as text", () => {
    const html = tmd("---\ntitle: On <b>x</b> and $y$\nauthor:\n  - name: Ann\n    affiliation: Leeds\nabstract: We show it.\n---\nBody.\n");
    expect(html).toContain('<div class="tmd-title">On &lt;b&gt;x&lt;/b&gt; and <span class="katex">');
    expect(html).toContain('<span class="tmd-author">Ann<span class="tmd-affil">Leeds</span></span>');
    expect(html).toContain("We show it.");
    expect(html).not.toContain("md-props");
  });

  it("gives cleveref's names", () => {
    expect(refText({ kind: "equation", num: "(3)" })).toBe("Equation (3)");
    expect(refText({ kind: "lemma", num: "2.1" })).toBe("Lemma 2.1");
  });
});

describe("review fixes", () => {
  it("records labels of equations with their own \\tag", () => {
    const html = tmd("$$\nx \\tag{A}\\label{eq:a}\n$$\n\n\\begin{align}\ny \\tag*{B}\\label{eq:b}\n\\end{align}\n\nSee @eq:a and \\eqref{eq:b}.\n");
    expect(html).toContain("Equation (A)");
    expect(html).not.toContain("??");
  });

  it("gives multline one number, and keeps a leading brace group of an equation", () => {
    const l = texmarkLayout("\\begin{multline}\na \\\\\nb \\label{eq:m}\n\\end{multline}\n\n\\begin{equation}{x}+y\\label{eq:n}\\end{equation}\n", "a.tmd");
    expect(l.labels.get("eq:m")?.num).toBe("(1)");
    expect(l.labels.get("eq:n")?.num).toBe("(2)");
    expect(l.maths[1].tex).toContain("{x}+y");
  });

  it("counts theorems through the note with numbering: global", () => {
    const html = tmd("---\nnumbering: global\n---\n# A\n\n::: theorem\nX.\n:::\n\n# B\n\n::: lemma\nY.\n:::\n");
    expect(html).toContain("Theorem 1.");
    expect(html).toContain("Lemma 2.");
  });

  it("reads references and citations in one bracket each on its own", () => {
    const html = tmd("::: theorem {#thm:known}\nX.\n:::\n\nSee [@thm:known; @eq:missing; @knuth84].\n");
    expect(html).toContain('data-ref="thm:known"');
    expect(html).toContain('tmd-ref is-unresolved" href="#tmd-eq:missing"');
    expect(html).toContain('<span class="tmd-cite-key">knuth84</span>');
  });

  it("renders theorem titles with the note's macros and labels, without counting again", () => {
    const html = tmd("\\newcommand{\\R}{\\mathbb{R}}\n\n::: theorem [On $\\R$, after @eq:z] {#thm:a}\nX.\n:::\n\n$$\nz\n$$ {#eq:z}\n\n::: lemma\nY.\n:::\n");
    expect(html).not.toContain("katex-error");
    expect(html).toContain("Equation (1)");
    expect(html).toContain("Lemma 0.2.");
  });

  it("takes no macros from code", () => {
    const m = collectMacros("`\\newcommand{\\R}{X}`\n~~~\n\\newcommand{\\R}{Y}\n~~~\n\\newcommand{\\R}{\\mathbb{R}}\n");
    expect(m["\\R"]).toBe("\\mathbb{R}");
  });
});

describe("layout for Live Preview", () => {
  it("places display maths, blocks and headings on the note's own lines", () => {
    const src = "---\ntitle: T\n---\n# A\n\n$$\nx\n$$ {#eq:x}\n\n::: theorem\nY.\n:::\n";
    const l = texmarkLayout(src, "a.tmd");
    expect(l.bodyLine).toBe(3);
    expect(l.headings).toEqual([{ line: 3, num: "1" }]);
    expect(l.maths).toEqual([{ from: 5, to: 8, tex: "\nx\n\\tag{1}" }]);
    expect(l.blocks).toEqual([{ open: 9, close: 11, head: "Theorem 1.1", kind: "theorem", style: "plain" }]);
    expect(l.labels.get("eq:x")).toEqual({ kind: "equation", num: "(1)" });
  });
});

describe("texmark.js", () => {
  it("is the converter Export and Build PDF use", () => {
    const latex = texmark.toLatex("# A {#sec:a}\n\n::: theorem\nSee @sec:a.\n:::\n");
    expect(latex).toContain("\\section{A}\\label{sec:a}");
    expect(latex).toContain("\\begin{theorem}");
    expect(latex).toContain("\\cref{sec:a}");
    expect(latex).toContain("\\begin{document}");
  });
});
