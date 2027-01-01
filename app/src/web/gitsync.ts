// Git sync for the web version, through GitHub's REST API (api.github.com
// answers web pages; GitHub's Git endpoints do not). It keeps the rules of
// crates/texnotes-git, so a notebook syncs with the desktop app through the
// same repository:
//
// 1. the notebook's files are compared with the tree of the last sync,
// 2. the branch is read from GitHub,
// 3. files are merged one by one: an edit on one side only is taken, text
//    edited on both sides is merged line by line, anything else keeps this
//    device's version and saves the other as a conflict copy,
// 4. what came from GitHub is written into the notebook, never over an
//    edit made since step 1 (that edit stays, the incoming version becomes
//    a conflict copy), and
// 5. the result is committed on top of GitHub's branch; if someone pushed
//    meanwhile, it goes again from step 1.
//
// Files and folders whose names start with a dot are not synced (the
// `.cairn` settings stay on each device); such files in the repository
// are kept there as they are.

import { diff3Merge } from "node-diff3";
import { extension, fileName, isHidden, isMarkdown, parent } from "../lib/paths";
import type { HistoryEntry, SyncStatus } from "../lib/types";
import { kvGet, kvSet } from "./idb";
import { gitOid, type WebVault } from "./vault";

export interface WebSyncSettings {
  owner: string;
  repo: string;
  branch: string;
  token: string;
  device: string;
}

/** A flattened tree: path to [blob id, mode]. */
type Tree = Record<string, [string, string]>;

interface SyncState {
  settings: WebSyncSettings;
  /** The commit of the last sync, and its tree. */
  head: string | null;
  tree: Tree;
  conflicts: string[];
  lastSync: number | null;
  lastError: string | null;
  lastPulled: number;
  lastPushed: number;
  skipped: { path: string; reason: string }[];
  /** Made anew by each connect: a sync saves only over the connection it started with. */
  id?: string;
}

const API = "https://api.github.com";
const ROUNDS = 4;
const MERGE_MAX_EDITS = 20000;

export class SyncError extends Error {}

const enc = new TextEncoder();
const dec = new TextDecoder();

