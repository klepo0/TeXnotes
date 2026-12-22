// TeXmark in the preview: a markdown-it plugin that renders maths with KaTeX
// and the TeXmark shortcuts (theorem blocks, labels, @refs, [@cites],
// footnotes, equation numbers) the way the PDF numbers them. The format is
// klepo0/texmark's SPEC.md; texmark.js (vendor/) is what turns a note into
// LaTeX for Export and Build PDF.

import type MarkdownIt from "markdown-it";
import katex from "katex";
import texmark from "./vendor/texmark.mjs";

type MD = InstanceType<typeof MarkdownIt>;
type StateInline = Parameters<Parameters<MD["inline"]["ruler"]["push"]>[1]>[0];
type StateBlock = Parameters<Parameters<MD["block"]["ruler"]["push"]>[1]>[0];
type CoreState = Parameters<Parameters<MD["core"]["ruler"]["push"]>[1]>[0];
type Token = CoreState["tokens"][number];

// ---------- tables (as in texmark.js) ----------

/** Theorem-like kinds: name -> printed name. Shared counter, as texmark.js declares them. */
export const KINDS: Record<string, string> = {
  theorem: "Theorem",
  lemma: "Lemma",
  proposition: "Proposition",
  corollary: "Corollary",
  conjecture: "Conjecture",
  claim: "Claim",
  hypothesis: "Hypothesis",
  definition: "Definition",
  assumption: "Assumption",
  example: "Example",
  exercise: "Exercise",
  problem: "Problem",
  question: "Question",
  notation: "Notation",
  remark: "Remark",
  note: "Note",
};

const ALIASES: Record<string, string> = {
  thm: "theorem", lem: "lemma", prop: "proposition", cor: "corollary", conj: "conjecture",
  defn: "definition", def: "definition", rem: "remark", ex: "example", assum: "assumption",
  hyp: "hypothesis", nota: "notation",
};

/** Theorem styles: plain kinds are set in italics. */
export const PLAIN_KINDS = new Set(["theorem", "lemma", "proposition", "corollary", "conjecture", "claim", "hypothesis"]);

/** Display maths environments KaTeX draws (multline is drawn as gather). */
const MATH_ENVS = new Set([
  "equation", "align", "gather", "multline", "flalign", "alignat", "eqnarray",
  "equation*", "align*", "gather*", "multline*", "flalign*", "alignat*", "eqnarray*",
  "displaymath", "math",
]);

/** Prose environments: their \begin and \end lines are dropped and the inside renders as usual. */
const PROSE_ENVS = new Set([
  "document", "abstract", "center", "flushleft", "flushright", "quote", "quotation", "verse",
  "minipage", "multicols", "small", "footnotesize", "large", "Large", "em", "itshape", "bfseries",
]);

/** Commands that only matter in the preamble or define things: their lines are hidden. */
const DEFINITION_RE =
  /^\\(newcommand|renewcommand|providecommand|def|let|DeclareMathOperator\*?|DeclarePairedDelimiter|usepackage|RequirePackage|usetikzlibrary|tikzset|newtheorem\*?|theoremstyle|numberwithin|newenvironment|renewenvironment|crefname|Crefname|setcounter|setlength|maketitle|tableofcontents|bibliography|bibliographystyle|addbibresource|graphicspath|input|include)\b/;

/** Kind of a theorem block name, or null. `thm` -> theorem, `theorem*` -> theorem. */
export function kindOf(name: string): string | null {
  const base = name.replace(/\*$/, "");
  const k = ALIASES[base] ?? base;
  return k in KINDS ? k : null;
}

// ---------- macros ----------

/** Reads a balanced {...} group at `i` (after spaces). Returns [content, end] or null. */
function group(s: string, i: number): [string, number] | null {
  while (s[i] === " " || s[i] === "\t" || s[i] === "\n") i++;
  if (s[i] !== "{") return null;
  let depth = 0;
  for (let j = i; j < s.length; j++) {
    const c = s[j];
    if (c === "\\") {
      j++;
      continue;
    }
    if (c === "{") depth++;
    else if (c === "}" && --depth === 0) return [s.slice(i + 1, j), j + 1];
  }
  return null;
}

/** Reads an optional [...] at `i` (after spaces). */
function optional(s: string, i: number): [string, number] | null {
  let k = i;
  while (s[k] === " " || s[k] === "\t") k++;
  if (s[k] !== "[") return null;
  let depth = 0;
  for (let j = k; j < s.length; j++) {
    if (s[j] === "{") depth++;
    else if (s[j] === "}") depth--;
    else if (s[j] === "]" && depth === 0) return [s.slice(k + 1, j), j + 1];
  }
  return null;
}

/**
 * Macros a note defines, for KaTeX: \newcommand, \renewcommand,
 * \providecommand, \def and \DeclareMathOperator. Comments and code are
 * skipped. Later definitions win.
 */
