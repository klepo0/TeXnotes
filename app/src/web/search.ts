// Full-text search for the web version, after crates/cairn-core/src/search.rs:
// words match at the start of a word (prefix), "phrases" as written,
// tag:x / #x and path:x filter, BM25 ranking with a boost for the file name.

import type { SearchHit, Segment, Snippet } from "../lib/types";
import { fold } from "./parse";

const K1 = 1.2;
const B = 0.75;
const CJK = /[\u3005-\u3007\u3041-\u309F\u30A1-\u30FA\u30FC-\u30FF\u31F0-\u31FF\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF\uFF66-\uFF9F]/u;
const WORD = /[\p{L}\p{M}\p{N}_]+/gu;

/**
 * Words of `text`, folded. A CJK run gives the pairs of neighbouring
 * characters; in the index (not in a query) its last character too, so a
 * one-character query finds the run's end ("語" in "日本語").
 */
export function tokenize(text: string, query = false): string[] {
  const out: string[] = [];
  for (const m of fold(text).matchAll(WORD)) {
    const w = m[0];
    if (!CJK.test(w)) {
      out.push(w);
      continue;
    }
    // Split CJK runs from the rest; index the runs by pairs.
    for (const part of w.split(/(?<=[\u3005-\u9FFF\uF900-\uFAFF\uFF66-\uFF9F])(?=[^\u3005-\u9FFF\uF900-\uFAFF\uFF66-\uFF9F])|(?<=[^\u3005-\u9FFF\uF900-\uFAFF\uFF66-\uFF9F])(?=[\u3005-\u9FFF\uF900-\uFAFF\uFF66-\uFF9F])/u)) {
      if (!CJK.test(part)) {
        out.push(part);
        continue;
      }
      const cs = [...part];
      for (let i = 0; i + 1 < cs.length; i++) out.push(cs[i] + cs[i + 1]);
      if (cs.length === 1 || !query) out.push(cs[cs.length - 1]);
    }
  }
  return out;
}

export interface Query {
  words: string[];
  phrases: string[];
  tags: string[];
  paths: string[];
}

const FILTERS = ["tag:", "path:", "file:"];

