// LaTeX documents (.tex files of the notebook) drawn as a page: the
// converter is TeXglass's, from its last MIT version (vendor/texglass.mjs),
// with KaTeX for the maths. This file joins a paper's pieces before that:
// \input and \include of other files of the notebook, and the .bbl that
// BibTeX left beside the paper for \bibliography.

import DOMPurify from "dompurify";
import texglass from "./vendor/texglass.mjs";
import { renderTex } from "../texmark/render";
import { extension, parent, resolveRelative } from "../paths";

export { isLatex } from "../paths";

/** Files \input reaches through: past this, a loop or a runaway paper. */
const MAX_DEPTH = 16;
const MAX_PIECES = 400;

/** Image types the page can show, tried in this order for \includegraphics{plot}. */
const IMAGE_EXTS = ["png", "jpg", "jpeg", "svg", "gif", "webp"];

export interface LatexSources {
  /** The text of a file of the notebook, or null if there is none (or it is not text). */
  read(path: string): Promise<string | null>;
  /** True if the notebook holds this file. */
  exists(path: string): boolean;
  /** URL the page loads a notebook image from. */
  imageUrl(path: string): string;
}

export interface LatexPage {
  html: string;
  title: string | null;
  /** Files the page was made from, the main file first: a change to any of them draws it again. */
  files: string[];
  warnings: string[];
  /** A plugin's stylesheet and script for this page: it is then drawn in a sandboxed frame (PluginFrame). */
  css?: string;
  script?: string;
  /** The plugin that drew the page, if one did. */
  drawnBy?: string;
}

/** Environments whose body LaTeX prints as it is: nothing in them is followed. */
const LITERAL_ENVS = /^(?:verbatim\*?|Verbatim\*?|lstlisting|minted|comment|alltt)$/;

/**
 * `src` with what LaTeX does not read as commands blanked out with spaces:
 * comments, \verb and \lstinline examples and verbatim-like environments.
 * Offsets (and newlines) stay those of `src`, so a match found in the
 * result can be cut out of `src`.
 */
export function maskLiterals(src: string): string {
  const out = src.split("");
  const blank = (from: number, to: number) => {
    for (let k = from; k < to; k++) if (out[k] !== "\n") out[k] = " ";
  };
  let i = 0;
  while (i < src.length) {
    const c = src[i];
    if (c === "%") {
      const e = src.indexOf("\n", i);
      const end = e < 0 ? src.length : e;
      blank(i, end);
      i = end;
      continue;
    }
    if (c !== "\\") {
      i++;
      continue;
    }
    const name = /^\\([a-zA-Z@]+)\*?/.exec(src.slice(i, i + 40));
    if (!name) {
      i += 2; // \% \\ \{ and the like
      continue;
    }
    const after = i + name[0].length;
    if (name[1] === "verb" || name[1] === "lstinline") {
      let j = after;
      if (name[1] === "lstinline" && src[j] === "[") j = Math.max(j, src.indexOf("]", j) + 1);
      const open = src[j];
      if (open && !/[\s a-zA-Z]/.test(open)) {
        const close = open === "{" ? "}" : open;
        const e = src.indexOf(close, j + 1);
        const nl = src.indexOf("\n", j + 1);
        // \verb ends on its line in LaTeX; an unclosed one stops there.
        const end = e < 0 || (nl >= 0 && nl < e) ? (nl < 0 ? src.length : nl) : e + 1;
        blank(i, end);
        i = end;
        continue;
      }
    } else if (name[1] === "begin") {
      const env = /^\s*\{([^{}]*)\}/.exec(src.slice(after, after + 60));
      if (env && LITERAL_ENVS.test(env[1])) {
        const stop = src.indexOf(`\\end{${env[1]}}`, after);
        const end = stop < 0 ? src.length : stop + env[1].length + 6;
        blank(i, end);
        i = end;
        continue;
      }
    }
    i = after;
  }
  return out.join("");
}