export function collectMacros(src: string): Record<string, string> {
  const macros: Record<string, string> = {};
  const text = src
    // Code: fenced blocks (``` or ~~~, closed by a fence as long), then inline code spans.
    .replace(/^ {0,3}(`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:^ {0,3}\1[`~]*[ \t]*$|(?![\s\S]))/gm, "")
    .replace(/(`+)(?!`)[\s\S]*?[^`]\1(?!`)/g, "")
    .replace(/(^|[^\\\d])%.*$/gm, "$1");
  const re = /\\(newcommand|renewcommand|providecommand|DeclareMathOperator)(\*?)|\\def\s*(\\[A-Za-z@]+)((?:#\d)*)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) {
    if (m[3]) {
      const g = group(text, re.lastIndex);
      if (g) {
        macros[m[3]] = g[0];
        re.lastIndex = g[1];
      }
      continue;
    }
    let i = re.lastIndex;
    let name: string | null = null;
    const g = group(text, i);
    if (g) {
      name = g[0].trim();
      i = g[1];
    } else {
      const bare = /^\s*(\\[A-Za-z@]+)/.exec(text.slice(i));
      if (bare) {
        name = bare[1];
        i += bare[0].length;
      }
    }
    if (!name || !/^\\[A-Za-z@]+$/.test(name)) continue;
    if (m[1] === "DeclareMathOperator") {
      const body = group(text, i);
      if (body) {
        macros[name] = `\\operatorname${m[2]}{${body[0]}}`;
        re.lastIndex = body[1];
      }
      continue;
    }
    // [n] arguments, [default] for the first one
    const n = optional(text, i);
    let def: [string, number] | null = null;
    if (n) {
      i = n[1];
      def = optional(text, i);
      if (def) i = def[1];
    }
    const body = group(text, i);
    if (!body) continue;
    re.lastIndex = body[1];
    if (m[1] === "providecommand" && name in macros) continue;
    // KaTeX has no optional arguments: use the default.
    macros[name] = def ? body[0].replace(/#1/g, def[0]).replace(/#(\d)/g, (_, d) => `#${Number(d) - 1}`) : body[0];
  }
  return macros;
}

// ---------- numbering ----------

export interface LabelInfo {
  /** "theorem", "section", "equation", ... */
  kind: string;
  /** "1.2", "3", "(4)" */
  num: string;
}

export interface TexmarkEnv {
  macros: Record<string, string>;
  labels: Map<string, LabelInfo>;
  footnotes: string[];
  /** Equation counter while numbering. */
  eq: number;
}

/** "Theorem 1.2", "Section 3", "Equation (4)": cleveref with capitalise,noabbrev. */
export function refText(info: LabelInfo): string {
  if (info.kind === "equation") return `Equation ${info.num}`;
  if (info.kind === "section") return /^[\d.?]+$/.test(info.num) ? `Section ${info.num}` : info.num;
  if (info.kind === "item") return `Item ${info.num}`;
  return `${KINDS[info.kind] ?? info.kind} ${info.num}`;
}

/** Labels written as {#id} or \label{id} in a piece of text. */
function labelsIn(s: string): string[] {
  const out: string[] = [];
  const re = /\\label\s*\{([^}]+)\}|\{#([^\s}]+)[^}]*\}/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(s))) out.push(m[1] || m[2]);
  return out;
}

/**
 * Splits display maths into rows at top-level `\\`, as align and gather number
 * each row.
 */
function rows(body: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let envDepth = 0;
  let start = 0;
  for (let i = 0; i < body.length; i++) {
    const c = body[i];
    if (c === "\\") {
      if (body.startsWith("\\begin", i)) envDepth++;
      else if (body.startsWith("\\end", i)) envDepth--;
      else if (body[i + 1] === "\\" && depth === 0 && envDepth === 0) {
        out.push(body.slice(start, i));
        start = i + 2;
      }
      i++;
    } else if (c === "{") depth++;
    else if (c === "}") depth--;
  }
  out.push(body.slice(start));
  return out;
}

/** Environments that number each row; multline has one number for the whole. */
const NUMBERED_ROWS = new Set(["align", "gather", "flalign", "alignat", "eqnarray"]);

/**
 * Turns display maths into something KaTeX draws, with \tag{n} on each
 * numbered row (labels record the number) and \label, \nonumber and \notag
 * taken out.
 */
function prepareDisplay(tex: string, env: string | null, explicitLabel: string | null, state: TexmarkEnv): string {
  const strip = (s: string) => s.replace(/\\label\s*\{[^}]*\}/g, "").replace(/\\(nonumber|notag)\b/g, "");
  const tag = (row: string, labels: string[]) => {
    const n = ++state.eq;
    for (const l of labels) state.labels.set(l, { kind: "equation", num: `(${n})` });
    return `${strip(row)}\\tag{${n}}`;
  };
  /** A row with its own \tag{..}: its labels get that tag, as \eqref shows it. */
  const ownTag = (row: string, labels: string[]) => {
    const t = /\\tag(\*?)\s*\{([^}]*)\}/.exec(row);
    if (!t) return null;
    for (const l of labels) state.labels.set(l, { kind: "equation", num: t[1] ? t[2] : `(${t[2]})` });
    return strip(row);
  };
  if (!env) {
    // $$...$$ or \[...\]: numbered only when labelled.
    const labels = labelsIn(tex);
    if (explicitLabel) labels.push(explicitLabel);
    return ownTag(tex, labels) ?? (labels.length ? tag(tex, labels) : strip(tex));
  }
  const base = env.replace(/\*$/, "");
  const starred = env.endsWith("*") || base === "displaymath" || base === "math";
  // Only alignat takes an argument (its column count); elsewhere a leading {..} is maths.
  const m = base === "alignat" ? /^\\begin\{[^}]+\}(\{[^}]*\})?([\s\S]*?)\\end\{[^}]+\}\s*$/.exec(tex.trim()) : /^\\begin\{[^}]+\}()([\s\S]*?)\\end\{[^}]+\}\s*$/.exec(tex.trim());
  const arg = m?.[1] ?? "";
  const inner = m ? m[2] : tex;
  const kenv = base === "multline" ? "gather" : base === "eqnarray" ? "align" : base === "displaymath" || base === "math" ? null : base;
  let body: string;
  if (starred) {
    body = strip(inner);
  } else if (NUMBERED_ROWS.has(base)) {
    body = rows(inner)
      .map((r, i, all) => {
        const blank = i === all.length - 1 && !r.trim();
        if (blank || /\\(nonumber|notag)\b/.test(r)) return strip(r);
        return ownTag(r, labelsIn(r)) ?? tag(r, labelsIn(r));
      })
      .join("\\\\");
  } else {
    // equation and multline: one number
    body = /\\(nonumber|notag)\b/.test(inner) ? strip(inner) : ownTag(inner, labelsIn(inner)) ?? tag(inner, labelsIn(inner));
  }
  if (!kenv) return body;
  return `\\begin{${kenv}*}${base === "alignat" ? arg : ""}${body}\\end{${kenv}*}`;
}