export function parseQuery(q: string): Query {
  const out: Query = { words: [], phrases: [], tags: [], paths: [] };
  const addFilter = (lower: string) => {
    if (lower.startsWith("tag:")) {
      const t = lower.slice(4).replace(/^#+/, "");
      if (t) out.tags.push(t);
    } else if (lower.startsWith("path:") || lower.startsWith("file:")) {
      const p = lower.slice(5);
      if (p) out.paths.push(p);
    } else return false;
    return true;
  };
  const addPlain = (text: string) => {
    for (const piece of text.split(/\s+/).filter(Boolean)) {
      const lower = fold(piece);
      if (addFilter(lower)) continue;
      if (lower.length > 1 && lower.startsWith("#")) out.tags.push(lower.slice(1));
      else {
        out.words.push(...tokenize(lower, true));
        for (const run of lower.split(/[^\u3005-\u9FFF\uF900-\uFAFF\uFF66-\uFF9F]/u)) if ([...run].length > 2) out.phrases.push(run);
      }
    }
  };
  let rest = q;
  for (let i = rest.indexOf('"'); i >= 0; i = rest.indexOf('"')) {
    const before = rest.slice(0, i);
    const after = rest.slice(i + 1);
    const j = after.indexOf('"');
    if (j < 0) {
      addPlain(before);
      rest = after;
      continue;
    }
    const quoted = after.slice(0, j).trim();
    const head = before.replace(/\S+$/, "");
    const last = before.slice(head.length);
    if (FILTERS.includes(last.toLowerCase())) {
      addPlain(head);
      addFilter(fold(last + quoted));
    } else {
      addPlain(before);
      const phrase = fold(quoted);
      if (phrase) {
        out.words.push(...tokenize(phrase, true));
        out.phrases.push(phrase);
      }
    }
    rest = after.slice(j + 1);
  }
  addPlain(rest);
  out.words = out.words.filter((w, i) => out.words.indexOf(w) === i);
  return out;
}

export function isEmptyQuery(q: Query): boolean {
  return !q.words.length && !q.tags.length && !q.paths.length;
}

export function filtersMatch(q: Query, path: string, tags: string[]): boolean {
  const lp = fold(path);
  return q.paths.every((p) => lp.includes(p)) && q.tags.every((t) => tags.some((x) => x === t || x.startsWith(t + "/")));
}

export interface SearchDoc {
  path: string;
  title: string;
  content: string;
  tags: string[];
  /** Word counts, title and body. */
  counts: Map<string, number>;
  len: number;
}

export function prepareDoc(path: string, title: string, content: string, tags: string[]): SearchDoc {
  const counts = new Map<string, number>();
  let len = 0;
  for (const text of [title, content])
    for (const w of tokenize(text)) {
      len++;
      counts.set(w, (counts.get(w) ?? 0) + 1);
    }
  return { path, title, content, tags, counts, len };
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Matches of the query in note text as written: NFD letters and İ too. */
function textPattern(s: string): string {
  let out = "";
  for (const c of s) {
    const nfd = c.normalize("NFD");
    if (c === "i") out += "[iİ]";
    else if (nfd.length > c.length) out += `(?:${escapeRe(c)}|${escapeRe(nfd)})`;
    else out += escapeRe(c);
  }
  return out;
}

function highlightRegex(q: Query): RegExp | null {
  const alts: [number, string][] = q.phrases.map((p) => [p.length, textPattern(p)]);
  for (const t of q.tags) alts.push([t.length + 1, `#${textPattern(t)}(?![\\p{L}\\p{N}_])`]);
  for (const w of q.words) alts.push([w.length, /^[\p{L}\p{N}]/u.test(w) && !CJK.test(w) ? `(?<![\\p{L}\\p{M}\\p{N}_])${textPattern(w)}[\\p{L}\\p{M}\\p{N}_]*` : textPattern(w)]);
  if (!alts.length) return null;
  alts.sort((a, b) => b[0] - a[0]);
  try {
    return new RegExp(alts.map((a) => a[1]).join("|"), "giu");
  } catch {
    return null;
  }
}

function snippets(text: string, re: RegExp, max: number): Snippet[] {
  const out: Snippet[] = [];
  const lines = text.split(/\r?\n/);
  for (let n = 0; n < lines.length && out.length < max; n++) {
    const line = lines[n];
    const hits = [...line.matchAll(re)].filter((m) => m[0].length).map((m) => [m.index!, m.index! + m[0].length] as const);
    if (!hits.length) continue;
    const first = hits[0][0];
    let start = Math.max(0, first - 60);
    if (start > 0) {
      const sp = line.slice(start, first).indexOf(" ");
      if (sp >= 0) start += sp + 1;
    }
    const end = Math.min(line.length, first + 140);
    const segs: Segment[] = [];
    if (start > 0) segs.push({ text: "…", hit: false });
    let pos = start;
    for (const [s, e0] of hits) {
      if (s < start || s >= end) continue;
      const e = Math.min(e0, end);
      if (s > pos) segs.push({ text: line.slice(pos, s), hit: false });
      segs.push({ text: line.slice(s, e), hit: true });
      pos = e;
    }
    if (pos < end) segs.push({ text: line.slice(pos, end), hit: false });
    if (end < line.length) segs.push({ text: "…", hit: false });
    out.push({ line: n, segments: segs });
  }
  return out;
}

export function search(docs: SearchDoc[], query: string, limit: number): SearchHit[] {
  const q = parseQuery(query);
  if (isEmptyQuery(q)) return [];
  const re = highlightRegex(q);
  let ranked: { doc: SearchDoc; score: number }[];
  if (!q.words.length) {
    ranked = docs.map((doc) => ({ doc, score: 0 })).sort((a, b) => (a.doc.path < b.doc.path ? -1 : 1));
  } else {
    const n = Math.max(docs.length, 1);
    const avg = Math.max(docs.reduce((s, d) => s + d.len, 0) / n, 1);
    // Documents holding each word (exact or as a prefix).
    const df = (word: string, exact: boolean) => docs.filter((d) => (exact ? d.counts.has(word) : [...d.counts.keys()].some((k) => k.startsWith(word)))).length;
    const idf = (f: number) => Math.log((n - f + 0.5) / (f + 0.5) + 1);
    const wordInfo = q.words.map((w) => ({ w, idfExact: idf(df(w, true)), idfPrefix: idf(df(w, false)) }));
    ranked = [];
    for (const doc of docs) {
      let total = 0;
      let all = true;
      for (const { w, idfExact, idfPrefix } of wordInfo) {
        let best = 0;
        for (const [term, tf] of doc.counts) {
          if (!term.startsWith(w)) continue;
          const exact = term === w;
          const s = (exact ? idfExact : idfPrefix) * ((tf * (K1 + 1)) / (tf + K1 * (1 - B + (B * doc.len) / avg))) * (exact ? 1 : 0.6);
          if (s > best) best = s;
        }
        if (!best) {
          all = false;
          break;
        }
        total += best;
      }
      if (!all) continue;
      const names = tokenize(doc.title);
      for (const { w, idfExact, idfPrefix } of wordInfo) {
        let b = 0;
        for (const t of names) if (t.startsWith(w)) b = Math.max(b, t === w ? idfExact : idfPrefix * 0.6);
        total += b * (K1 + 1);
      }
      ranked.push({ doc, score: total });
    }
    ranked.sort((a, b) => b.score - a.score || (a.doc.path < b.doc.path ? -1 : 1));
  }
  const out: SearchHit[] = [];
  for (const { doc, score } of ranked) {
    if (!filtersMatch(q, doc.path, doc.tags)) continue;
    if (q.phrases.length) {
      const folded = fold(doc.content);
      const title = fold(doc.title);
      if (!q.phrases.every((p) => folded.includes(p) || title.includes(p))) continue;
    }
    out.push({ path: doc.path, score, snippets: re ? snippets(doc.content, re, 3) : [] });
    if (out.length >= limit) break;
  }
  return out;
}