function base64(bytes: Uint8Array): string {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

function unbase64(b64: string): Uint8Array {
  const s = atob(b64.replace(/\s/g, ""));
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

/** owner/repo from a GitHub address ("https://github.com/me/notes", "me/notes", "…/tree/main"). */
export function parseRepoUrl(url: string): { owner: string; repo: string } {
  const u = url.trim().replace(/\.git$/, "").replace(/\/+$/, "");
  const m = /^(?:https?:\/\/(?:www\.)?github\.com\/|git@github\.com:)?([A-Za-z0-9-]+)\/([A-Za-z0-9._-]+)(?:\/.*)?$/.exec(u);
  if (!m) throw new SyncError("this web version syncs with GitHub repositories only: use an address such as https://github.com/you/notes");
  return { owner: m[1], repo: m[2].replace(/\.git$/, "") };
}

function applicable(path: string, mode: string): boolean {
  return (mode === "100644" || mode === "100755") && !isHidden(path) && path.normalize("NFC") === path && !path.split("/").some((c) => !c);
}

function isMergeable(path: string): boolean {
  return isMarkdown(path) || ["txt", "tex", "bib", "sty", "cls"].includes(extension(path));
}

/** "YYYY-MM-DD HHMM" in UTC. */
function stamp(ms: number): string {
  const d = new Date(ms);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())} ${p(d.getUTCHours())}${p(d.getUTCMinutes())}`;
}

/** "<stem> (conflict <stamp> <device>).<ext>", as the desktop app names conflict copies. */
export function conflictName(path: string, device: string, now = Date.now()): string {
  const name = fileName(path);
  let ext = extension(path) ? name.slice(name.lastIndexOf(".") + 1) : "";
  if (ext.length > 32) ext = "";
  const stem = ext ? name.slice(0, name.length - ext.length - 1) : name;
  const dev = device.normalize("NFC").replace(/[\\/:*?"<>|[\]#^\u0000-\u001f]/g, "-").trim().slice(0, 64).trim();
  const tag = dev ? ` (conflict ${stamp(now)} ${dev})` : ` (conflict ${stamp(now)})`;
  const room = Math.max(0, 223 - tag.length - (ext ? ext.length + 1 : 0));
  const short = [...stem].reduce((s, c) => (enc.encode(s + c).length <= room ? s + c : s), "");
  const dir = parent(path);
  return (dir ? dir + "/" : "") + short + tag + (ext ? "." + ext : "");
}

/** Lines that a diff from `base` to `side` adds or removes, at least (see merge.rs). */
function editsAtLeast(base: string[], side: string[]): number {
  let start = 0;
  while (start < base.length && start < side.length && base[start] === side[start]) start++;
  let end = 0;
  while (end < base.length - start && end < side.length - start && base[base.length - 1 - end] === side[side.length - 1 - end]) end++;
  const a = base.slice(start, base.length - end);
  const b = side.slice(start, side.length - end);
  if (!a.length || !b.length) return 0;
  const count = new Map<string, number>();
  for (const l of a) count.set(l, (count.get(l) ?? 0) + 1);
  for (const l of b) count.set(l, (count.get(l) ?? 0) - 1);
  let n = 0;
  for (const v of count.values()) n += Math.abs(v);
  return n;
}

/** Three-way merge of a note, line by line; null when the edits overlap. */
export function mergeText(base: string, ours: string, theirs: string): string | null {
  if (theirs === base) return ours;
  if (ours === base) return theirs;
  if (ours === theirs) return ours;
  const lines = (s: string) => s.split(/(?<=\n)/).filter((l) => l !== "");
  const [o, a, b] = [lines(base), lines(ours), lines(theirs)];
  if (editsAtLeast(o, a) > MERGE_MAX_EDITS || editsAtLeast(o, b) > MERGE_MAX_EDITS) return null;
  let out = "";
  for (const r of diff3Merge(a, o, b, { excludeFalseConflicts: true })) {
    if (r.conflict) return null;
    out += (r.ok ?? []).join("");
  }
  return out;
}

function sameEntry(a: [string, string] | undefined, b: [string, string] | undefined): boolean {
  return a?.[0] === b?.[0] && a?.[1] === b?.[1];
}

function hasChildren(t: Tree, p: string): boolean {
  const dir = p + "/";
  return Object.keys(t).some((k) => k.startsWith(dir));
}

const chains = new Map<string, Promise<unknown>>();

/** Run `fn` holding the lock `name`: the browser's Web Lock (shared by its tabs) where there is one, and this page's own queue. */
async function exclusive(name: string, fn: () => Promise<void>): Promise<void> {
  const held = async (): Promise<void> => {
    if (typeof navigator !== "undefined" && navigator.locks) await navigator.locks.request(name, fn);
    else await fn();
  };
  const prev = chains.get(name) ?? Promise.resolve();
  const next = prev.catch(() => {}).then(held);
  chains.set(name, next);
  try {
    await next;
  } finally {
    if (chains.get(name) === next) chains.delete(name);
  }
}

export class GitHubSync {
  private state: SyncState | null = null;
  private running: Promise<SyncStatus> | null = null;
  private cancelled = false;
  private blobs = new Map<string, Uint8Array>();
  state_: "off" | "idle" | "syncing" | "error" = "off";
  onStatus: (s: SyncStatus) => void = () => {};

  constructor(private vault: WebVault) {}

  private key() {
    return `sync:${this.vault.name}`;
  }

  async load() {
    this.state = (await kvGet<SyncState>(this.key())) ?? null;
    this.state_ = this.state ? (this.state.lastError ? "error" : "idle") : "off";
  }

  get configured(): boolean {
    return this.state !== null;
  }

  status(): SyncStatus {
    const s = this.state;
    return {
      root: this.vault.name,
      configured: !!s,
      state: s ? this.state_ : "off",
      repo: s ? `https://github.com/${s.settings.owner}/${s.settings.repo}` : null,
      branch: s?.settings.branch ?? null,
      device: s?.settings.device ?? null,
      githubUser: null,
      lastSync: s?.lastSync ?? null,
      lastError: s?.lastError ?? null,
      lastPulled: s?.lastPulled ?? 0,
      lastPushed: s?.lastPushed ?? 0,
      conflicts: (s?.conflicts ?? []).filter((c) => this.vault.has(c)),
      skipped: s?.skipped ?? [],
    };
  }

  private async save() {
    if (this.state) await kvSet(this.key(), this.state);
  }

  private async api<T>(method: string, path: string, body?: unknown, token = this.state?.settings.token ?? ""): Promise<{ status: number; data: T }> {
    if (this.cancelled) throw new SyncError("sync was cancelled");
    let res: Response;
    try {
      res = await fetch(path.startsWith("https://") ? path : API + path, {
        method,
        cache: "no-store",
        headers: {
          Accept: "application/vnd.github+json",
          "X-GitHub-Api-Version": "2022-11-28",
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
          ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    } catch {
      throw new SyncError("cannot reach GitHub. Check that this device is online");
    }
    const text = await res.text();
    let data: unknown = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = text;
    }
    if (res.status === 401)
      throw new SyncError("GitHub refused the access token. Check that the token has not expired and that it may read and write this repository's contents");
    if (res.status === 403 && res.headers.get("x-ratelimit-remaining") === "0") throw new SyncError("GitHub's limit on requests is used up for now; the next sync tries again");
    if (res.status === 403) throw new SyncError("the token may not change this repository. Give it read and write access to the repository's contents");
    return { status: res.status, data: data as T };
  }

  private fail(what: string, r: { status: number; data: unknown }): never {
    const msg = (r.data as { message?: string } | null)?.message;
    throw new SyncError(`GitHub could not ${what} (HTTP ${r.status}${msg ? `: ${msg}` : ""})`);
  }

  private repoPath() {
    const s = this.state!.settings;
    return `/repos/${encodeURIComponent(s.owner)}/${encodeURIComponent(s.repo)}`;
  }

  /** Check the repository and token; the branch to sync (the default when `branch` is empty). */
  /** Connect to a repository (in place of any other). Waits for a sync of this notebook in any tab to end first. */
  async setup(url: string, token: string, branch: string, device: string): Promise<SyncStatus> {
    let st!: SyncStatus;
    await exclusive(this.lockName(), async () => {
      st = await this.connect(url, token, branch, device);
    });
    return st;
  }

  private lockName() {
    return `texnotes-sync:${this.vault.name}`;
  }

  private async connect(url: string, token: string, branch: string, device: string): Promise<SyncStatus> {
    this.cancelled = false;
    const { owner, repo } = parseRepoUrl(url);
    token = token.trim();
    if (!token) throw new SyncError("paste an access token: the web version cannot sign in with GitHub");
    const r = await this.api<{ default_branch: string; permissions?: { push?: boolean } }>("GET", `/repos/${owner}/${repo}`, undefined, token);
    if (r.status === 404) throw new SyncError("there is no repository at this address, or the token cannot see it. Check the URL, and that the token was given access to this repository");
    if (r.status !== 200) this.fail("find the repository", r);
    if (r.data.permissions && r.data.permissions.push === false) throw new SyncError("the token may only read this repository. Give it read and write access to the repository's contents");
    const b = branch.trim() || r.data.default_branch || "main";
    this.state = {
      id: crypto.randomUUID(),
      settings: { owner, repo, branch: b, token, device: device.trim() || "iPhone" },
      head: null,
      tree: {},
      conflicts: [],
      lastSync: null,
      lastError: null,
      lastPulled: 0,
      lastPushed: 0,
      skipped: [],
    };
    this.state_ = "idle";
    await this.save();
    return this.status();
  }

  /** Forget the repository and token. Done only once no sync of this notebook runs in any tab, so none can save them again. */
  async disconnect(): Promise<SyncStatus> {
    this.cancelled = true;
    await this.running?.catch(() => {});
    await exclusive(this.lockName(), async () => {
      this.state = null;
      this.state_ = "off";
      await kvSet(this.key(), undefined);
    });
    this.cancelled = false;
    const st = this.status();
    this.onStatus(st);
    return st;
  }

  cancel() {
    this.cancelled = true;
  }

  /** Sync now; a sync already running is waited for (and not run twice). */
  sync(): Promise<SyncStatus> {
    if (!this.state) return Promise.resolve(this.status());
    if (this.running) return this.running;
    this.cancelled = false;
    this.running = (async () => {
      this.state_ = "syncing";
      this.onStatus(this.status());
      // One sync of a notebook at a time, across every tab that has it open.
      // Each starts from what the last one left: its saved state and the
      // notebook as stored, not this tab's copies of them.
      await exclusive(this.lockName(), async () => {
        try {
          this.state = (await kvGet<SyncState>(this.key())) ?? null;
          if (!this.state) return;
          await this.vault.reload();
          await this.run();
          this.state.lastError = null;
          this.state.lastSync = Date.now();
          this.state_ = "idle";
        } catch (e) {
          if (this.state) {
            this.state.lastError = e instanceof SyncError ? e.message : String(e);
            this.state_ = "error";
          }
        } finally {
          this.blobs.clear();
          // Saved only over the connection it started with (also without Web Locks, as a second guard).
          const now = await kvGet<SyncState>(this.key()).catch(() => undefined);
          if (now && this.state && now.id === this.state.id) await this.save().catch(() => {});
          else this.state = now ?? null;
        }
      });
      if (!this.state) this.state_ = "off";
      this.running = null;
      const st = this.status();
      this.onStatus(st);
      return st;
    })();
    return this.running;
  }

  private async blob(oid: string): Promise<Uint8Array> {
    const have = this.blobs.get(oid);
    if (have) return have;
    const r = await this.api<{ content: string; encoding: string }>("GET", `${this.repoPath()}/git/blobs/${oid}`);
    if (r.status !== 200) this.fail("send a file", r);
    const data = r.data.encoding === "base64" ? unbase64(r.data.content) : enc.encode(r.data.content);
    this.blobs.set(oid, data);
    return data;
  }

  private async remoteHead(): Promise<{ sha: string | null; empty: boolean }> {
    const r = await this.api<{ object: { sha: string } }>("GET", `${this.repoPath()}/git/ref/heads/${encodeURIComponent(this.state!.settings.branch)}`);
    if (r.status === 200) return { sha: r.data.object.sha, empty: false };
    if (r.status === 409) return { sha: null, empty: true };
    if (r.status === 404) {
      const info = await this.api<unknown>("GET", this.repoPath());
      if (info.status === 404) throw new SyncError("there is no repository at this address, or the token cannot see it any more");
      return { sha: null, empty: false };
    }
    this.fail("read the branch", r);
  }

  private async treeOf(commit: string): Promise<{ tree: Tree; treeSha: string }> {
    const c = await this.api<{ tree: { sha: string } }>("GET", `${this.repoPath()}/git/commits/${commit}`);
    if (c.status !== 200) this.fail("read a commit", c);
    const t = await this.api<{ tree: { path: string; mode: string; type: string; sha: string }[]; truncated: boolean }>(
      "GET",
      `${this.repoPath()}/git/trees/${c.data.tree.sha}?recursive=1`,
    );
    if (t.status !== 200) this.fail("list the repository", t);
    if (t.data.truncated) throw new SyncError("the repository has too many files for GitHub to list at once");
    const tree: Tree = {};
    for (const e of t.data.tree) if (e.type !== "tree") tree[e.path] = [e.sha, e.mode];
    return { tree, treeSha: c.data.tree.sha };
  }

  /** The notebook as a tree: its files, plus what the repository has that this device does not sync. */
  private scan(base: Tree): Tree {
    const tree: Tree = {};
    for (const f of this.vault.files()) {
      if (isHidden(f.path)) continue;
      tree[f.path] = [f.oid, base[f.path]?.[1] === "100755" ? "100755" : "100644"];
      // An unsent blob may disappear from the vault during the pull. Keep
      // its bytes for this scan's merge and push; GitHub may not have it.
      if (f.oid !== base[f.path]?.[0]) this.blobs.set(f.oid, this.vault.readBytes(f.path));
    }
    for (const [p, v] of Object.entries(base)) if (!tree[p] && !applicable(p, v[1])) tree[p] = v;
    return tree;
  }

  private async data(oid: string): Promise<Uint8Array> {
    for (const f of this.vault.files()) if (f.oid === oid) return this.vault.readBytes(f.path);
    return this.blob(oid);
  }

  private async merge(base: Tree, ours: Tree, theirs: Tree, conflicts: string[]): Promise<Tree> {
    const out: Tree = {};
    const copies: [string, [string, string]][] = [];
    const paths = new Set([...Object.keys(base), ...Object.keys(ours), ...Object.keys(theirs)]);
    for (const p of [...paths].sort()) {
      const [a, o, t] = [base[p], ours[p], theirs[p]];
      let pick: [string, string] | undefined;
      if (sameEntry(o, t) || sameEntry(a, t)) pick = o;
      else if (sameEntry(a, o)) pick = t;
      else if (!o) pick = t;
      else if (!t) pick = o;
      else {
        let merged: string | null = null;
        if (isMergeable(p)) {
          const text = async (oid: string | undefined) => (oid ? dec.decode(await this.data(oid)) : "");
          merged = mergeText(await text(a?.[0]), await text(o[0]), await text(t[0]));
        }
        if (merged !== null) {
          const bytes = enc.encode(merged);
          const oid = await gitOid(bytes);
          this.blobs.set(oid, bytes);
          pick = [oid, o[1]];
        } else {
          copies.push([p, t]);
          pick = o;
        }
      }
      if (pick) out[p] = pick;
    }
    for (const p of Object.keys(out).filter((k) => hasChildren(out, k))) {
      copies.push([p, out[p]]);
      delete out[p];
    }
    for (const [p, v] of copies) {
      const c = this.vault.freePath(conflictName(p, this.state!.settings.device), (x) => x in out);
      out[c] = v;
      conflicts.push(c);
    }
    return out;
  }

  /** Bring the notebook from `old` (what the scan saw) to `next`, never over an edit made since. */
  private async apply(old: Tree, next: Tree, theirs: Tree, folders: ReadonlySet<string>, conflicts: string[]): Promise<number> {
    let pulled = 0;
    const paths = new Set([...Object.keys(old), ...Object.keys(next)]);
    const writes: [string, string | null, string][] = [];
    for (const p of paths) {
      const before = old[p] && applicable(p, old[p][1]) ? old[p] : undefined;
      const after = next[p] && applicable(p, next[p][1]) ? next[p] : undefined;
      if (before?.[0] === after?.[0]) continue;
      if (before && !after) {
        if (await this.vault.syncDelete(p, before[0], folders)) pulled++;
      } else if (after) writes.push([p, before?.[0] ?? null, after[0]]);
    }
    for (const [p, before, after] of writes) {
      if (this.cancelled) throw new SyncError("sync was cancelled");
      const data = await this.data(after);
      const r = await this.vault.syncWrite(p, data, before, true, folders);
      if (r === "ok") {
        pulled++;
        continue;
      }
      // A clean merge can include a draft the user has since discarded.
      // Keep the remote bytes. A generated conflict path has no remote entry.
      const incoming = theirs[p]?.[0] ?? after;
      const current = this.vault.oidOf(p);
      if (current === after || current === incoming) continue;
      const remoteData = incoming === after ? data : await this.data(incoming);
      conflicts.push(await this.saveConflict(p, remoteData, next));
      pulled++;
    }
    return pulled;
  }

  private async saveConflict(path: string, data: Uint8Array, next: Tree): Promise<string> {
    const dir = parent(path);
    for (let attempt = 0; attempt < ROUNDS; attempt++) {
      const near = dir && this.vault.kindOf(dir) !== "dir" ? path.replace(/\//g, " - ") : path;
      const c = this.vault.freePath(conflictName(near, this.state!.settings.device), (x) => x in next);
      if ((await this.vault.syncWrite(c, data, null)) === "ok") return c;
      // Another tab may have taken the name. syncWrite refreshed our view.
    }
    // Advancing the sync base without a copy could lose the incoming version.
    throw new SyncError(`could not save a conflict copy of ${path}; sync again`);
  }

  private message(from: Tree, to: Tree): string {
    const names = [...new Set([...Object.keys(from), ...Object.keys(to)])].filter((p) => !sameEntry(from[p], to[p])).map(fileName);
    const list = names.length === 0 ? "" : names.length === 1 ? names[0] : names.length === 2 ? `${names[0]} and ${names[1]}` : `${names[0]}, ${names[1]} and ${names.length - 2} more`;
    return `${list} (from ${this.state!.settings.device || "TeXnotes"})`;
  }

  /** Send `next` on top of `remote`. False if we need a fresh scan. */
  private async push(remote: { sha: string | null; empty: boolean }, theirs: Tree, remoteTreeSha: string | null, next: Tree): Promise<boolean> {
    const s = this.state!.settings;
    const repo = this.repoPath();
    const changed = [...new Set([...Object.keys(theirs), ...Object.keys(next)])].filter((p) => !sameEntry(theirs[p], next[p])).sort();
    // Check outgoing paths against storage: another tab's change may not
    // have reached us yet. Rescan before uploading a superseded draft.
    const outgoing = changed.filter((p) => applicable(p, (next[p] ?? theirs[p])[1]));
    await this.vault.refresh(outgoing);
    if (outgoing.some((p) => this.vault.oidOf(p) !== (next[p]?.[0] ?? null))) return false;
    if (remote.empty) {
      // GitHub's Git API does not work on an empty repository: the first file goes through the contents API.
      const first = changed.find((p) => next[p]);
      if (!first) return true;
      const r = await this.api<unknown>("PUT", `${repo}/contents/${first.split("/").map(encodeURIComponent).join("/")}`, {
        message: `${fileName(first)} (from ${s.device || "TeXnotes"})`,
        content: base64(await this.data(next[first][0])),
        branch: s.branch,
        committer: { name: s.device || "TeXnotes", email: "texnotes@localhost" },
      });
      if (r.status !== 201 && r.status !== 200) this.fail("save the first file", r);
      return false; // again, now that the branch has a commit
    }
    const known = new Set(Object.values(theirs).map((v) => v[0]));
    for (const p of changed) {
      const v = next[p];
      if (!v || known.has(v[0])) continue;
      const r = await this.api<{ sha: string }>("POST", `${repo}/git/blobs`, { content: base64(await this.data(v[0])), encoding: "base64" });
      if (r.status !== 201) this.fail("take a file", r);
      if (r.data.sha !== v[0]) throw new SyncError(`GitHub stored ${p} differently than this device has it`);
      known.add(v[0]);
    }
    const entries = changed.map((p) => (next[p] ? { path: p, mode: next[p][1], type: next[p][1] === "160000" ? "commit" : "blob", sha: next[p][0] } : { path: p, mode: theirs[p][1], type: theirs[p][1] === "160000" ? "commit" : "blob", sha: null }));
    const t = await this.api<{ sha: string }>("POST", `${repo}/git/trees`, remoteTreeSha ? { base_tree: remoteTreeSha, tree: entries } : { tree: entries.filter((e) => e.sha) });
    if (t.status !== 201) this.fail("take the notebook's files", t);
    const who = { name: s.device || "TeXnotes", email: "texnotes@localhost", date: new Date().toISOString() };
    const c = await this.api<{ sha: string }>("POST", `${repo}/git/commits`, { message: this.message(theirs, next), tree: t.data.sha, parents: remote.sha ? [remote.sha] : [], author: who, committer: who });
    if (c.status !== 201) this.fail("make a commit", c);
    const u = remote.sha
      ? await this.api<unknown>("PATCH", `${repo}/git/refs/heads/${encodeURIComponent(s.branch)}`, { sha: c.data.sha, force: false })
      : await this.api<unknown>("POST", `${repo}/git/refs`, { ref: `refs/heads/${s.branch}`, sha: c.data.sha });
    if (u.status === 422 || u.status === 409) return false;
    if (u.status !== 200 && u.status !== 201) this.fail("take the commit", u);
    this.state!.head = c.data.sha;
    this.state!.tree = next;
    return true;
  }

  private async run() {
    const st = this.state!;
    const conflicts: string[] = [];
    let pulled = 0;
    let pushed = 0;
    for (let round = 0; round < ROUNDS; round++) {
      const remote = await this.remoteHead();
      let theirs: Tree = {};
      let treeSha: string | null = null;
      if (remote.sha && remote.sha === st.head) {
        theirs = st.tree;
        const c = await this.api<{ tree: { sha: string } }>("GET", `${this.repoPath()}/git/commits/${remote.sha}`);
        treeSha = c.status === 200 ? c.data.tree.sha : null;
      } else if (remote.sha) ({ tree: theirs, treeSha } = await this.treeOf(remote.sha));
      // What both sides had: the last sync, unless the branch was rewritten since.
      let base: Tree = st.head ? st.tree : {};
      if (st.head && remote.sha && remote.sha !== st.head) {
        const cmp = await this.api<{ status: string; merge_base_commit?: { sha: string } }>("GET", `${this.repoPath()}/compare/${st.head}...${remote.sha}`);
        if (cmp.status === 200 && cmp.data.status !== "ahead") base = cmp.data.merge_base_commit ? (await this.treeOf(cmp.data.merge_base_commit.sha)).tree : {};
        else if (cmp.status === 404) base = {};
      }
      const ours = this.scan(base);
      // Remember existing ancestors before merge() starts fetching blobs.
      // New subfolders can be created, but moved or deleted ones must stay gone.
      const folders = new Set<string>();
      for (const [p, entry] of Object.entries(theirs)) {
        if (ours[p] || sameEntry(base[p], entry) || !applicable(p, entry[1])) continue;
        for (let d = parent(p); d && !folders.has(d); d = parent(d)) {
          if (this.vault.kindOf(d) === "dir") folders.add(d);
        }
      }
      const hadFiles = Object.entries(st.tree).some(([p, v]) => applicable(p, v[1]));
      if (hadFiles && !Object.entries(ours).some(([p, v]) => applicable(p, v[1])))
        throw new SyncError("the notebook looks empty, so nothing was synced. If you deleted every note on purpose, add a note and sync again");
      const next = await this.merge(base, ours, theirs, conflicts);
      pulled += await this.apply(ours, next, theirs, folders, conflicts);
      // The notebook has taken the branch as it is now: that is what both
      // sides share from here on. A retry (or the next sync) compares with
      // it, so what was just pulled is not taken for an edit made here, and
      // what this device has not sent yet still is.
      if (remote.sha) {
        st.head = remote.sha;
        st.tree = theirs;
        await this.save();
      }
      if (Object.keys(next).length === Object.keys(theirs).length && Object.keys(next).every((p) => sameEntry(next[p], theirs[p]))) {
        st.head = remote.sha;
        st.tree = theirs;
        break;
      }
      if (await this.push(remote, theirs, treeSha, next)) {
        pushed += [...new Set([...Object.keys(theirs), ...Object.keys(next)])].filter((p) => !sameEntry(theirs[p], next[p])).length;
        break;
      }
      if (round === ROUNDS - 1) throw new SyncError("the notebook or repository kept changing during sync; the next sync tries again");
    }
    st.lastPulled = pulled;
    st.lastPushed = pushed;
    st.conflicts = [...conflicts, ...st.conflicts.filter((c) => !conflicts.includes(c))].slice(0, 50);
    st.skipped = [];
  }

  // ----- version history -----

  async history(path: string): Promise<HistoryEntry[]> {
    if (!this.state) return [];
    const s = this.state.settings;
    const r = await this.api<{ sha: string; commit: { author: { name: string; date: string } } }[]>(
      "GET",
      `${this.repoPath()}/commits?sha=${encodeURIComponent(s.branch)}&path=${encodeURIComponent(path)}&per_page=100`,
    );
    if (r.status === 409 || r.status === 404) return [];
    if (r.status !== 200) this.fail("list the versions", r);
    return r.data.map((c) => ({ id: c.sha, created: Math.floor(Date.parse(c.commit.author.date) / 1000), device: c.commit.author.name, deleted: false, size: 0 }));
  }

  /** The text of `path` at version `id`, for showing it. */
  async revision(id: string, path: string): Promise<string> {
    return dec.decode(await this.revisionBytes(id, path));
  }

  /** The bytes of `path` at version `id`, as GitHub has them. */
  private async revisionBytes(id: string, path: string): Promise<Uint8Array> {
    const r = await this.api<{ content?: string; encoding?: string }>("GET", `${this.repoPath()}/contents/${path.split("/").map(encodeURIComponent).join("/")}?ref=${id}`);
    if (r.status === 404) throw new SyncError("that version is a deletion; it has no text to restore");
    if (r.status !== 200 || r.data.content === undefined) this.fail("read that version", r);
    return unbase64(r.data.content);
  }

  /** Put an earlier version back, if the note has no changes that are not synced yet. */
  async restore(path: string, id: string) {
    // The bytes as they were: an image or other attachment must not go through text.
    const text = await this.revisionBytes(id, path);
    const synced = this.state?.tree[path]?.[0] ?? null;
    const now = this.vault.oidOf(path);
    if (now !== synced) throw new SyncError(`${path} has changes that are not synced yet, so nothing was restored`);
    const r = await this.vault.syncWrite(path, text, now);
    if (r !== "ok") throw new SyncError(`${path} has changes that are not synced yet, so nothing was restored`);
  }
}
