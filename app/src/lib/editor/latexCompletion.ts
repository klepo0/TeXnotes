// LaTeX autocomplete in notes: commands and the note's own macros after `\`,
// environments after `\begin{` (with their \end), theorem kinds after `:::`,
// the note's labels after `@` and in \ref{...}, and the keys of the note's
// .bib files in [@...] and \cite{...}.

import type { EditorState, Text } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import { ensureSyntaxTree, syntaxTree } from "@codemirror/language";
import { snippet, startCompletion, type Completion, type CompletionContext, type CompletionResult } from "@codemirror/autocomplete";
import katex from "katex";
import { LATEX_COMMANDS, LATEX_ENVIRONMENTS } from "./latexCommands";
import { KINDS, collectMacros, refText } from "../texmark/render";
import texmark from "../texmark/vendor/texmark.mjs";
import { stripFrontmatter, texmarkLayout } from "../markdown";
import { parent, resolveRelative } from "../paths";

export interface LatexHooks {
  /** Vault path of the note in the editor. */
  notePath(): string;
  /** All file paths in the vault (the note's .bib files are among them). */
  files(): string[];
  /** A vault file's text, or null if it cannot be read. */
  readText?(path: string): Promise<string | null>;
  /** Which opening of a notebook this is: the .bib cache and each lookup are kept to one. */
  vaultKey?(): string;
}

const REF_CMDS = "ref|eqref|cref|Cref|autoref|pageref|nameref|cpageref|labelcref";
const CITE_CMDS = "cite|citep|citet|citealp|citealt|parencite|textcite|autocite";

/** True inside code (fenced, indented or inline), where nothing is completed. */
function inCode(ctx: CompletionContext): boolean {
  for (let n: ReturnType<ReturnType<typeof syntaxTree>["resolveInner"]> | null = syntaxTree(ctx.state).resolveInner(ctx.pos, -1); n; n = n.parent) {
    if (/^(FencedCode|CodeBlock|InlineCode|CodeText)$/.test(n.name)) return true;
  }
  return false;
}

/** A snippet template with each `${}` filled with a, b, c: what the preview draws. */
function example(name: string, args: string): string {
  let i = 0;
  return `\\${name}${args.replace(/\$\{\}/g, () => "ABC"[i++] ?? "X")}`;
}

function katexInfo(tex: string, macros: Record<string, string>): () => Node | null {
  return () => {
    if (typeof document === "undefined") return null;
    const el = document.createElement("div");
    el.className = "cm-latex-info";
    try {
      katex.render(tex, el, { throwOnError: false, macros: { ...macros }, strict: false });
    } catch {
      return null;
    }
    return el;
  };
}

/** Replace [from, to) (and a `}` that closeBrackets put after the cursor, when `brace`) with a snippet. */
function applySnippet(template: string, brace = false, thenComplete = false) {
  // Numbered places, and a last one after the snippet: Tab from the last
  // place leaves the braces, as in LaTeX editors.
  let n = 0;
  const numbered = template.replace(/\$\{\}/g, () => `\${${++n}}`);
  const run = snippet(n && !thenComplete ? `${numbered}\${0}` : numbered);
  return (view: EditorView, c: Completion, from: number, to: number) => {
    const end = brace && view.state.sliceDoc(to, to + 1) === "}" ? to + 1 : to;
    run(view, c, from, end);
    // \begin{, \ref{, \cite{: go on to the environments, labels or keys.
    if (thenComplete) startCompletion(view);
  };
}

/** Commands whose argument the autocomplete fills in next. */
const OPENS_LIST = new RegExp(`^(begin|${REF_CMDS}|${CITE_CMDS})$`);

// ---------- commands ----------

