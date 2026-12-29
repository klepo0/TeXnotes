// Links, headings, tags and frontmatter of a note, for the web version.
// A port of crates/cairn-core/src/parse.rs, which uses a full Markdown
// parser; here code, maths, HTML and Markdown links are found with the
// rules that matter for links and tags, which is what the index needs.

import YAML from "yaml";
import { splitWikilink, trimLink } from "../lib/links";
import type { Heading, LinkKind } from "../lib/types";

export interface Link {
  target: string;
  subpath: string | null;
  display: string | null;
  embed: boolean;
  kind: LinkKind;
  start: number;
  end: number;
  line: number;
}

export interface ParsedNote {
  headings: Heading[];
  links: Link[];
  tags: string[];
  frontmatter: Record<string, unknown> | null;
  aliases: string[];
  bodyStart: number;
}

type Range = [number, number];

/** Split frontmatter off the top: [yaml, body offset], as split_frontmatter. */
export function splitFrontmatter(content: string): [string, number] | null {
  const bom = content.startsWith("\ufeff") ? 1 : 0;
  const top = content.slice(bom);
  const open = top.startsWith("---\n") ? 4 : top.startsWith("---\r\n") ? 5 : 0;
  if (!open) return null;
  const rest = top.slice(open);
  let offset = 0;
  for (const line of rest.split(/(?<=\n)/)) {
    const eol = line.replace(/\r?\n$/, "");
    const trimmed = eol.replace(/[ \t]+$/, "");
    if (trimmed === "---" || trimmed === "...") return [rest.slice(0, offset), bom + open + offset + line.length];
    offset += line.length;
  }
  return null;
}

export function parseFrontmatter(yaml: string): Record<string, unknown> | null {
  if (!yaml.trim()) return {};
  try {
    const v = YAML.parse(yaml, { prettyErrors: false });
    if (v === null || v === undefined) return {};
    return typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

export function frontmatterAliases(fm: Record<string, unknown>): string[] {
  const out: string[] = [];
  const push = (s: string) => {
    s = s.trim();
    if (s && !out.includes(s)) out.push(s);
  };
  for (const key of ["aliases", "alias"]) {
    const v = fm[key];
    if (typeof v === "string") v.split(",").forEach(push);
    else if (typeof v === "number") push(String(v));
    else if (Array.isArray(v)) for (const x of v) if (typeof x === "string") push(x);
      else if (typeof x === "number") push(String(x));
  }
  return out;
}

/** Folded like search text: NFC, lowercase. */
export function fold(text: string): string {
  return text
    .replace(/[\uFE00-\uFE0F]|\uDB40[\uDD00-\uDDEF]/g, "")
    .normalize("NFC")
    .toLowerCase()
    .replace(/i\u0307/g, "i");
}

class LineIndex {
  private starts = [0];
  constructor(s: string) {
    for (let i = s.indexOf("\n"); i >= 0; i = s.indexOf("\n", i + 1)) this.starts.push(i + 1);
  }
  lineOf(offset: number): number {
    let lo = 0;
    let hi = this.starts.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (this.starts[mid] <= offset) lo = mid + 1;
      else hi = mid;
    }
    return lo - 1;
  }
}

function mergeRanges(ranges: Range[]): Range[] {
  ranges.sort((a, b) => a[0] - b[0]);
  const out: Range[] = [];
  for (const r of ranges) {
    const last = out[out.length - 1];
    if (last && r[0] <= last[1]) last[1] = Math.max(last[1], r[1]);
    else out.push([r[0], r[1]]);
  }
  return out;
}

function inRanges(ranges: Range[], pos: number): boolean {
  let lo = 0;
  let hi = ranges.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (ranges[mid][1] <= pos) lo = mid + 1;
    else hi = mid;
  }
  return lo < ranges.length && ranges[lo][0] <= pos;
}

function escaped(s: string, pos: number): boolean {
  let n = 0;
  for (let i = pos - 1; i >= 0 && s[i] === "\\"; i--) n++;
  return n % 2 === 1;
}

function isExternal(url: string): boolean {
  if (url.startsWith("#") || url.startsWith("//")) return true;
  const i = url.indexOf(":");
  if (i <= 1) return false;
  return /^[A-Za-z0-9+.-]+$/.test(url.slice(0, i));
}