/** Runs KaTeX; an error shows the source in red with KaTeX's message. */
export function renderTex(tex: string, display: boolean, macros: Record<string, string>): string {
  try {
    return katex.renderToString(tex, {
      displayMode: display,
      throwOnError: false,
      strict: "ignore",
      trust: false,
      // KaTeX writes new definitions into the object it is given.
      macros: { ...macros },
      output: "htmlAndMathml",
    });
  } catch (e) {
    const esc = tex.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
    return `<code class="tmd-math-error" title="${String((e as Error).message ?? e).replace(/"/g, "&quot;")}">${esc}</code>`;
  }
}

// ---------- inline rules ----------

function escapeHtml(s: string): string {
  return s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
}

/** `$...$` by TeXmark's rule: no space after the opening `$`, closing `$` not before a digit. */
function mathInline(state: StateInline, silent: boolean): boolean {
  const src = state.src;
  const pos = state.pos;
  const max = state.posMax;
  if (src.charCodeAt(pos) === 0x5c /* \ */ && src[pos + 1] === "(") {
    const end = src.indexOf("\\)", pos + 2);
    if (end < 0 || end + 2 > max) return false;
    if (!silent) state.push("math_inline", "math", 0).content = src.slice(pos + 2, end);
    state.pos = end + 2;
    return true;
  }
  if (src.charCodeAt(pos) !== 0x24 /* $ */) return false;
  if (src[pos + 1] === "$") return false;
  const next = src[pos + 1];
  if (!next || /\s/.test(next)) return false;
  let end = pos + 1;
  for (; end < max; end++) {
    const c = src[end];
    if (c === "\\") {
      end++;
      continue;
    }
    if (c === "$") {
      if (/\s/.test(src[end - 1]) || /\d/.test(src[end + 1] ?? "")) continue;
      break;
    }
  }
  if (end >= max) return false;
  if (!silent) state.push("math_inline", "math", 0).content = src.slice(pos + 1, end);
  state.pos = end + 1;
  return true;
}

/** Whether the note being rendered is a TeXmark (.tmd) note. Plain Markdown notes keep Cairn's rules: `%` is text there. */
function tmdNote(env: unknown): boolean {
  return !!(env as { texmarkSections?: boolean } | undefined)?.texmarkSections;
}

/** `%` comment to the end of the line, except after a digit (`50%`). Only in .tmd notes. */
function comment(state: StateInline, silent: boolean): boolean {
  const src = state.src;
  const pos = state.pos;
  if (src.charCodeAt(pos) !== 0x25 /* % */) return false;
  if (!tmdNote(state.env)) return false;
  if (pos > 0 && /\d/.test(src[pos - 1])) return false;
  let end = src.indexOf("\n", pos);
  if (end < 0 || end > state.posMax) end = state.posMax;
  if (!silent) {
    // Drop the spaces before a comment at the end of a line.
    const last = state.pending;
    state.pending = last.replace(/[ \t]+$/, "");
  }
  state.pos = end;
  return true;
}