/** Number of arguments of a macro body: its highest #n. */
function arity(body: string): number {
  let n = 0;
  for (const m of body.matchAll(/#(\d)/g)) n = Math.max(n, Number(m[1]));
  return n;
}

/** `\` and letters before the cursor: commands and the note's macros. */
function commandOptions(doc: string): Completion[] {
  const macros = collectMacros(doc);
  const own: Completion[] = Object.entries(macros).map(([name, body]) => {
    const args = "{${}}".repeat(arity(body));
    return {
      label: name,
      detail: "your macro",
      type: "variable",
      boost: 1,
      info: katexInfo(example(name.slice(1), args), macros),
      apply: args ? applySnippet(`${name}${args}`) : name,
    };
  });
  const known = new Set(Object.keys(macros));
  const builtin: Completion[] = LATEX_COMMANDS.filter((c) => !known.has(`\\${c.name}`)).map((c) => ({
    label: `\\${c.name}`,
    detail: c.where === "text" ? "text" : undefined,
    type: c.where === "text" ? "keyword" : "function",
    info: c.where === "maths" ? katexInfo(example(c.name, c.args), macros) : undefined,
    apply: c.args ? applySnippet(`\\${c.name}${c.args}`, false, OPENS_LIST.test(c.name)) : `\\${c.name}`,
  }));
  return [...own, ...builtin];
}

// ---------- environments ----------

const THEOREM_KINDS = [...Object.keys(KINDS), "proof"];

/**
 * After `\begin{`: environments. At the start of a line \begin and \end get
 * lines of their own, as display maths and theorems are written; elsewhere
 * (a matrix inside $...$) they stay on the line.
 */
function environmentOptions(onOwnLine: boolean): Completion[] {
  const all = [
    ...THEOREM_KINDS.map((name) => ({ name, args: "", detail: name === "proof" ? "proof" : "theorem kind" })),
    ...LATEX_ENVIRONMENTS.map((e) => ({ name: e.name, args: e.args ?? "", detail: e.detail })),
  ];
  return all.map((e) => ({
    label: e.name,
    detail: e.detail,
    type: "type",
    apply: applySnippet(onOwnLine ? `${e.name}}${e.args}\n\t\${}\n\\end{${e.name}}` : `${e.name}}${e.args} \${} \\end{${e.name}}`, true),
  }));
}

/** After `:::` at the start of a line: theorem kinds, and the closing `:::`. */
function fenceOptions(): Completion[] {
  return THEOREM_KINDS.map((name) => ({
    label: name,
    detail: name === "proof" ? "proof" : "theorem kind",
    type: "type",
    apply: applySnippet(`${name}\${}\n\${}\n:::`),
  }));
}

// ---------- labels ----------

const layouts = new WeakMap<Text, Completion[]>();

/** The note's labels, with what a reference to each shows ("Theorem 1.2"). */
function labelOptions(doc: Text, notePath: string): Completion[] {
  let out = layouts.get(doc);
  if (!out) {
    let labels: Map<string, { kind: string; num: string }>;
    try {
      labels = texmarkLayout(doc.toString(), notePath).labels;
    } catch {
      labels = new Map();
    }
    out = [...labels].map(([key, info]) => ({ label: key, detail: refText(info), type: "variable" }));
    layouts.set(doc, out);
  }
  return out;
}

// ---------- citations ----------

export interface BibEntry {
  key: string;
  /** "Evans 2010" */
  detail: string;
  title: string;
}

/** A braced or quoted field value starting at `i` (at its `{` or `"`). */
function fieldValue(s: string, i: number): string {
  if (s[i] === '"') {
    const end = s.indexOf('"', i + 1);
    return end < 0 ? "" : s.slice(i + 1, end);
  }
  let depth = 0;
  for (let j = i; j < s.length; j++) {
    if (s[j] === "{") depth++;
    else if (s[j] === "}" && --depth === 0) return s.slice(i + 1, j);
  }
  return "";
}

const clean = (s: string) => s.replace(/[{}]/g, "").replace(/\s+/g, " ").trim();

/** The entries of a .bib file: key, first author's last name and year, title. */
export function parseBib(text: string): BibEntry[] {
  const out: BibEntry[] = [];
  const re = /@([A-Za-z]+)\s*[{(]\s*([^\s,{}()]+)\s*,/g;
  const starts: { key: string; at: number }[] = [];
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) {
    if (/^(string|comment|preamble)$/i.test(m[1])) continue;
    starts.push({ key: m[2], at: re.lastIndex });
  }
  starts.forEach((s, n) => {
    const body = text.slice(s.at, n + 1 < starts.length ? starts[n + 1].at : text.length);
    const field = (name: string) => {
      const f = new RegExp(`(?:^|[,\\s])${name}\\s*=\\s*([{"])`, "i").exec(body);
      if (f) return clean(fieldValue(body, f.index + f[0].length - 1));
      const bare = new RegExp(`(?:^|[,\\s])${name}\\s*=\\s*(\\w+)`, "i").exec(body);
      return bare ? bare[1] : "";
    };
    const author = field("author") || field("editor");
    const first = author.split(/\s+and\s+/i)[0] ?? "";
    const last = first.includes(",") ? first.split(",")[0] : first.split(" ").pop() ?? "";
    const year = field("year") || field("date").slice(0, 4);
    const more = /\s+and\s+/i.test(author) ? " et al." : "";
    out.push({ key: s.key, detail: [last && last + more, year].filter(Boolean).join(" "), title: field("title") });
  });
  return out;
}

/**
 * The .bib files a note cites from: those its frontmatter names (`bib:` or
 * `bibliography:`, as Export reads them) and those \bibliography or
 * \addbibresource name, next to the note; with none named, every .bib file
 * in the note's folder, as Build PDF finds them.
 */
export function bibFiles(doc: string, notePath: string, files: string[], code: [number, number][] = []): string[] {
  const dir = parent(notePath);
  const named: string[] = [];
  // Code, as the editor parsed it (fenced, indented, in quotes and lists, inline), blanked in place.
  let text = doc;
  for (const [from, to] of code) text = text.slice(0, from) + text.slice(from, to).replace(/[^\n]/g, " ") + text.slice(to);
  const { frontmatter, body } = stripFrontmatter(text);
  if (frontmatter) {
    try {
      const meta = texmark.parseFrontMatter(`---\n${frontmatter}\n---\n`) as Record<string, unknown>;
      for (const b of ([] as unknown[]).concat(meta?.bibliography ?? meta?.bib ?? [])) named.push(String(b));
    } catch {
      // A frontmatter texmark.js cannot read names no .bib file.
    }
  }
  // Code and % comments name no file: an example of \\bibliography{x} in code stays an example.
  const active = body
    .replace(/^ {0,3}(`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:^ {0,3}\1[`~]*[ \t]*$|(?![\s\S]))/gm, "")
    .replace(/(`+)(?!`)[\s\S]*?[^`]\1(?!`)/g, "")
    .replace(/(^|[^\\\d])%.*$/gm, "$1");
  for (const c of active.matchAll(/\\(?:bibliography|addbibresource)\s*(?:\[[^\]]*\])?\s*\{([^}]*)\}/g)) {
    named.push(...c[1].split(",").map((s) => s.trim()).filter(Boolean));
  }
  const have = new Set(files);
  if (named.length) {
    const paths = named
      .map((n) => resolveRelative(dir, /\.bib$/i.test(n) ? n : `${n}.bib`))
      .filter((p): p is string => !!p && have.has(p));
    return [...new Set(paths)];
  }
  return files.filter((f) => parent(f) === dir && /\.bib$/i.test(f));
}

