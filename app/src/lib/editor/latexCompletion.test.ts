import { describe, expect, it } from "vitest";
import { EditorState, type Transaction } from "@codemirror/state";
import { CompletionContext, type Completion, type CompletionResult } from "@codemirror/autocomplete";
import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import { yamlFrontmatter } from "@codemirror/lang-yaml";
import type { EditorView } from "@codemirror/view";
import katex from "katex";
import { bibFiles, codeRanges, latexCompletion, parseBib, type LatexHooks } from "./latexCompletion";
import { LATEX_COMMANDS } from "./latexCommands";
import { texmarkSyntax } from "./texmarkLive";

const BIB = `@book{evans2010,
  author = {Evans, Lawrence C.},
  title = {Partial Differential Equations},
  year = 2010,
}
@string{ams = "AMS"}
@article{ab2001, author = "Alice Able and Bob Baker", title = {On {Things}}, date = {2001-05-01}}
`;

const hooks = (files: Record<string, string> = {}, notePath = "Notes/Note.tmd"): LatexHooks => ({
  notePath: () => notePath,
  files: () => [notePath, ...Object.keys(files)],
  readText: async (p) => files[p] ?? null,
});

/** The note with the cursor at `|`. */
function stateOf(text: string) {
  const pos = text.indexOf("|");
  const doc = text.slice(0, pos) + text.slice(pos + 1);
  const state = EditorState.create({
    doc,
    selection: { anchor: pos },
    extensions: yamlFrontmatter({ content: markdown({ base: markdownLanguage, extensions: [texmarkSyntax] }) }),
  });
  return { state, pos };
}

async function complete(text: string, h: LatexHooks = hooks()): Promise<CompletionResult | null> {
  const { state, pos } = stateOf(text);
  return latexCompletion(h)(new CompletionContext(state, pos, false));
}

const labels = (r: CompletionResult | null) => r?.options.map((o) => o.label) ?? [];

/** The note after picking `label` from what the autocomplete offers at `|`, with `|` at the cursor. */
async function pick(text: string, label: string, h: LatexHooks = hooks()): Promise<string> {
  const r = await complete(text, h);
  const c = r?.options.find((o) => o.label === label) as Completion;
  expect(c, `${label} offered`).toBeTruthy();
  let { state } = stateOf(text);
  const view = { state, dispatch: (tr: Transaction) => (view.state = state = tr.state) } as unknown as EditorView & { state: EditorState };
  const to = r!.to ?? state.selection.main.head;
  if (typeof c.apply === "function") c.apply(view, c, r!.from, to);
  else {
    // As CodeMirror inserts a plain completion: the cursor goes after it.
    const insert = c.apply ?? c.label;
    view.dispatch(state.update({ changes: { from: r!.from, to, insert }, selection: { anchor: r!.from + insert.length } }));
  }
  const doc = view.state.doc.toString();
  const at = view.state.selection.main.head;
  return doc.slice(0, at) + "|" + doc.slice(at);
}