/** `{#id}` and `{-}` outside headings: an anchor. */
function attrBrace(state: StateInline, silent: boolean): boolean {
  const src = state.src;
  const pos = state.pos;
  if (src.charCodeAt(pos) !== 0x7b /* { */ || src[pos + 1] !== "#") return false;
  const m = /^\{#([^\s}]+)[^}]*\}/.exec(src.slice(pos, state.posMax));
  if (!m) return false;
  if (!silent) state.push("tmd_anchor", "", 0).content = m[1];
  state.pos += m[0].length;
  return true;
}

/** `@key` when key is a label of the note or holds a `:`. `\@` is a literal @. */
function atRef(state: StateInline, silent: boolean): boolean {
  const src = state.src;
  const pos = state.pos;
  if (src.charCodeAt(pos) !== 0x40 /* @ */) return false;
  const prev = pos > 0 ? src[pos - 1] : " ";
  if (/[\p{L}\p{N}_.]/u.test(prev)) return false; // e-mail addresses
  const m = /^@([\p{L}\p{N}_][\p{L}\p{N}_:.\-/]*[\p{L}\p{N}_])/u.exec(src.slice(pos, state.posMax)) ??
    /^@([\p{L}\p{N}_])/u.exec(src.slice(pos, state.posMax));
  if (!m) return false;
  const env = state.env as { texmark?: TexmarkEnv };
  const key = m[1];
  if (!key.includes(":") && !env.texmark?.labels.has(key)) return false;
  if (!silent) state.push("tmd_ref", "", 0).content = key;
  state.pos += m[0].length;
  return true;
}

/** `[@a; @b, p. 3]`, `[see @key]`: citations (labels inside give references). */
function citation(state: StateInline, silent: boolean): boolean {
  const src = state.src;
  const pos = state.pos;
  if (src.charCodeAt(pos) !== 0x5b /* [ */) return false;
  const end = src.indexOf("]", pos);
  if (end < 0 || end > state.posMax) return false;
  const inner = src.slice(pos + 1, end);
  if (!/(^|[\s;])@[\p{L}\p{N}_]/u.test(inner)) return false;
  if (src[end + 1] === "(" || src[end + 1] === "[") return false; // a link
  if (!silent) {
    const tok = state.push("tmd_cite", "", 0);
    (tok as { meta: unknown }).meta = inner.split(";").map((part) => {
      const m = /^\s*(.*?)@([\p{L}\p{N}_][\p{L}\p{N}_:.\-/]*[\p{L}\p{N}_]|[\p{L}\p{N}_])\s*(?:,\s*(.*?))?\s*$/u.exec(part);
      return m ? { pre: m[1].trim(), key: m[2], post: (m[3] ?? "").trim() } : { pre: part.trim(), key: "", post: "" };
    });
  }
  state.pos = end + 1;
  return true;
}

/** `text^[note]`: a footnote. */
function inlineFootnote(state: StateInline, silent: boolean): boolean {
  const src = state.src;
  const pos = state.pos;
  if (src.charCodeAt(pos) !== 0x5e /* ^ */ || src[pos + 1] !== "[") return false;
  let depth = 0;
  let end = -1;
  for (let i = pos + 1; i < state.posMax; i++) {
    if (src[i] === "\\") {
      i++;
      continue;
    }
    if (src[i] === "[") depth++;
    else if (src[i] === "]" && --depth === 0) {
      end = i;
      break;
    }
  }
  if (end < 0) return false;
  if (!silent) pushFootnote(state, pos + 2, end);
  state.pos = end + 1;
  return true;
}

function pushFootnote(state: StateInline, from: number, to: number) {
  const env = state.env as { texmark?: TexmarkEnv };
  const notes = env.texmark?.footnotes;
  const n = notes ? notes.length + 1 : 1;
  const html = state.md.renderInline(state.src.slice(from, to), state.env);
  notes?.push(html);
  state.push("tmd_fnref", "", 0).content = String(n);
}

/** Text commands: inner text is parsed as prose. */
const WRAP: Record<string, [string, string]> = {
  emph: ["<em>", "</em>"],
  textit: ["<em>", "</em>"],
  textsl: ["<em>", "</em>"],
  textbf: ["<strong>", "</strong>"],
  textsc: ['<span class="tmd-sc">', "</span>"],
  texttt: ["<code>", "</code>"],
  textrm: ["<span>", "</span>"],
  textsf: ['<span class="tmd-sf">', "</span>"],
  underline: ["<u>", "</u>"],
  mbox: ["<span>", "</span>"],
  text: ["<span>", "</span>"],
  textup: ["<span>", "</span>"],
  textnormal: ["<span>", "</span>"],
};

const REF_CMDS = new Set(["ref", "eqref", "cref", "Cref", "autoref", "pageref", "nameref"]);
const CITE_CMDS = new Set(["cite", "citep", "citet", "citealp", "citealt", "parencite", "textcite", "autocite"]);
const SYMBOLS: Record<string, string> = {
  LaTeX: "LaTeX", TeX: "TeX", ldots: "…", dots: "…", textendash: "–", textemdash: "—",
  S: "§", P: "¶", dag: "†", ddag: "‡", copyright: "©", textregistered: "®", qquad: "\u2003\u2003",
  quad: "\u2003", noindent: "", par: "", smallskip: "", medskip: "", bigskip: "", newline: "",
  clearpage: "", newpage: "", centering: "", today: "",
};

function latexCommand(state: StateInline, silent: boolean): boolean {
  const src = state.src;
  const pos = state.pos;
  if (src.charCodeAt(pos) !== 0x5c /* \ */) return false;
  if (src[pos + 1] === "\\") {
    if (!silent) state.push("hardbreak", "br", 0);
    state.pos += 2;
    return true;
  }
  const m = /^\\([A-Za-z]+)\*?/.exec(src.slice(pos, state.posMax));
  if (!m) return false;
  const name = m[1];
  let i = pos + m[0].length;
  const env = state.env as { texmark?: TexmarkEnv };

  if (name in WRAP) {
    const g = group(src, i);
    if (!g || g[1] > state.posMax) return false;
    if (!silent) {
      state.push("html_inline", "", 0).content = WRAP[name][0];
      const oldMax = state.posMax;
      const start = src.indexOf("{", i) + 1;
      state.pos = start;
      state.posMax = g[1] - 1;
      state.md.inline.tokenize(state);
      state.posMax = oldMax;
      state.push("html_inline", "", 0).content = WRAP[name][1];
    }
    state.pos = g[1];
    return true;
  }
  if (name === "label") {
    const g = group(src, i);
    if (!g) return false;
    if (!silent) state.push("tmd_anchor", "", 0).content = g[0].trim();
    state.pos = g[1];
    return true;
  }
  if (REF_CMDS.has(name)) {
    const g = group(src, i);
    if (!g) return false;
    if (!silent) {
      const keys = g[0].split(",").map((k) => k.trim()).filter(Boolean);
      keys.forEach((key, n) => {
        if (n) state.push("text", "", 0).content = ", ";
        const tok = state.push("tmd_ref", "", 0);
        tok.content = key;
        (tok as { meta: unknown }).meta = { bare: name === "ref" || name === "eqref" || name === "pageref", eq: name === "eqref" };
      });
    }
    state.pos = g[1];
    return true;
  }
  if (CITE_CMDS.has(name)) {
    const opt = optional(src, i);
    if (opt) i = opt[1];
    const g = group(src, i);
    if (!g) return false;
    if (!silent) {
      const keys = g[0].split(",").map((k) => k.trim()).filter(Boolean);
      (state.push("tmd_cite", "", 0) as { meta: unknown }).meta = keys.map((key, n) => ({ pre: "", key, post: n === keys.length - 1 && opt ? opt[0] : "" }));
    }
    state.pos = g[1];
    return true;
  }
  if (name === "footnote") {
    const g = group(src, i);
    if (!g) return false;
    if (!silent) pushFootnote(state, src.indexOf("{", i) + 1, g[1] - 1);
    state.pos = g[1];
    return true;
  }
  if (name === "url") {
    const g = group(src, i);
    if (!g) return false;
    if (!silent) state.push("html_inline", "", 0).content = `<a href="${escapeHtml(g[0])}">${escapeHtml(g[0])}</a>`;
    state.pos = g[1];
    return true;
  }
  if (name === "href") {
    const u = group(src, i);
    const t = u && group(src, u[1]);
    if (!u || !t) return false;
    if (!silent) {
      state.push("html_inline", "", 0).content = `<a href="${escapeHtml(u[0])}">`;
      state.push("html_inline", "", 0).content = state.md.renderInline(t[0], state.env);
      state.push("html_inline", "", 0).content = "</a>";
    }
    state.pos = t[1];
    return true;
  }
  if (name in SYMBOLS) {
    if (!silent && SYMBOLS[name]) state.pending += SYMBOLS[name];
    state.pos = i;
    // \LaTeX{} and \today{}
    if (src.startsWith("{}", state.pos)) state.pos += 2;
    return true;
  }
  void env;
  return false;
}

/** `~` (a non-breaking space), `--` and `---` (dashes), ``quotes''. */
function typography(state: CoreState) {
  for (const blk of state.tokens) {
    if (blk.type !== "inline" || !blk.children) continue;
    for (const t of blk.children) {
      if (t.type !== "text") continue;
      t.content = t.content
        .replace(/---/g, "—")
        .replace(/--/g, "–")
        .replace(/``/g, "“")
        .replace(/''/g, "”")
        .replace(/(^|[^\\])~/g, "$1\u00a0");
    }
  }
}

// ---------- block rules ----------

/** `$$ ... $$ {#eq:x}`, `\[ ... \]` and \begin{equation}... as display maths. */
function mathBlock(state: StateBlock, startLine: number, endLine: number, silent: boolean): boolean {
  const lineText = (n: number) => state.src.slice(state.bMarks[n] + state.tShift[n], state.eMarks[n]);
  if (state.sCount[startLine] - state.blkIndent >= 4) return false;
  const first = lineText(startLine);
  let open: string;
  let close: RegExp;
  let env: string | null = null;
  if (first.startsWith("$$")) {
    open = "$$";
    close = /\$\$\s*(\{#([^\s}]+)[^}]*\})?\s*$/;
  } else if (first.startsWith("\\[")) {
    open = "\\[";
    close = /\\\]\s*(\{#([^\s}]+)[^}]*\})?\s*$/;
  } else {
    const m = /^\\begin\{([A-Za-z]+\*?)\}/.exec(first);
    if (!m || !MATH_ENVS.has(m[1])) return false;
    env = m[1];
    open = "";
    close = new RegExp(`\\\\end\\{${env.replace("*", "\\*")}\\}\\s*(\\{#([^\\s}]+)[^}]*\\})?\\s*$`);
  }
  // Find the closing line (may be the first line).
  let line = startLine;
  let found = false;
  const firstRest = first.slice(open.length);
  if (close.test(firstRest) && (env || firstRest.trim().length > 0)) found = true;
  while (!found) {
    line++;
    if (line >= endLine) return false;
    if (close.test(lineText(line))) found = true;
  }
  if (silent) return true;
  const all = state.getLines(startLine, line + 1, state.tShift[startLine], false).trimEnd();
  const lm = close.exec(all);
  const label = lm?.[2] ?? null;
  let tex = all.slice(0, lm ? all.length - lm[0].length : all.length);
  if (env) tex += `\\end{${env}}`;
  else tex = tex.slice(open.length);
  const tok = state.push("math_block", "math", 0);
  tok.content = tex;
  (tok as { meta: unknown }).meta = { env, label };
  tok.map = [startLine, line + 1];
  tok.block = true;
  state.line = line + 1;
  return true;
}

/** Lines that define things (\newcommand, \usepackage) or open/close prose environments: hidden. */
function hiddenLines(state: StateBlock, startLine: number, endLine: number, silent: boolean): boolean {
  const lineText = (n: number) => state.src.slice(state.bMarks[n] + state.tShift[n], state.eMarks[n]);
  const first = lineText(startLine);
  const env = /^\\(begin|end)\{([A-Za-z]+\*?)\}(\[[^\]]*\])?\s*(%.*)?$/.exec(first);
  if (env && PROSE_ENVS.has(env[2])) {
    if (!silent) state.line = startLine + 1;
    return true;
  }
  if (!DEFINITION_RE.test(first)) return false;
  if (silent) return true;
  // Follow braces over several lines.
  let depth = 0;
  let line = startLine;
  for (; line < endLine; line++) {
    const t = lineText(line).replace(/\\[{}]/g, "").replace(/(^|[^\\])%.*$/, "$1");
    for (const c of t) depth += c === "{" ? 1 : c === "}" ? -1 : 0;
    if (depth <= 0) break;
  }
  state.line = Math.min(line, endLine - 1) + 1;
  return true;
}

/** A line that is only a `%` comment, at the start of a block, in a .tmd note. Inside a paragraph the inline rule drops it. */
function commentLine(state: StateBlock, startLine: number, _endLine: number, silent: boolean): boolean {
  if (!tmdNote(state.env)) return false;
  const first = state.src.slice(state.bMarks[startLine] + state.tShift[startLine], state.eMarks[startLine]);
  if (!first.startsWith("%")) return false;
  if (!silent) state.line = startLine + 1;
  return true;
}

/** Raw LaTeX environments TeXmark leaves alone (tikzpicture, tabular...): shown as source. */
function rawEnv(state: StateBlock, startLine: number, endLine: number, silent: boolean): boolean {
  const lineText = (n: number) => state.src.slice(state.bMarks[n] + state.tShift[n], state.eMarks[n]);
  if (state.sCount[startLine] - state.blkIndent >= 4) return false;
  const m = /^\\begin\{([A-Za-z]+\*?)\}/.exec(lineText(startLine));
  if (!m) return false;
  const name = m[1];
  if (MATH_ENVS.has(name) || PROSE_ENVS.has(name) || kindOf(name) || name === "proof" || /^(itemize|enumerate|description|figure|table)\*?$/.test(name))
    return false;
  const endRe = new RegExp(`\\\\end\\{${name.replace("*", "\\*")}\\}`);
  let line = startLine;
  let depth = 0;
  const beginRe = new RegExp(`\\\\begin\\{${name.replace("*", "\\*")}\\}`, "g");
  for (; line < endLine; line++) {
    const t = lineText(line);
    depth += (t.match(beginRe) ?? []).length;
    if (endRe.test(t)) depth -= (t.match(new RegExp(endRe.source, "g")) ?? []).length;
    if (depth <= 0) break;
  }
  if (line >= endLine) line = endLine - 1;
  if (silent) return true;
  const tok = state.push("tmd_raw", "pre", 0);
  tok.content = state.getLines(startLine, line + 1, state.tShift[startLine], false).trimEnd();
  (tok as { meta: unknown }).meta = { env: name };
  tok.map = [startLine, line + 1];
  tok.block = true;
  state.line = line + 1;
  return true;
}

interface Opening {
  name: string;
  title: string | null;
  label: string | null;
  /** `:::` fence or \begin{...}. */
  fence: boolean;
}

/** Parses `::: theorem [Title] {#id}`, `::: {#id .theorem}` or `\begin{theorem}[Title]\label{id}`. */
export function parseOpening(text: string): Opening | null {
  let m = /^:::+\s*\{([^}]*)\}\s*$/.exec(text);
  if (m) {
    const cls = /(?:^|\s)\.([A-Za-z]+\*?)/.exec(m[1]);
    const id = /(?:^|\s)#([^\s}]+)/.exec(m[1]);
    if (!cls) return null;
    return { name: cls[1], title: null, label: id?.[1] ?? null, fence: true };
  }
  m = /^:::+\s*([A-Za-z]+\*?)\s*(?:\[(.*)\])?\s*(?:\{([^}]*)\})?\s*$/.exec(text);
  if (m) {
    const id = m[3] ? /(?:^|\s)#([^\s}]+)/.exec(m[3]) : null;
    return { name: m[1], title: m[2]?.trim() || null, label: id?.[1] ?? null, fence: true };
  }
  m = /^\\begin\{([A-Za-z]+\*?)\}\s*(?:\[(.*?)\])?\s*(?:\\label\{([^}]+)\})?\s*$/.exec(text);
  if (m && (kindOf(m[1]) || m[1] === "proof")) return { name: m[1], title: m[2]?.trim() || null, label: m[3] ?? null, fence: false };
  return null;
}

