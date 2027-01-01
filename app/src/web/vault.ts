// A notebook kept in the browser (IndexedDB), with the index the Rust core
// keeps on the desktop: notes parsed for links, tags and headings, and the
// search documents. Paths and errors are those of cairn-core, so the page
// works unchanged.

import { LinkIndex, linkKeyForFile, linkKeyForTarget } from "../lib/links";
import { extension, fileName, isHidden, isInside, isMarkdown, isSameOrInside, isTexmark, join, parent, rebase, resolveRelative, stem } from "../lib/paths";
import type { Backlinks, Change, CoreError, FileStat, GraphData, NoteAliases, NoteInfo, OutgoingLink, SearchHit, TagCount, LinkKind, WriteResult } from "../lib/types";
import { commit, DIR, loadEntries, loadEntry, type Expect, type StoredEntry } from "./idb";
import { lineContext, parseNote, type Link, type ParsedNote } from "./parse";
import { prepareDoc, search, type SearchDoc } from "./search";

export function coreError(kind: CoreError["kind"], detail: string): CoreError {
  return { kind, detail };
}

const enc = new TextEncoder();
const dec = new TextDecoder();

/** Git's id of a blob with these bytes (SHA-1 of "blob <size>\0<bytes>"). */
export async function gitOid(data: Uint8Array): Promise<string> {
  const head = enc.encode(`blob ${data.length}\0`);
  const all = new Uint8Array(head.length + data.length);
  all.set(head);
  all.set(data, head.length);
  const h = new Uint8Array(await crypto.subtle.digest("SHA-1", all));
  return Array.from(h, (b) => b.toString(16).padStart(2, "0")).join("");
}