describe("LaTeX commands after \\", () => {
  it("offers commands that start with what was typed, and nothing in code", async () => {
    const r = await complete("Let $\\alp|$");
    expect(r?.from).toBe("Let $".length);
    expect(labels(r)).toContain("\\alpha");
    expect(await complete("`\\alp|`")).toBeNull();
    expect(await complete("```\n\\alp|\n```")).toBeNull();
  });

  it("fills arguments: \\frac gets two places to type", async () => {
    expect(await pick("$\\fra|$", "\\frac")).toBe("$\\frac{|}{}$");
    expect(await pick("$\\alp|$", "\\alpha")).toBe("$\\alpha|$");
  });

  it("replaces the whole command when picked in its middle, but not digits after it", async () => {
    expect(await pick("$\\alp|ha$", "\\alpha")).toBe("$\\alpha|$");
    expect(await pick("$\\alp|2$", "\\alpha")).toBe("$\\alpha|2$");
    expect(await pick("$\\fra|c$", "\\frac")).toBe("$\\frac{|}{}$");
  });

  it("offers the note's own macros first, with their arguments", async () => {
    const note = "\\newcommand{\\norm}[1]{\\lVert #1 \\rVert}\n\\newcommand{\\R}{\\mathbb{R}}\n\n$\\no|$";
    const r = await complete(note);
    const own = r!.options.filter((o) => o.detail === "your macro").map((o) => o.label);
    expect(own).toEqual(["\\norm", "\\R"]);
    expect(await pick(note, "\\norm")).toContain("$\\norm{|}$");
  });

  it("every maths command is one KaTeX draws", () => {
    for (const c of LATEX_COMMANDS.filter((c) => c.where === "maths")) {
      let i = 0;
      const tex = `\\${c.name}${c.args.replace(/\$\{\}/g, () => "xyz"[i++])}`;
      const wrapped = c.name === "left"
        ? `${tex}( x \\right)`
        : /^(big[lr]?|Big[lr]?|bigg|Bigg)$/.test(c.name)
          ? `${tex}(`
        : /^right$/.test(c.name)
          ? `\\left( x ${tex})`
          : /^(limits|nolimits)$/.test(c.name)
            ? `\\sum${tex}`
            : tex;
      expect(() => katex.renderToString(wrapped, { throwOnError: true, displayMode: true }), c.name).not.toThrow();
    }
  });
});

describe("environments after \\begin{", () => {
  it("offers maths environments and theorem kinds", async () => {
    const r = await complete("\\begin{al|");
    expect(labels(r)).toEqual(expect.arrayContaining(["align", "align*", "theorem", "lemma", "proof", "pmatrix"]));
  });

  it("writes the \\end on its own line at the start of a line, and on the line inside maths", async () => {
    expect(await pick("\\begin{al|}", "align")).toBe("\\begin{align}\n  |\n\\end{align}");
    expect(await pick("$x = \\begin{pm|}$", "pmatrix")).toBe("$x = \\begin{pmatrix} | \\end{pmatrix}$");
  });

  it("replaces the whole name when picked in its middle", async () => {
    expect(await pick("\\begin{al|ign}", "align")).toBe("\\begin{align}\n  |\n\\end{align}");
  });

  it("\\begin from the command list goes on to the environments", async () => {
    expect(await pick("\\beg|", "\\begin")).toBe("\\begin{|}");
  });
});

describe("theorem kinds after :::", () => {
  it("offers the kinds and closes the block", async () => {
    expect(labels(await complete("::: lem|"))).toContain("lemma");
    expect(await pick("::: lem|", "lemma")).toBe("::: lemma|\n\n:::");
    expect(await complete("text ::: lem|")).toBeNull();
  });
});

describe("labels after @ and in \\ref{", () => {
  const note = "# Intro {#sec:intro}\n\n::: theorem {#thm:main}\nTrue.\n:::\n\n$$ x \\label{eq:x} $$\n\n";

  it("offers the note's labels with what a reference shows", async () => {
    const r = await complete(note + "By @thm|");
    expect(r?.options.map((o) => [o.label, o.detail])).toEqual([
      ["sec:intro", "Section 1"],
      ["thm:main", "Theorem 1.1"],
      ["eq:x", "Equation (1)"],
    ]);
    expect(labels(await complete(note + "see \\cref{sec:intro, |}"))).toContain("eq:x");
    expect(labels(await complete(note + "\\eqref{|}"))).toContain("eq:x");
  });

  it("leaves e-mail addresses alone", async () => {
    expect(await complete(note + "write to bob@ex|")).toBeNull();
  });
});