const INPUT_RE = /\\(input|include|subfile)(?![a-zA-Z@])\s*(?:\{([^{}]*)\}|([^\s{}\\%]+))/g;

/** The text between \\begin{document} and \\end{document}, or all of `src` if it has none. */
function documentBody(src: string): string {
  const masked = maskLiterals(src);
  const begin = /\\begin\s*\{document\}/.exec(masked);
  if (!begin) return src;
  const from = begin.index + begin[0].length;
  const end = /\\end\s*\{document\}/.exec(masked.slice(from));
  return src.slice(from, end ? from + end.index : src.length);
}

/** `name` as LaTeX finds it from the main file's folder: as written, then with .tex. */
function candidates(dir: string, name: string, ext: string): string[] {
  const rel = resolveRelative(dir, name.trim().replace(/^\.\//, ""));
  if (!rel) return [];
  return extension(rel) ? [rel, `${rel}.${ext}`] : [`${rel}.${ext}`, rel];
}

/**
 * The main file with the files it \input-s put in their place, and the
 * paper's .bbl in place of \bibliography. Paths are found from the main
 * file's folder, as pdflatex run there does.
 */
export async function joinSources(path: string, src: LatexSources): Promise<{ text: string; files: string[]; warnings: string[] }> {
  const dir = parent(path);
  const files = [path];
  const warnings: string[] = [];
  let pieces = 0;
  const main = await src.read(path);
  if (main == null) throw new Error("This file could not be read as text.");

  async function expand(text: string, depth: number, stack: string[]): Promise<string> {
    const masked = maskLiterals(text);
    let out = "";
    let last = 0;
    for (const m of masked.matchAll(INPUT_RE)) {
      const name = (m[2] ?? m[3] ?? "").trim();
      if (!name) continue;
      const at = m.index!;
      out += text.slice(last, at);
      last = at + m[0].length;
      const found = candidates(dir, name, "tex").find((p) => src.exists(p));
      if (!found) {
        warnings.push(`File "${name}" (\\${m[1]}) is not in the notebook.`);
        continue;
      }
      if (stack.includes(found) || depth >= MAX_DEPTH || ++pieces > MAX_PIECES) {
        warnings.push(`\\${m[1]}{${name}} was not followed: it loops or goes too deep.`);
        continue;
      }
      const body = await src.read(found);
      if (body == null) {
        warnings.push(`File "${name}" could not be read as text.`);
        continue;
      }
      if (!files.includes(found)) files.push(found);
      // A subfile is a document of its own: only its body goes in.
      const own = m[1] === "subfile" ? documentBody(body) : body;
      // \include starts a new page; on screen a paragraph break is enough.
      const inner = await expand(own, depth + 1, [...stack, found]);
      out += m[1] === "include" ? `\n\n${inner}\n\n` : inner;
    }
    return out + text.slice(last);
  }

  let text = await expand(main, 0, [path]);

  // The author's own packages beside the paper (\usepackage{mymacros} with
  // mymacros.sty there): their definitions follow the \usepackage.
  {
    const masked = maskLiterals(text);
    let out = "";
    let last = 0;
    for (const m of masked.matchAll(/\\(?:usepackage|RequirePackage)\s*(?:\[[^\]]*\])?\s*\{([^{}]*)\}/g)) {
      const end = m.index! + m[0].length;
      let defs = "";
      for (const name of m[1].split(",")) {
        const sty = candidates(dir, name, "sty").find((p) => extension(p) === "sty" && src.exists(p));
        if (!sty || files.includes(sty) || ++pieces > MAX_PIECES) continue;
        const body = await src.read(sty);
        if (body == null) continue;
        files.push(sty);
        defs += `\n\\makeatletter\n${body}\n\\makeatother\n`;
      }
      if (!defs) continue;
      out += text.slice(last, end) + defs;
      last = end;
    }
    text = out + text.slice(last);
  }

  // \bibliography{refs}: BibTeX's output, main.bbl, holds the reference list.
  if (/\\(bibliography|printbibliography)\b/.test(maskLiterals(text)) && !/\\begin\{thebibliography\}/.test(maskLiterals(text))) {
    const bbl = path.replace(/\.[^./]*$/, "") + ".bbl";
    const list = src.exists(bbl) ? await src.read(bbl) : null;
    if (list != null) {
      files.push(bbl);
      const masked = maskLiterals(text);
      const m = /\\(?:bibliography\s*\{[^{}]*\}|printbibliography\b(?:\s*\[[^\]]*\])?)/.exec(masked);
      if (m) text = text.slice(0, m.index) + list + text.slice(m.index + m[0].length);
    }
  }
  return { text, files, warnings };
}