const FORBIDDEN = /[\\/:*?"<>|[\]#^\u0000-\u001f\u007f]/;
const RESERVED = /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(\..*)?$/i;

export function validateName(name: string) {
  if (!name || name.startsWith(".") || FORBIDDEN.test(name) || RESERVED.test(name) || /[ .]$/.test(name)) throw coreError("invalidName", name);
}

/** Canonical vault path: NFC, "/" separators, no "." or ".." parts. */
export function normalize(p: string): string {
  p = p.normalize("NFC");
  if (p.includes("\0")) throw coreError("invalidPath", p);
  const parts: string[] = [];
  for (const c of p.split(/[\\/]/)) {
    if (!c) continue;
    if (c === "." || c === "..") throw coreError("invalidPath", p);
    parts.push(c);
  }
  return parts.join("/");
}

interface Entry {
  path: string;
  kind: "file" | "dir";
  mtime: number;
  data?: Uint8Array;
  oid?: string;
}

interface NoteRecord {
  content: string;
  parsed: ParsedNote;
  doc: SearchDoc;
}

/** The files of `entries` as they must still be stored. */
function asStored(entries: Entry[]): Expect[] {
  return entries.filter((e) => e.kind === "file").map((e) => ({ path: e.path, oid: e.oid! }));
}

export class WebVault {
  private entries = new Map<string, Entry>();
  private notes = new Map<string, NoteRecord>();
  private linkIndex: LinkIndex | null = null;
  /** Notified of every change, made here or by sync. */
  onChange: (changes: Change[], bySync: boolean) => void = () => {};

  /** Tells this notebook's other tabs what changed, so their copies stay current. */
  private channel: BroadcastChannel | null = null;

  private constructor(readonly name: string) {}

  /** Stop listening to other tabs (the notebook was closed here). */
  close() {
    this.channel?.close();
    this.channel = null;
  }

  static async open(name: string): Promise<WebVault> {
    const v = new WebVault(name);
    const stored = await loadEntries(name);
    const fixes: StoredEntry[] = [];
    for (const s of stored) {
      const e: Entry = { path: s.path, kind: s.kind, mtime: s.mtime, data: s.data, oid: s.oid };
      if (e.kind === "file" && !e.oid) {
        e.oid = await gitOid(e.data ?? new Uint8Array());
        fixes.push(v.stored(e));
      }
      v.entries.set(e.path, e);
      if (e.kind === "file" && isMarkdown(e.path) && !isHidden(e.path)) v.indexNote(e);
    }
    if (fixes.length) await commit(name, fixes);
    if (typeof BroadcastChannel !== "undefined") {
      v.channel = new BroadcastChannel("texnotes-web");
      v.channel.onmessage = (m: MessageEvent<{ nb: string; paths: string[] }>) => {
        if (m.data?.nb === name) void v.refresh(m.data.paths);
      };
    }
    return v;
  }

  private stored(e: Entry): StoredEntry {
    return { nb: this.name, path: e.path, kind: e.kind, mtime: e.mtime, data: e.data, oid: e.oid };
  }

  private stat(e: Entry): FileStat {
    return { path: e.path, kind: e.kind, size: e.data?.length ?? 0, mtime: e.mtime };
  }

  private indexNote(e: Entry) {
    const content = dec.decode(e.data ?? new Uint8Array());
    const parsed = parseNote(content, isTexmark(e.path));
    this.notes.set(e.path, { content, parsed, doc: prepareDoc(e.path, stem(e.path), content, parsed.tags) });
  }

  private links(): LinkIndex {
    this.linkIndex ??= new LinkIndex(this.list());
    return this.linkIndex;
  }

  /** Visible files and folders. */
  list(): FileStat[] {
    const out: FileStat[] = [];
    for (const e of this.entries.values()) if (!isHidden(e.path)) out.push(this.stat(e));
    return out.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  }

  /** Every file, hidden ones too (for sync). */
  files(): { path: string; oid: string; size: number }[] {
    const out = [];
    for (const e of this.entries.values()) if (e.kind === "file") out.push({ path: e.path, oid: e.oid!, size: e.data?.length ?? 0 });
    return out;
  }

  has(path: string): boolean {
    return this.entries.has(path);
  }

  kindOf(path: string): "file" | "dir" | null {
    return this.entries.get(path)?.kind ?? null;
  }

  oidOf(path: string): string | null {
    const e = this.entries.get(path);
    return e?.kind === "file" ? e.oid! : null;
  }

  readBytes(path: string): Uint8Array {
    const e = this.entries.get(path);
    if (!e || e.kind !== "file") throw coreError("notFound", path);
    return e.data ?? new Uint8Array();
  }

  readNote(path: string): { content: string; hash: string } {
    path = normalize(path);
    const e = this.entries.get(path);
    if (!e || e.kind !== "file") throw coreError("notFound", path);
    if (!isMarkdown(path)) throw coreError("notANote", path);
    return { content: dec.decode(e.data ?? new Uint8Array()), hash: e.oid! };
  }

  readText(path: string): string | null {
    const e = this.entries.get(normalize(path));
    if (!e || e.kind !== "file") throw coreError("notFound", path);
    const data = e.data ?? new Uint8Array();
    if (data.length > 16 << 20) return null;
    try {
      return new TextDecoder("utf-8", { fatal: true }).decode(data);
    } catch {
      return null;
    }
  }

  /** Another entry whose path differs from `path` only in case. */
  private caseTwin(path: string, own: string | null = null): string | null {
    const low = path.toLowerCase();
    for (const p of this.entries.keys()) if (p !== path && p !== own && p.toLowerCase() === low) return p;
    return null;
  }

  /** Folders that `path` needs, created; their changes. */
  private parents(path: string, now: number, put: Entry[], changes: Change[], check = false) {
    const need: string[] = [];
    for (let d = parent(path); d; d = parent(d)) {
      const e = this.entries.get(d);
      if (e?.kind === "dir") break;
      if (e) throw coreError("alreadyExists", d);
      if (check) validateName(fileName(d));
      need.unshift(d);
    }
    for (const d of need) {
      const e: Entry = { path: d, kind: "dir", mtime: now };
      put.push(e);
      changes.push({ type: "created", entry: this.stat(e) });
    }
  }

  /**
   * Store `put` and remove `del`, if every entry of `expect` is still as
   * expected in the browser's storage (another tab may have saved since this
   * one read it). Returns null when done, or the first path that was not as
   * expected: nothing is written then, and this tab's copy of that path is
   * brought up to date.
   */
  private async save(put: Entry[], del: string[], changes: Change[], bySync = false, expect: Expect[] = []): Promise<string | null> {
    const failed = await commit(
      this.name,
      put.map((e) => this.stored(e)),
      del,
      expect,
    );
    if (failed !== null) {
      await this.refresh([...expect.map((x) => x.path), ...put.filter((e) => e.kind === "dir").map((e) => e.path)]);
      return failed;
    }
    let names = false;
    for (const p of del) {
      if (this.entries.has(p)) names = true;
      this.entries.delete(p);
      this.notes.delete(p);
    }
    for (const e of put) {
      if (!this.entries.has(e.path)) names = true;
      this.entries.set(e.path, e);
      if (e.kind === "file" && isMarkdown(e.path) && !isHidden(e.path)) this.indexNote(e);
      else this.notes.delete(e.path);
    }
    if (names) this.linkIndex = null;
    this.channel?.postMessage({ nb: this.name, paths: [...del, ...put.map((e) => e.path)] });
    const visible = changes.filter((c) => !isHidden(c.type === "deleted" ? c.path : c.entry.path));
    if (visible.length) this.onChange(visible, bySync);
    return null;
  }

  /** Bring this tab's copy of the whole notebook up to date with storage. */
  async reload() {
    const stored = new Map((await loadEntries(this.name)).map((s) => [s.path, s]));
    await this.refresh([...stored.keys(), ...this.entries.keys()], async (p) => stored.get(p));
  }

  /** Read `paths` again from storage (another tab changed them); the changes go to the page as changes on disk. */
  async refresh(paths: string[], read = (p: string) => loadEntry(this.name, p)) {
    const changes: Change[] = [];
    for (const p of new Set(paths)) {
      const s = await read(p);
      const had = this.entries.get(p);
      if (!s) {
        if (!had) continue;
        this.entries.delete(p);
        this.notes.delete(p);
        this.linkIndex = null;
        changes.push({ type: "deleted", path: p, kind: had.kind });
        continue;
      }
      if (had && had.kind === s.kind && had.oid === s.oid && had.mtime === s.mtime) continue;
      const e: Entry = { path: s.path, kind: s.kind, mtime: s.mtime, data: s.data, oid: s.oid ?? (s.kind === "file" ? await gitOid(s.data ?? new Uint8Array()) : undefined) };
      this.entries.set(p, e);
      if (e.kind === "file" && isMarkdown(p) && !isHidden(p)) this.indexNote(e);
      else this.notes.delete(p);
      if (!had) this.linkIndex = null;
      changes.push(had ? { type: "modified", entry: this.stat(e) } : { type: "created", entry: this.stat(e) });
    }
    const visible = changes.filter((c) => !isHidden(c.type === "deleted" ? c.path : c.entry.path));
    if (visible.length) this.onChange(visible, true);
  }

  /** Write a file; `expect` (if given) what must be there now: its blob id, or null for nothing. A "conflict" error otherwise. */
  private async putFile(path: string, data: Uint8Array, extra: Entry[] = [], changes: Change[] = [], bySync = false, expect?: string | null): Promise<WriteResult> {
    const existed = this.entries.get(path);
    const e: Entry = { path, kind: "file", mtime: Date.now(), data, oid: await gitOid(data) };
    changes.push(existed ? { type: "modified", entry: this.stat(e) } : { type: "created", entry: this.stat(e) });
    // Its folders: the ones this tab takes as there must still be folders (another tab may have deleted one or put a file there).
    const folders: Expect[] = [];
    for (let d = parent(path); d; d = parent(d)) if (!extra.some((x) => x.path === d)) folders.push({ path: d, oid: DIR });
    const failed = await this.save([...extra, e], [], changes, bySync, [...(expect === undefined ? [] : [{ path, oid: expect }]), ...folders]);
    if (failed !== null) throw coreError("conflict", path);
    return { entry: this.stat(e), hash: e.oid!, changes };
  }

  async createNote(path: string, content: string): Promise<WriteResult> {
    path = normalize(path);
    if (!path || isHidden(path)) throw coreError("invalidPath", path);
    validateName(fileName(path));
    if (!isMarkdown(path)) throw coreError("notANote", path);
    return this.createFile(path, enc.encode(content));
  }

  async createFile(path: string, data: Uint8Array): Promise<WriteResult> {
    path = normalize(path);
    if (!path || isHidden(path)) throw coreError("invalidPath", path);
    const twin = this.caseTwin(path);
    if (twin) throw coreError("alreadyExists", twin);
    if (this.entries.has(path)) throw coreError("alreadyExists", path);
    const put: Entry[] = [];
    const changes: Change[] = [];
    this.parents(path, Date.now(), put, changes, true);
    try {
      return await this.putFile(path, data, put, changes, false, null);
    } catch {
      throw coreError("alreadyExists", path);
    }
  }

  /** Save a note; with `baseHash`, only over that version ("conflict" otherwise). */
  async writeNote(path: string, content: string, baseHash: string | null): Promise<WriteResult> {
    path = normalize(path);
    if (!path || isHidden(path)) throw coreError("invalidPath", path);
    if (!isMarkdown(path)) throw coreError("notANote", path);
    const e = this.entries.get(path);
    if (baseHash !== null) {
      if (!e || e.kind !== "file" || e.oid !== baseHash) throw coreError("conflict", path);
      return this.putFile(path, enc.encode(content), [], [], false, baseHash);
    }
    if (e?.kind === "dir") throw coreError("alreadyExists", path);
    const put: Entry[] = [];
    const changes: Change[] = [];
    if (!e) {
      validateName(fileName(path));
      this.parents(path, Date.now(), put, changes, true);
    }
    return this.putFile(path, enc.encode(content), put, changes, false, e ? undefined : null);
  }

  async recreateNote(path: string, content: string): Promise<WriteResult> {
    path = normalize(path);
    if (!isMarkdown(path)) throw coreError("notANote", path);
    if (this.entries.has(path)) throw coreError("conflict", path);
    const put: Entry[] = [];
    const changes: Change[] = [];
    this.parents(path, Date.now(), put, changes);
    return this.putFile(path, enc.encode(content), put, changes, false, null);
  }

  /** Sync: write over the version `expect` (null: only where nothing is). */
  async syncWrite(path: string, data: Uint8Array, expect: string | null, bySync = true, keepFolders?: ReadonlySet<string>): Promise<"ok" | "conflict" | "blocked"> {
    const e = this.entries.get(path);
    if (expect === null ? e : e?.oid !== expect) return "conflict";
    const put: Entry[] = [];
    const changes: Change[] = [];
    try {
      this.parents(path, Date.now(), put, changes);
      // A folder present at scan time must not be created again by this pull.
      if (put.some((e) => keepFolders?.has(e.path))) return "blocked";
    } catch {
      return "blocked";
    }
    try {
      await this.putFile(path, data, put, changes, bySync, expect);
    } catch {
      return "conflict";
    }
    return "ok";
  }

  /** Sync: delete `path` if it still has the version `expect`, and the folders that leaves empty. */
  async syncDelete(path: string, expect: string, keepFolders?: ReadonlySet<string>): Promise<boolean> {
    const e = this.entries.get(path);
    if (!e || e.kind !== "file" || e.oid !== expect) return false;
    const del = [path];
    const changes: Change[] = [{ type: "deleted", path, kind: "file" }];
    for (let d = parent(path); d; d = parent(d)) {
      if (keepFolders?.has(d)) break; // an incoming addition still needs it
      const children = [...this.entries.keys()].filter((p) => isInside(p, d) && !del.includes(p));
      if (children.length) break;
      del.push(d);
      changes.push({ type: "deleted", path: d, kind: "dir" });
    }
    return (await this.save([], del, changes, true, [{ path, oid: expect }])) === null;
  }

  async createFolder(path: string): Promise<Change[]> {
    path = normalize(path);
    if (!path || isHidden(path)) throw coreError("invalidPath", path);
    validateName(fileName(path));
    const twin = this.caseTwin(path);
    if (twin) throw coreError("alreadyExists", twin);
    if (this.entries.has(path)) throw coreError("alreadyExists", path);
    const put: Entry[] = [];
    const changes: Change[] = [];
    const now = Date.now();
    this.parents(path, now, put, changes, true);
    const e: Entry = { path, kind: "dir", mtime: now };
    put.push(e);
    changes.push({ type: "created", entry: this.stat(e) });
    if ((await this.save(put, [], changes, false, [{ path, oid: null }])) !== null) throw coreError("alreadyExists", path);
    return changes;
  }

  async rename(from: string, to: string): Promise<Change[]> {
    from = normalize(from);
    to = normalize(to);
    if (!from) throw coreError("invalidPath", from);
    if (from === to) return [];
    if (!to || isHidden(to)) throw coreError("invalidPath", to);
    validateName(fileName(to));
    if (isInside(to, from)) throw coreError("moveIntoSelf", from);
    const src = this.entries.get(from);
    if (!src) throw coreError("notFound", from);
    const p = parent(to);
    if (p && this.entries.get(p)?.kind !== "dir") throw coreError("notFound", p);
    const twin = this.caseTwin(to, from);
    if (twin || (this.entries.has(to) && to.toLowerCase() !== from.toLowerCase())) throw coreError("alreadyExists", twin ?? to);
    const moved = [...this.entries.values()].filter((e) => isSameOrInside(e.path, from));
    const put = moved.map((e) => ({ ...e, path: rebase(e.path, from, to), mtime: e.path === from ? Date.now() : e.mtime }));
    const top = put.find((e) => e.path === to)!;
    const changes: Change[] = [{ type: "renamed", from, entry: this.stat(top) }];
    // Moved as this tab has them: only if no other tab changed them since, and nothing took the new name.
    const expect: Expect[] = [...asStored(moved), ...(to.toLowerCase() === from.toLowerCase() ? [] : [{ path: to, oid: null }])];
    const failed = await this.save(put, moved.map((e) => e.path).filter((x) => !put.some((n) => n.path === x)), changes, false, expect);
    if (failed !== null) throw coreError(failed === to ? "alreadyExists" : "conflict", failed);
    return changes;
  }

  /** Delete to the notebook's .trash folder on this device. */
  async delete(path: string): Promise<Change[]> {
    path = normalize(path);
    const e = this.entries.get(path);
    if (!path || !e) throw coreError("notFound", path);
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const gone = [...this.entries.values()].filter((x) => isSameOrInside(x.path, path));
    const trash = gone.map((x) => ({ ...x, path: join(`.trash/${stamp}`, x.path) }));
    const changes: Change[] = [{ type: "deleted", path, kind: e.kind }];
    const failed = await this.save(trash, gone.map((x) => x.path), changes, false, asStored(gone));
    if (failed !== null) throw coreError("conflict", failed);
    return changes;
  }

  uniquePath(dir: string, base: string, ext: string): string {
    dir = normalize(dir);
    const dot = ext ? `.${ext}` : "";
    for (let n = 0; ; n++) {
      const p = join(dir, n ? `${base} ${n}${dot}` : `${base}${dot}`);
      if (!this.entries.has(p) && !this.caseTwin(p)) return p;
    }
  }

  /** A sync conflict copy's path: free here and in `taken`. */
  freePath(path: string, taken: (p: string) => boolean): string {
    const dir = parent(path);
    const name = fileName(path);
    const ext = extension(path);
    const base = ext ? name.slice(0, name.length - ext.length - 1) : name;
    for (let n = 0; ; n++) {
      const p = join(dir, (n ? `${base} ${n}` : base) + (ext ? `.${ext}` : ""));
      if (!this.entries.has(p) && !this.caseTwin(p) && !taken(p)) return p;
    }
  }

  // ----- .cairn/ settings -----

  private configPath(name: string): string {
    const rel = normalize(name);
    if (!rel) throw coreError("invalidPath", name);
    return `.cairn/${rel}`;
  }

  readConfig(name: string): string | null {
    const e = this.entries.get(this.configPath(name));
    return e?.kind === "file" ? dec.decode(e.data ?? new Uint8Array()) : null;
  }

  readConfigBytes(name: string, max: number): ArrayBuffer {
    const e = this.entries.get(this.configPath(name));
    if (!e || e.kind !== "file") throw coreError("notFound", name);
    const d = e.data ?? new Uint8Array();
    if (d.length > max) throw coreError("io", `"${name}" is ${Math.ceil(d.length / (1 << 20))} MB, more than the ${max >> 20} MB that TeXnotes reads.`);
    return d.slice().buffer;
  }

  async writeConfigBytes(name: string, data: Uint8Array) {
    const p = this.configPath(name);
    const put: Entry[] = [];
    for (let d = parent(p); d; d = parent(d)) if (!this.entries.has(d)) put.push({ path: d, kind: "dir", mtime: Date.now() });
    put.push({ path: p, kind: "file", mtime: Date.now(), data, oid: await gitOid(data) });
    await this.save(put, [], []);
  }

  async trashConfig(name: string): Promise<boolean> {
    const p = this.configPath(name);
    if (this.entries.get(p)?.kind !== "file") return false;
    await this.save([], [p], []);
    return true;
  }

  listConfig(dir: string): string[] {
    const p = this.configPath(dir);
    return [...this.entries.values()]
      .filter((e) => e.kind === "file" && parent(e.path) === p)
      .map((e) => fileName(e.path))
      .sort();
  }

  // ----- index -----

  resolveTarget(target: string, kind: LinkKind, source: string): string | null {
    if (kind === "markdown") {
      const rel = resolveRelative(parent(source), target);
      if (rel !== null) for (const c of [rel, `${rel}.tmd`, `${rel}.md`]) if (this.entries.get(c)?.kind === "file") return c;
    }
    return this.links().resolve(target, source);
  }

  private resolveLink(l: Link, source: string): string | null {
    return l.target ? this.resolveTarget(l.target, l.kind, source) : source;
  }

  backlinks(path: string): Backlinks[] {
    const key = linkKeyForFile(path);
    const out: Backlinks[] = [];
    for (const src of [...this.notes.keys()].sort()) {
      if (src === path) continue;
      const rec = this.notes.get(src)!;
      const items = rec.parsed.links
        .filter((l) => (l.target ? linkKeyForTarget(l.target) : linkKeyForFile(src)) === key)
        .filter((l) => this.resolveLink(l, src) === path)
        .map((l) => ({ line: l.line, context: lineContext(rec.content, l.start) }));
      if (items.length) out.push({ source: src, items });
    }
    return out;
  }

  outgoing(path: string): OutgoingLink[] {
    const rec = this.notes.get(path);
    if (!rec) return [];
    return rec.parsed.links.filter((l) => l.target).map((l) => ({ target: l.target, resolved: this.resolveLink(l, path), line: l.line, embed: l.embed, kind: l.kind }));
  }

  search(query: string, limit: number): SearchHit[] {
    return search([...this.notes.values()].map((r) => r.doc), query, limit);
  }

  tags(): TagCount[] {
    const counts = new Map<string, number>();
    for (const r of this.notes.values()) for (const t of r.parsed.tags) counts.set(t, (counts.get(t) ?? 0) + 1);
    return [...counts].map(([tag, count]) => ({ tag, count })).sort((a, b) => b.count - a.count || (a.tag < b.tag ? -1 : 1));
  }

  aliases(): NoteAliases[] {
    return [...this.notes]
      .filter(([, r]) => r.parsed.aliases.length)
      .map(([path, r]) => ({ path, aliases: r.parsed.aliases }))
      .sort((a, b) => (a.path < b.path ? -1 : 1));
  }

  noteInfo(path: string): NoteInfo | null {
    const r = this.notes.get(path);
    if (!r) return null;
    const p = r.parsed;
    return { frontmatter: p.frontmatter, frontmatterInvalid: p.frontmatter === null && p.bodyStart > (r.content.startsWith("\ufeff") ? 1 : 0), tags: p.tags, aliases: p.aliases, headings: p.headings };
  }

  graph(includeUnresolved: boolean): GraphData {
    const paths = [...this.notes.keys()].sort();
    const ids = new Map<string, number>();
    const nodes: GraphData["nodes"] = [];
    for (const p of paths) {
      ids.set(p, nodes.length);
      nodes.push({ id: p, kind: "note", degree: 0 });
    }
    const edges = new Set<string>();
    for (const p of paths) {
      const from = ids.get(p)!;
      for (const l of this.notes.get(p)!.parsed.links) {
        if (!l.target) continue;
        const r = this.resolveLink(l, p);
        let to: number | undefined;
        if (r !== null) to = ids.get(r);
        else if (includeUnresolved) {
          let t = l.target.replace(/\\/g, "/").replace(/^\/+/, "").normalize("NFC");
          if (t.split("/").some((s) => s === "." || s === "..")) t = resolveRelative(parent(p), t) ?? t;
          const key = `?${t.toLowerCase().replace(/\.(tmd|md|markdown)$/, "")}`;
          to = ids.get(key);
          if (to === undefined) {
            to = nodes.length;
            ids.set(key, to);
            nodes.push({ id: t, kind: "unresolved", degree: 0 });
          }
        }
        if (to !== undefined && to !== from) edges.add(`${from},${to}`);
      }
    }
    const list = [...edges].map((e) => e.split(",").map(Number) as [number, number]).sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    for (const [a, b] of list) {
      nodes[a].degree++;
      nodes[b].degree++;
    }
    return { nodes, edges: list };
  }
}