describe("citations from the note's .bib files", () => {
  it("reads keys, first author and year, and title", () => {
    expect(parseBib(BIB)).toEqual([
      { key: "evans2010", detail: "Evans 2010", title: "Partial Differential Equations" },
      { key: "ab2001", detail: "Able et al. 2001", title: "On Things" },
    ]);
  });

  it("offers keys in [@ and \\cite{, and labels too in brackets", async () => {
    const h = hooks({ "Notes/refs.bib": BIB });
    expect(labels(await complete("As in [@ev|", h))).toEqual(["evans2010", "ab2001"]);
    expect(labels(await complete("As in \\citep[Ch. 7]{ev|}", h))).toEqual(["evans2010", "ab2001"]);
    expect(labels(await complete("::: lemma {#lem:a}\n:::\n\nSee [@lem|", h))).toEqual(["evans2010", "ab2001", "lem:a"]);
    expect(await complete("As in \\cite{ev|}")).toBeNull();
  });

  it("ignores \\bibliography in indented code and in code inside a quote", async () => {
    const h = hooks({ "Notes/refs.bib": BIB });
    for (const note of [
      "Example:\n\n    \\bibliography{example}\n\nSee [@|",
      "> ~~~tex\n> \\bibliography{example}\n> ~~~\n\nSee [@|",
      "- item\n\n  ```\n  \\addbibresource{example.bib}\n  ```\n\nSee [@|",
    ]) {
      expect(labels(await complete(note, h)), note).toEqual(["evans2010", "ab2001"]);
      const { state } = stateOf(note);
      expect(bibFiles(state.doc.toString(), "Notes/Note.tmd", ["Notes/refs.bib"], codeRanges(state))).toEqual(["Notes/refs.bib"]);
    }
  });

  it("keeps the .bib cache per notebook", async () => {
    const reads: string[] = [];
    const inVault = (vault: string, bib: string): LatexHooks => ({
      ...hooks({ "Notes/refs.bib": bib }),
      vaultKey: () => vault,
      readText: async () => (reads.push(vault), bib),
    });
    expect(labels(await complete("[@|", inVault("/A", "@book{fromA, title={A}}")))).toEqual(["fromA"]);
    expect(labels(await complete("[@|", inVault("/B", "@book{fromB, title={B}}")))).toEqual(["fromB"]);
    expect(reads).toEqual(["/A", "/B"]);
  });

  it("drops a lookup when another notebook opens while it reads", async () => {
    let vault = "1:/A";
    let release!: () => void;
    const slow = new Promise<void>((r) => (release = r));
    const h: LatexHooks = {
      notePath: () => "Notes/Note.tmd",
      files: () => ["Notes/Note.tmd", "Notes/a.bib", "Notes/b.bib"],
      vaultKey: () => vault,
      readText: async (p) => {
        if (p === "Notes/a.bib") await slow;
        return p === "Notes/a.bib" ? `@book{a_${vault}, title={x}}` : `@book{b_${vault}, title={y}}`;
      },
    };
    const pending = complete("[@|", h);
    vault = "3:/B";
    release();
    expect(await pending).toBeNull();
    // B's own lookup reads B's files and caches nothing of A's.
    expect(labels(await complete("[@|", h))).toEqual(["a_3:/B", "b_3:/B"]);
  });

  it("finds the files the frontmatter or \\bibliography names, else those next to the note", () => {
    const files = ["Notes/Note.tmd", "Notes/a.bib", "Notes/b.bib", "Shared/lib.bib", "Other/c.bib"];
    expect(bibFiles("Hi", "Notes/Note.tmd", files)).toEqual(["Notes/a.bib", "Notes/b.bib"]);
    expect(bibFiles("---\nbib: ../Shared/lib.bib\n---\nHi", "Notes/Note.tmd", files)).toEqual(["Shared/lib.bib"]);
    expect(bibFiles("---\nbibliography: [a, b]\n---\nHi", "Notes/Note.tmd", files)).toEqual(["Notes/a.bib", "Notes/b.bib"]);
    expect(bibFiles("\\addbibresource{../Shared/lib.bib}", "Notes/Note.tmd", files)).toEqual(["Shared/lib.bib"]);
    // Examples in code and commented-out lines name no file.
    expect(bibFiles("`\\bibliography{x}`\n```\n\\bibliography{y}\n```\n% \\bibliography{z}", "Notes/Note.tmd", files)).toEqual(["Notes/a.bib", "Notes/b.bib"]);
  });
});