const BIB_TTL = 5000;
const bibCache = new Map<string, { at: number; entries: BibEntry[] }>();

/** A .bib file's entries in notebook opening `vault`, or null if another notebook opened meanwhile. */
async function bibEntries(path: string, vault: string, hooks: LatexHooks): Promise<BibEntry[] | null> {
  const key = `${vault}\u0000${path}`;
  const hit = bibCache.get(key);
  if (hit && Date.now() - hit.at < BIB_TTL) return hit.entries;
  const text = (await hooks.readText?.(path).catch(() => null)) ?? null;
  // The read may have gone to the notebook opened since: neither kept nor used.
  if ((hooks.vaultKey?.() ?? "") !== vault) return null;
  const entries = text === null ? [] : parseBib(text);
  bibCache.set(key, { at: Date.now(), entries });
  return entries;
}

/** Where the note has code (blocks of any kind and inline), as the editor's Markdown parser sees it. */
export function codeRanges(state: EditorState): [number, number][] {
  const out: [number, number][] = [];
  const tree = ensureSyntaxTree(state, state.doc.length, 100) ?? syntaxTree(state);
  tree.iterate({
    enter: (n) => {
      if (/^(FencedCode|CodeBlock|InlineCode)$/.test(n.name)) {
        out.push([n.from, n.to]);
        return false;
      }
    },
  });
  return out;
}