/** Where \includegraphics{name} is in the notebook: as written, then with each image type. */
export function findImage(dir: string, name: string, exists: (p: string) => boolean): string | null {
  const rel = resolveRelative(dir, name.trim().replace(/^\.\//, ""));
  if (!rel) return null;
  const ext = extension(rel);
  const tries = IMAGE_EXTS.includes(ext) ? [rel] : [...IMAGE_EXTS.map((e) => `${rel}.${e}`), ...(ext ? IMAGE_EXTS.map((e) => `${rel.slice(0, -ext.length - 1)}.${e}`) : [])];
  return tries.find(exists) ?? null;
}

const PURIFY_OPTS = {
  ADD_ATTR: ["target"],
  ALLOWED_URI_REGEXP: /^(?:(?:https?|mailto|vault):|http:\/\/vault\.localhost\/|#|[^a-z]|[a-z+.-]+(?:[^a-z+.\-:]|$))/i,
  FORBID_TAGS: ["style", "script", "iframe", "form", "input", "button"],
};

/** Commands of a package file that print nothing: not worth a warning when an author's .sty is read. */
const PACKAGE_ONLY = new Set(["ProvidesPackage", "ProvidesFile", "NeedsTeXFormat", "ProcessOptions", "DeclareOption", "ExecuteOptions", "PassOptionsToPackage", "RequirePackage"]);

/** Draw without sanitizing (tests). */
export async function renderLatexUnsafe(path: string, src: LatexSources): Promise<LatexPage> {
  const joined = await joinSources(path, src);
  const dir = parent(path);
  const out = texglass.render(joined.text, {
    renderMath: (tex: string, display: boolean, macros: Record<string, string>) => renderTex(tex, display, macros ?? {}),
    resolveImage: (name: string) => {
      const p = findImage(dir, name, (q) => src.exists(q));
      return p ? src.imageUrl(p) : null;
    },
  });
  const unknown = (out.unknownCommands ?? []).map((c) => c.replace(/^\\/, "")).filter((c) => !PACKAGE_ONLY.has(c)).map((c) => `Unknown command \\${c}: its text is shown without its formatting.`);
  return { html: out.html, title: out.title, files: joined.files, warnings: [...joined.warnings, ...out.warnings, ...unknown] };
}

/** What draws a LaTeX file: the built-in converter, or one put in its place (see setLatexRenderer). */
export type LatexRenderer = (path: string, src: LatexSources) => Promise<LatexPage>;

let renderer: LatexRenderer = renderLatexUnsafe;

/**
 * Put another converter in place of the built-in one (a plugin that draws
 * .tex files), or null to go back to it. Its HTML is sanitized like the
 * built-in one's.
 */
export function setLatexRenderer(r: LatexRenderer | null) {
  renderer = r ?? renderLatexUnsafe;
}

/** The page for the LaTeX file at `path`, sanitized. Needs a DOM (DOMPurify). */
export async function renderLatex(path: string, src: LatexSources): Promise<LatexPage> {
  const page = await renderer(path, src);
  return { ...page, html: DOMPurify.sanitize(page.html, PURIFY_OPTS) as unknown as string };
}