const MATH_ENVS = ["equation", "align", "gather", "multline", "flalign", "alignat", "eqnarray", "displaymath", "math"];
const TAG_RE = /(?:^|[\s,;])#([\p{L}\p{M}\p{N}_/-]*[\p{L}_/-][\p{L}\p{M}\p{N}_/-]*)/gmu;
const WIKILINK_RE = /(!?)\[\[([^[\]\n]+?)\]\]/g;
// [text](url "title") and ![alt](url); one level of brackets in the text.
const MD_LINK_RE = /(!?)\[((?:[^[\]\n]|\[[^[\]\n]*\])*)\]\(\s*(<[^>\n]*>|[^\s()<>]+(?:\([^\s()]*\)[^\s()<>]*)*)(?:\s+(?:"[^"\n]*"|'[^'\n]*'|\([^)\n]*\)))?\s*\)/g;

// [label]: url "title", at the start of a line.
const REF_DEF_RE = /^ {0,3}\[((?:[^[\]\n\\]|\\.)+)\]:[ \t]*(<[^>\n]*>|\S+)(?:[ \t]+(?:"[^"\n]*"|'[^'\n]*'|\([^)\n]*\)))?[ \t]*$/gm;
// [text][label], [text][] or [label], not followed by ( or :.
const REF_LINK_RE = /(!?)\[((?:[^[\]\n]|\[[^[\]\n]*\])*)\](?:\[([^[\]\n]*)\])?(?![(:[])/g;

/** Code blocks, code spans, HTML and maths: where links and tags are not looked for. */
function codeAndMath(content: string, bodyStart: number): Range[] {
  const skip: Range[] = [];
  // Fenced code blocks.
  const lines = content.slice(bodyStart).split(/(?<=\n)/);
  let pos = bodyStart;
  let fence: { ch: string; len: number; start: number } | null = null;
  for (const line of lines) {
    const m = /^ {0,3}(`{3,}|~{3,})/.exec(line);
    if (fence) {
      if (m && m[1][0] === fence.ch && m[1].length >= fence.len && /^ {0,3}[`~]+[ \t]*\r?\n?$/.test(line)) {
        skip.push([fence.start, pos + line.length]);
        fence = null;
      }
    } else if (m && !(m[1][0] === "`" && line.slice(m[0].length).includes("`"))) {
      fence = { ch: m[1][0], len: m[1].length, start: pos };
    }
    pos += line.length;
  }
  if (fence) skip.push([fence.start, content.length]);
  const blocks = mergeRanges(skip.slice());
  // Code spans: a run of backticks up to the same run.
  const tick = /`+/g;
  let t: RegExpExecArray | null;
  while ((t = tick.exec(content))) {
    if (t.index < bodyStart || inRanges(blocks, t.index) || escaped(content, t.index)) continue;
    const run = t[0];
    let close = -1;
    for (let i = content.indexOf(run, t.index + run.length); i >= 0; i = content.indexOf(run, i + 1)) {
      if (content[i - 1] !== "`" && content[i + run.length] !== "`") {
        close = i;
        break;
      }
    }
    if (close < 0) continue;
    // A code span does not cross a blank line.
    if (/\n[ \t]*\n/.test(content.slice(t.index, close))) continue;
    skip.push([t.index, close + run.length]);
    tick.lastIndex = close + run.length;
  }
  const code = mergeRanges(skip.slice());
  // HTML comments and tags.
  for (const re of [/<!--[\s\S]*?-->/g, /<\/?[A-Za-z][A-Za-z0-9-]*(?:\s[^<>]*)?\/?>/g]) {
    let h: RegExpExecArray | null;
    while ((h = re.exec(content))) if (h.index >= bodyStart && !inRanges(code, h.index)) skip.push([h.index, h.index + h[0].length]);
  }
  // $$...$$ and $...$ (on one line, not "$ 5").
  for (const re of [/\$\$[\s\S]+?\$\$/g, /\$(?![\s$])[^$\n]*?[^\s\\$]\$|\$[^\s$\\]\$/g]) {
    let d: RegExpExecArray | null;
    while ((d = re.exec(content))) {
      if (d.index < bodyStart || inRanges(code, d.index) || escaped(content, d.index)) continue;
      skip.push([d.index, d.index + d[0].length]);
    }
  }
  return skip;
}

/** TeXmark: % comments in .tmd notes; \(...\), \[...\] and display environments everywhere. */
function texSkips(content: string, bodyStart: number, comments: boolean, skip: Range[]) {
  const code = mergeRanges(skip.slice());
  let i = bodyStart;
  while (i < content.length) {
    const c = content[i];
    if (inRanges(code, i)) {
      i++;
      continue;
    }
    if (comments && c === "%" && !escaped(content, i) && !(i > 0 && /[0-9]/.test(content[i - 1]))) {
      const n = content.indexOf("\n", i);
      const end = n < 0 ? content.length : n;
      skip.push([i, end]);
      i = end;
      continue;
    }
    if (c === "\\" && !escaped(content, i)) {
      const rest = content.slice(i, i + 200);
      const lineStart = content.lastIndexOf("\n", i - 1) + 1;
      const atLineStart = content.slice(lineStart, i).trim() === "";
      let close: string | null = null;
      if (rest.startsWith("\\[") && atLineStart) close = "\\]";
      else if (rest.startsWith("\\(")) close = "\\)";
      else if (rest.startsWith("\\begin{") && atLineStart) {
        const env = /^\\begin\{([^}]*)\}/.exec(rest)?.[1];
        if (env && MATH_ENVS.includes(env.replace(/\*$/, ""))) close = `\\end{${env}}`;
      }
      if (close) {
        const n = content.indexOf(close, i + 2);
        if (n >= 0) {
          skip.push([i, n + close.length]);
          i = n + close.length;
          continue;
        }
      }
      i += 2;
      continue;
    }
    i++;
  }
}

/** Heading text as a parser reads it: inline marks and link targets dropped. */
function headingText(raw: string): string {
  return raw
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/`+([^`]*)`+/g, "$1")
    .replace(/(\*\*|__|\*|_|~~)(?=\S)([^*_~]*?\S)\1/g, "$2")
    .replace(/\s+/g, " ")
    .trim();
}

function headings(content: string, bodyStart: number, skip: Range[], lines: LineIndex): Heading[] {
  const out: Heading[] = [];
  const code = mergeRanges(skip.slice());
  const body = content.slice(bodyStart);
  const ls = body.split("\n");
  let pos = bodyStart;
  type Prev = { text: string; start: number; para: boolean };
  let prev = null as Prev | null;
  for (const raw of ls) {
    const line = raw.replace(/\r$/, "");
    const start = pos;
    pos += raw.length + 1;
    if (inRanges(code, start) && !/^ {0,3}(`{3,}|~{3,})/.test(line)) {
      prev = null;
      continue;
    }
    const atx = /^ {0,3}(#{1,6})(?:[ \t]+(.*?))?(?:[ \t]+#+)?[ \t]*$/.exec(line);
    if (atx && !inRanges(code, start)) {
      out.push({ level: atx[1].length, text: headingText(atx[2] ?? ""), line: lines.lineOf(start) });
      prev = null;
      continue;
    }
    const setext = /^ {0,3}(=+|-+)[ \t]*$/.exec(line);
    if (setext && prev?.para) {
      out.push({ level: setext[1][0] === "=" ? 1 : 2, text: headingText(prev.text), line: lines.lineOf(prev.start) });
      prev = null;
      continue;
    }
    const blank = line.trim() === "";
    // Only a plain paragraph line can become a setext heading.
    const para = !blank && !/^ {0,3}([-*+]|\d+[.)])[ \t]|^ {0,3}>|^ {4}|^ {0,3}(`{3,}|~{3,})|^ {0,3}([-*_])([ \t]*\3){2,}[ \t]*$|^:::/.test(line);
    prev = blank ? null : prev?.para && para ? { text: `${prev.text} ${line.trim()}`, start: prev.start, para } : { text: line.trim(), start, para };
  }
  return out;
}

/** The note `content`; `texmark` for a .tmd note, where % starts a comment. */
export function parseNote(content: string, texmark: boolean): ParsedNote {
  const out: ParsedNote = { headings: [], links: [], tags: [], frontmatter: null, aliases: [], bodyStart: content.startsWith("\ufeff") ? 1 : 0 };
  const lines = new LineIndex(content);
  const fm = splitFrontmatter(content);
  if (fm) {
    out.frontmatter = parseFrontmatter(fm[0]);
    out.aliases = out.frontmatter ? frontmatterAliases(out.frontmatter) : [];
    out.bodyStart = fm[1];
  }
  const bodyStart = out.bodyStart;
  const skip: Range[] = bodyStart > 0 ? [[0, bodyStart]] : [];
  skip.push(...codeAndMath(content, bodyStart));
  texSkips(content, bodyStart, texmark, skip);
  const blocked = mergeRanges(skip.slice());
  out.headings = headings(content, bodyStart, skip, lines);

  // Markdown links and images, also an image inside a link's text.
  const linkRanges: Range[] = [];
  const mdLinks = (from: number, to: number) => {
    const re = new RegExp(MD_LINK_RE.source, "g");
    const text = content.slice(from, to);
    let m: RegExpExecArray | null;
    while ((m = re.exec(text))) {
      const start = from + m.index;
      const end = start + m[0].length;
      if (escaped(content, start) || inRanges(blocked, start)) {
        re.lastIndex = m.index + 1;
        continue;
      }
      if (m[1] === "" && m[2].includes("](")) mdLinks(start + 1, start + 1 + m[2].length);
      linkRanges.push([start, end]);
      addLink(m[3], m[2], m[1] === "!", start, end);
    }
  };
  /** A link to `dest` (as written, maybe in <>), shown as `text`, if it points into the notebook. */
  const addLink = (dest: string, text: string, embed: boolean, start: number, end: number) => {
    const url = dest.trim().replace(/^</, "").replace(/>$/, "");
    if (!url || isExternal(url)) return;
    const hash = url.indexOf("#");
    const decode = (s: string) => {
      try {
        return decodeURIComponent(s);
      } catch {
        return s;
      }
    };
    const path = decode(hash < 0 ? url : url.slice(0, hash));
    if (!path) return;
    const sub = hash < 0 ? "" : decode(url.slice(hash + 1));
    out.links.push({
      target: path,
      subpath: sub || null,
      display: headingText(text) || null,
      embed,
      kind: "markdown",
      start,
      end,
      line: lines.lineOf(start),
    });
  };
  mdLinks(bodyStart, content.length);

  // Reference links: [text][label], [text][] and [label], with "[label]: url" anywhere in the note.
  const defs = new Map<string, string>();
  const label = (l: string) => fold(l.trim().replace(/\s+/g, " "));
  for (const d of content.matchAll(REF_DEF_RE)) {
    const at = d.index! + d[0].indexOf("[");
    if (at < bodyStart || inRanges(blocked, at)) continue;
    linkRanges.push([d.index!, d.index! + d[0].length]);
    const key = label(d[1]);
    if (key && !defs.has(key)) defs.set(key, d[2]);
  }
  if (defs.size) {
    const taken = mergeRanges(linkRanges.slice());
    for (const r of content.matchAll(REF_LINK_RE)) {
      const start = r.index!;
      const end = start + r[0].length;
      if (start < bodyStart || escaped(content, start) || inRanges(blocked, start) || inRanges(taken, start)) continue;
      // Not part of a [[wikilink]].
      if (content[start - 1] === "[" || content[end] === "]" || r[2].startsWith("[")) continue;
      const key = label(r[3] === undefined || r[3] === "" ? r[2] : r[3]);
      const dest = defs.get(key);
      if (dest === undefined) continue;
      linkRanges.push([start, end]);
      addLink(dest, r[2], r[1] === "!", start, end);
    }
    out.links.sort((a, b) => a.start - b.start);
  }
  const noWiki = mergeRanges([...skip, ...linkRanges]);

  WIKILINK_RE.lastIndex = 0;
  let w: RegExpExecArray | null;
  while ((w = WIKILINK_RE.exec(content))) {
    let start = w.index;
    let embed = w[1] === "!";
    if (escaped(content, start)) {
      if (!embed) continue;
      start += 1;
      embed = false;
    }
    if (inRanges(noWiki, start)) continue;
    const parts = splitWikilink(w[2]);
    if (!parts.target && !parts.subpath) continue;
    out.links.push({ target: parts.target, subpath: parts.subpath, display: parts.alias, embed, kind: "wiki", start, end: w.index + w[0].length, line: lines.lineOf(start) });
  }
  out.links.sort((a, b) => a.start - b.start);

  const seen = new Set<string>();
  const pushTag = (t: string) => {
    const tag = fold(trimLink(t).replace(/^#+/, "").replace(/\/+$/, ""));
    if (tag && !seen.has(tag)) {
      seen.add(tag);
      out.tags.push(tag);
    }
  };
  if (out.frontmatter) {
    for (const key of ["tags", "tag"]) {
      const v = out.frontmatter[key];
      if (typeof v === "string") v.split(/[, ]/).filter(Boolean).forEach(pushTag);
      else if (Array.isArray(v)) for (const x of v) if (typeof x === "string") pushTag(x);
    }
  }
  const inLink = mergeRanges(out.links.map((l) => [l.start, l.end] as Range));
  TAG_RE.lastIndex = 0;
  let t: RegExpExecArray | null;
  while ((t = TAG_RE.exec(content))) {
    const at = t.index + t[0].length - t[1].length;
    if (inRanges(blocked, at) || inRanges(inLink, at)) continue;
    pushTag(t[1]);
    // The separator before the next tag may be the end of this match.
    TAG_RE.lastIndex = at + t[1].length;
  }
  return out;
}

/** The line holding `offset`, trimmed and cut at 240 characters. */
export function lineContext(content: string, offset: number): string {
  const start = content.lastIndexOf("\n", offset - 1) + 1;
  const n = content.indexOf("\n", offset);
  const line = content.slice(start, n < 0 ? content.length : n).trim();
  const chars = [...line];
  return chars.length > 240 ? chars.slice(0, 240).join("") + "…" : line;
}