async function citeOptions(ctx: CompletionContext, hooks: LatexHooks): Promise<Completion[]> {
  // One notebook for the whole lookup: its files, its reads, its keys.
  const vault = hooks.vaultKey?.() ?? "";
  const doc = ctx.state.doc.toString();
  const code = codeRanges(ctx.state);
  const seen = new Set<string>();
  const out: Completion[] = [];
  for (const path of bibFiles(doc, hooks.notePath(), hooks.files(), code)) {
    if ((hooks.vaultKey?.() ?? "") !== vault) return [];
    const entries = await bibEntries(path, vault, hooks);
    if (!entries) return [];
    for (const e of entries) {
      if (seen.has(e.key)) continue;
      seen.add(e.key);
      out.push({ label: e.key, detail: e.detail || undefined, info: e.title || undefined, type: "constant" });
    }
  }
  return out;
}

// ---------- the source ----------

export function latexCompletion(hooks: LatexHooks) {
  return async (ctx: CompletionContext): Promise<CompletionResult | null> => {
    const line = ctx.state.doc.lineAt(ctx.pos);
    const before = line.text.slice(0, ctx.pos - line.from);
    const rest = line.text.slice(ctx.pos - line.from);
    if (inCode(ctx)) return null;
    /** The end of the word the cursor is in: picking at `\alp|ha` replaces all of `\alpha`. */
    const to = (word: RegExp) => ctx.pos + (word.exec(rest)?.[0].length ?? 0);

    // \begin{al
    let m = /\\begin\{([A-Za-z*]*)$/.exec(before);
    if (m) {
      const start = ctx.pos - m[1].length;
      const onOwnLine = /^\s*$/.test(before.slice(0, before.length - m[0].length));
      return { from: start, to: to(/^[A-Za-z*]*/), options: environmentOptions(onOwnLine), validFor: /^[A-Za-z*]*$/ };
    }
    // \ref{key or \cref{a,b
    m = new RegExp(`\\\\(?:${REF_CMDS})\\*?\\{(?:[^{}]*,)?\\s*([^{},\\s]*)$`).exec(before);
    if (m) {
      const options = labelOptions(ctx.state.doc, hooks.notePath());
      return options.length ? { from: ctx.pos - m[1].length, to: to(/^[^{},\s]*/), options, validFor: /^[^{},\s]*$/ } : null;
    }
    // \cite{key or \citep[p. 3]{a,b
    m = new RegExp(`\\\\(?:${CITE_CMDS})\\*?(?:\\[[^\\]]*\\])*\\{(?:[^{}]*,)?\\s*([^{},\\s]*)$`).exec(before);
    if (m) {
      const options = await citeOptions(ctx, hooks);
      return options.length ? { from: ctx.pos - m[1].length, to: to(/^[^{},\s]*/), options, validFor: /^[^{},\s]*$/ } : null;
    }
    // @key: in [...] a citation or a reference, elsewhere a reference.
    m = /(^|[\s([;~])@([\w:.\-/]*)$/.exec(before);
    if (m) {
      const open = before.lastIndexOf("[");
      const inBrackets = open >= 0 && open > before.lastIndexOf("]");
      const labels = labelOptions(ctx.state.doc, hooks.notePath());
      const options = inBrackets ? [...(await citeOptions(ctx, hooks)), ...labels] : labels;
      if (!options.length) return null;
      return { from: ctx.pos - m[2].length, to: to(/^[\w:.\-/]*/), options, validFor: /^[\w:.\-/]*$/ };
    }
    // ::: lemma
    m = /^\s*:::[ \t]*([A-Za-z]*)$/.exec(before);
    if (m && (m[1] || /\s$/.test(before) || ctx.explicit)) {
      return { from: ctx.pos - m[1].length, to: to(/^[A-Za-z]*/), options: fenceOptions(), validFor: /^[A-Za-z]*$/ };
    }
    // \frac, \alpha, \R
    m = /(^|[^\\])(\\[A-Za-z]*)$/.exec(before);
    if (m) return { from: ctx.pos - m[2].length, to: to(/^[A-Za-z]*/), options: commandOptions(ctx.state.doc.toString()), validFor: /^\\[A-Za-z]*$/ };
    return null;
  };
}
