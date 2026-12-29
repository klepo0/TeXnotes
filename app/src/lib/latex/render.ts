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
}

/**
 * Comments masked out with spaces, so that a commented-out \input is not
 * followed; offsets stay those of `src`.
 */
function maskComments(src: string): string {
  return src.replace(/(^|[^\\])((?:\\\\)*)%[^\n]*/g, (m, pre: string, bs: string) => pre + bs + " ".repeat(m.length - pre.length - bs.length));
}

const INPUT_RE = /\\(input|include|subfile)(?![a-zA-Z@])\s*(?:\{([^{}]*)\}|([^\s{}\\%]+))/g;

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
    const masked = maskComments(text);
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
      // \include starts a new page; on screen a paragraph break is enough.
      const inner = await expand(body, depth + 1, [...stack, found]);
      out += m[1] === "include" ? `\n\n${inner}\n\n` : inner;
    }
    return out + text.slice(last);
  }

  let text = await expand(main, 0, [path]);

  // The author's own packages beside the paper (\usepackage{mymacros} with
  // mymacros.sty there): their definitions follow the \usepackage.
  {
    const masked = maskComments(text);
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
  if (/\\(bibliography|printbibliography)\b/.test(maskComments(text)) && !/\\begin\{thebibliography\}/.test(text)) {
    const bbl = path.replace(/\.[^./]*$/, "") + ".bbl";
    const list = src.exists(bbl) ? await src.read(bbl) : null;
    if (list != null) {
      files.push(bbl);
      const masked = maskComments(text);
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
  return { html: out.html, title: out.title, files: joined.files, warnings: [...joined.warnings, ...out.warnings] };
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