/** `::: kind` ... `:::` and \begin{theorem} ... \end{theorem}, nested. */
function theoremBlock(state: StateBlock, startLine: number, endLine: number, silent: boolean): boolean {
  const lineText = (n: number) => state.src.slice(state.bMarks[n] + state.tShift[n], state.eMarks[n]).trimEnd();
  if (state.sCount[startLine] - state.blkIndent >= 4) return false;
  const open = parseOpening(lineText(startLine));
  if (!open) return false;
  if (silent) return true;
  // Find the matching close.
  let depth = 1;
  let line = startLine + 1;
  const endEnv = new RegExp(`^\\\\end\\{${open.name.replace("*", "\\*")}\\}\\s*$`);
  let inFence = false;
  for (; line < endLine; line++) {
    const t = lineText(line);
    if (/^(```|~~~)/.test(t)) inFence = !inFence;
    if (inFence) continue;
    if (state.sCount[line] < state.blkIndent) break;
    if (open.fence) {
      if (/^:::+\s*$/.test(t)) depth--;
      else if (/^:::+\s*\S/.test(t)) depth++;
    } else {
      if (endEnv.test(t)) depth--;
      else if (parseOpening(t)?.name === open.name) depth++;
    }
    if (depth === 0) break;
  }
  const closed = depth === 0;
  const oldParent = state.parentType;
  const oldLineMax = state.lineMax;
  state.parentType = "container" as typeof state.parentType;
  state.lineMax = line;
  const o = state.push("tmd_block_open", "div", 1);
  (o as { meta: unknown }).meta = open;
  o.block = true;
  o.map = [startLine, line];
  state.md.block.tokenize(state, startLine + 1, line);
  const c = state.push("tmd_block_close", "div", -1);
  (c as { meta: unknown }).meta = open;
  c.block = true;
  state.parentType = oldParent;
  state.lineMax = oldLineMax;
  state.line = closed ? line + 1 : line;
  return true;
}

// ---------- numbering pass ----------

/** Reads `{#id}`, `{-}` and `{.unnumbered}` at the end of a heading. */
function headingAttrs(inline: Token): { label: string | null; unnumbered: boolean } {
  const m = /\s*\{([^}]*)\}\s*$/.exec(inline.content);
  if (!m || !/(^|\s)(#[^\s}]+|-|\.unnumbered)(\s|$)/.test(m[1])) return { label: null, unnumbered: false };
  inline.content = inline.content.slice(0, m.index);
  const id = /(?:^|\s)#([^\s}]+)/.exec(m[1]);
  return { label: id?.[1] ?? null, unnumbered: /(^|\s)(-|\.unnumbered)(\s|$)/.test(m[1]) };
}

/**
 * Gives sections, theorem blocks and equations their numbers before the inline
 * rules run, so @refs anywhere in the note know them: sections 1, 1.1, ...;
 * theorem kinds share one counter within the section (`numbering: global`
 * drops the section); equations count through the note.
 */
function numberCore(state: CoreState) {
  const env = state.env as { texmark?: TexmarkEnv; texmarkNumbering?: string; texmarkSections?: boolean };
  const tm = env.texmark;
  // A title rendered on its own (renderInline) must not count again.
  if (!tm || state.inlineMode) return;
  // Plain Markdown notes keep their headings as written, and count theorems through the note.
  const numberSections = env.texmarkSections === true;
  const global = env.texmarkNumbering === "global" || !numberSections;
  const secs = [0, 0, 0, 0, 0];
  let thm = 0;
  tm.eq = 0;
  const toks = state.tokens;
  for (let i = 0; i < toks.length; i++) {
    const t = toks[i];
    if (t.type === "heading_open") {
      const level = Number(t.tag.slice(1));
      const attrs = headingAttrs(toks[i + 1]);
      const { unnumbered } = attrs;
      const label = attrs.label ?? /\\label\s*\{([^}]+)\}/.exec(toks[i + 1].content)?.[1] ?? null;
      let num = "";
      if (numberSections && !unnumbered && level <= 3) {
        secs[level - 1]++;
        for (let k = level; k < secs.length; k++) secs[k] = 0;
        num = secs.slice(0, level).join(".");
        if (level === 1 && !global) thm = 0;
      }
      (t as { meta: unknown }).meta = { num, label };
      if (label) tm.labels.set(label, { kind: "section", num: num || (numberSections ? "?" : inlineTextOf(toks[i + 1].content)) });
    } else if (t.type === "tmd_block_open") {
      const open = t.meta as unknown as Opening;
      const kind = kindOf(open.name);
      let num = "";
      if (kind && !open.name.endsWith("*")) {
        thm++;
        num = global ? String(thm) : `${secs[0]}.${thm}`;
      }
      (t as { meta: unknown }).meta = { ...open, kind, num };
      if (kind && num) {
        // \label{...} in the block's own text counts too (not in nested blocks).
        const labels = open.label ? [open.label] : [];
        for (let j = i + 1, depth = 1; j < toks.length && depth > 0; j++) {
          if (toks[j].type === "tmd_block_open") depth++;
          else if (toks[j].type === "tmd_block_close") depth--;
          else if (depth === 1 && toks[j].type === "inline") {
            for (const l of toks[j].content.matchAll(/\\label\s*\{([^}]+)\}/g)) labels.push(l[1]);
          }
        }
        for (const l of labels) tm.labels.set(l, { kind, num });
      }
    } else if (t.type === "math_block") {
      const meta = t.meta as unknown as { env: string | null; label: string | null };
      (t.meta as unknown as { prepared?: string }).prepared = prepareDisplay(t.content, meta.env, meta.label, tm);
    }
  }
}

// ---------- renderers ----------

function anchorId(label: string): string {
  return `tmd-${label}`;
}

export function texmarkPlugin(md: MD) {
  md.inline.ruler.before("escape", "tmd_math_inline", mathInline);
  md.inline.ruler.before("escape", "tmd_command", latexCommand);
  md.inline.ruler.before("link", "tmd_cite", citation);
  md.inline.ruler.before("emphasis", "tmd_footnote", inlineFootnote);
  md.inline.ruler.push("tmd_comment", comment);
  md.inline.ruler.push("tmd_attr", attrBrace);
  md.inline.ruler.push("tmd_ref", atRef);
  md.block.ruler.before("fence", "tmd_math_block", mathBlock, { alt: ["paragraph", "reference", "blockquote", "list"] });
  md.block.ruler.before("fence", "tmd_theorem", theoremBlock, { alt: ["paragraph", "reference", "blockquote", "list"] });
  md.block.ruler.before("fence", "tmd_hidden", hiddenLines, { alt: ["paragraph", "reference", "blockquote", "list"] });
  md.block.ruler.before("fence", "tmd_comment", commentLine);
  md.block.ruler.before("fence", "tmd_raw", rawEnv, { alt: ["paragraph", "reference", "blockquote", "list"] });
  md.core.ruler.after("block", "tmd_number", numberCore);
  md.core.ruler.after("inline", "tmd_typography", typography);

  const macrosOf = (env: unknown) => (env as { texmark?: TexmarkEnv }).texmark?.macros ?? {};

  md.renderer.rules.math_inline = (tokens, idx, _o, env) => renderTex(tokens[idx].content, false, macrosOf(env));
  md.renderer.rules.math_block = (tokens, idx, _o, env) => {
    const t = tokens[idx];
    const meta = t.meta as unknown as { env: string | null; label: string | null; prepared?: string };
    const tex = meta.prepared ?? t.content;
    const ids = labelsIn(t.content).concat(meta.label ? [meta.label] : []);
    const anchors = ids.map((l) => `<span id="${escapeHtml(anchorId(l))}"></span>`).join("");
    return `<div class="tmd-display"${t.map ? ` data-line="${t.map[0]}"` : ""}>${anchors}${renderTex(tex, true, macrosOf(env))}</div>\n`;
  };
  md.renderer.rules.tmd_raw = (tokens, idx) => {
    const t = tokens[idx];
    const name = escapeHtml((t.meta as unknown as { env: string }).env);
    return `<div class="tmd-raw"><div class="tmd-raw-label">${name} (shown in the PDF)</div><pre><code>${escapeHtml(t.content)}</code></pre></div>\n`;
  };
  md.renderer.rules.tmd_anchor = (tokens, idx) => `<span class="tmd-anchor" id="${escapeHtml(anchorId(tokens[idx].content))}"></span>`;
  md.renderer.rules.tmd_ref = (tokens, idx, _o, env) => {
    const t = tokens[idx];
    const key = t.content;
    const info = (env as { texmark?: TexmarkEnv }).texmark?.labels.get(key);
    const meta = (t.meta ?? {}) as { bare?: boolean; eq?: boolean };
    const text = info ? (meta.bare ? info.num.replace(/^\((.*)\)$/, meta.eq ? "($1)" : "$1") : refText(info)) : `??`;
    const cls = info ? "tmd-ref" : "tmd-ref is-unresolved";
    return `<a class="${cls}" href="#${escapeHtml(anchorId(key))}" data-ref="${escapeHtml(key)}" title="${escapeHtml(key)}">${escapeHtml(text)}</a>`;
  };
  md.renderer.rules.tmd_cite = (tokens, idx, _o, env) => {
    const parts = tokens[idx].meta as unknown as { pre: string; key: string; post: string }[];
    const labels = (env as { texmark?: TexmarkEnv }).texmark?.labels;
    // Each part on its own, as texmark.js decides \cref or \cite: a label of
    // the note, or any key with a colon, is a reference; the rest citations.
    const isRef = (key: string) => !!key && (labels?.has(key) || key.includes(":"));
    const ref = (p: { pre: string; key: string; post: string }) => {
      const info = labels?.get(p.key);
      const cls = info ? "tmd-ref" : "tmd-ref is-unresolved";
      const link = `<a class="${cls}" href="#${escapeHtml(anchorId(p.key))}" data-ref="${escapeHtml(p.key)}" title="${escapeHtml(p.key)}">${escapeHtml(info ? refText(info) : "??")}</a>`;
      return `${p.pre ? escapeHtml(p.pre) + " " : ""}${link}${p.post ? ", " + escapeHtml(p.post) : ""}`;
    };
    const cites = (ps: { pre: string; key: string; post: string }[]) => {
      const pre = ps[0]?.pre ? escapeHtml(ps[0].pre) + " " : "";
      const keys = ps.map((p) => `<span class="tmd-cite-key">${escapeHtml(p.key)}</span>${p.post ? ", " + escapeHtml(p.post) : ""}`).join("; ");
      return `${pre}<span class="tmd-cite" title="Citation">[${keys}]</span>`;
    };
    if (parts.every((p) => isRef(p.key))) return parts.map(ref).join("; ");
    if (!parts.some((p) => isRef(p.key))) return cites(parts);
    return parts.map((p) => (isRef(p.key) ? ref(p) : cites([p]))).join(", ");
  };
  md.renderer.rules.tmd_fnref = (tokens, idx) => {
    const n = tokens[idx].content;
    return `<sup class="tmd-fnref"><a href="#tmd-fn-${n}" id="tmd-fnref-${n}">${n}</a></sup>`;
  };
  // Titles are rendered with the note's env (its macros and labels); numbering skips inline renders.
  md.renderer.rules.tmd_block_open = (tokens, idx, _o, env) => {
    const t = tokens[idx];
    const meta = t.meta as unknown as Opening & { kind: string | null; num: string };
    const name = meta.name.replace(/\*$/, "");
    const id = meta.label ? ` id="${escapeHtml(anchorId(meta.label))}"` : "";
    const line = t.map ? ` data-line="${t.map[0]}"` : "";
    if (name === "proof") {
      const head = meta.title ? md.renderInline(meta.title, env) : "Proof";
      return `<div class="tmd-proof"${id}${line}><span class="tmd-head">${head}.</span> `;
    }
    if (!meta.kind) return `<div class="tmd-env tmd-env-${escapeHtml(name)}"${id}${line}>`;
    const style = PLAIN_KINDS.has(meta.kind) ? "plain" : meta.kind === "remark" || meta.kind === "note" ? "remark" : "definition";
    const title = meta.title ? ` (${md.renderInline(meta.title, env)})` : "";
    const head = `${KINDS[meta.kind]}${meta.num ? " " + meta.num : ""}`;
    return `<div class="tmd-thm tmd-${style} tmd-kind-${meta.kind}"${id}${line}><span class="tmd-head">${head}${title}.</span> `;
  };
  md.renderer.rules.tmd_block_close = (tokens, idx) => {
    const meta = tokens[idx].meta as unknown as Opening;
    return "</div>\n";
  };
  md.renderer.rules.heading_open = (tokens, idx, opts, _env, self) => {
    const t = tokens[idx];
    const meta = (t.meta ?? {}) as { num?: string; label?: string | null };
    if (meta.label) t.attrSet("id", anchorId(meta.label));
    const open = self.renderToken(tokens, idx, opts);
    return meta.num ? `${open}<span class="tmd-secnum">${meta.num}</span> ` : open;
  };
}

/** A fresh env for one render: macros and labels of the note, its numbering setting, and whether it is a .tmd note (`sections`: numbered sections, `%` comments). */
export function texmarkEnv(
  src: string,
  numbering?: string,
  sections = false,
): { texmark: TexmarkEnv; texmarkNumbering?: string; texmarkSections: boolean } {
  return { texmark: { macros: collectMacros(src), labels: new Map(), footnotes: [], eq: 0 }, texmarkNumbering: numbering, texmarkSections: sections };
}

/** Heading text without Markdown and LaTeX marks, for references to unnumbered sections. */
function inlineTextOf(s: string): string {
  return s.replace(/\\label\{[^}]*\}/g, "").replace(/[*_`]/g, "").trim();
}

/** The footnotes collected while rendering, as a list for the end of the note. */
export function footnotesHtml(env: { texmark?: TexmarkEnv }): string {
  const notes = env.texmark?.footnotes ?? [];
  if (!notes.length) return "";
  const items = notes.map((n, i) => `<li id="tmd-fn-${i + 1}">${n} <a href="#tmd-fnref-${i + 1}" class="tmd-fnback">↩</a></li>`).join("");
  return `<section class="tmd-footnotes"><ol>${items}</ol></section>`;
}

/** `numbering:` in the frontmatter, if any. */
export function numberingOf(frontmatter: string | null): string | undefined {
  const m = frontmatter ? /^numbering:\s*["']?([A-Za-z]+)/m.exec(frontmatter) : null;
  return m?.[1];
}

/**
 * The title block of a TeXmark note from its frontmatter (title, author,
 * date, abstract), or "" when it has none of them. Uses texmark.js's own
 * YAML reader, so it reads the frontmatter as Export does.
 */
export function titleBlockHtml(frontmatter: string, md: MD, env: Record<string, unknown>): string {
  let meta: Record<string, unknown>;
  try {
    meta = texmark.parseFrontMatter(`---\n${frontmatter}\n---\n`);
  } catch {
    return "";
  }
  if (!meta || !(meta.title || meta.author || meta.abstract)) return "";
  // HTML in the frontmatter is text: TeXmark values are LaTeX, not HTML.
  const inline = (v: unknown) => md.renderInline(String(v).replace(/</g, "&lt;"), env);
  const authors = ([] as unknown[]).concat(meta.author ?? []).map((a) => {
    if (a && typeof a === "object") {
      const o = a as Record<string, unknown>;
      const aff = o.affiliation ?? o.affiliations ?? o.affil ?? o.institute ?? o.institution ?? o.address;
      const affs = ([] as unknown[]).concat(aff ?? []).map((x) => `<span class="tmd-affil">${inline(x)}</span>`).join("");
      return `<span class="tmd-author">${inline(o.name ?? "")}${affs}</span>`;
    }
    return `<span class="tmd-author">${inline(a)}</span>`;
  });
  let out = '<header class="tmd-titleblock">';
  if (meta.title) out += `<div class="tmd-title">${inline(meta.title)}</div>`;
  if (authors.length) out += `<div class="tmd-authors">${authors.join("")}</div>`;
  if (meta.date) out += `<div class="tmd-date">${meta.date === "today" ? new Date().toLocaleDateString() : inline(meta.date)}</div>`;
  if (meta.abstract) out += `<div class="tmd-abstract"><span class="tmd-head">Abstract.</span> ${md.render(String(meta.abstract).replace(/</g, "&lt;"), env)}</div>`;
  return out + "</header>";
}
