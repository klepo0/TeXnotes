// The web version's backend: what the desktop app asks of Rust, answered in
// the browser. The build swaps this module in for src/lib/backend.ts (see
// vite.config.ts), so it exports the same names.

import type { Backlinks, Change, FileStat, GraphData, GithubSignedIn, HistoryEntry, LinkKind, NoteAliases, NoteContent, NoteInfo, OutgoingLink, SearchHit, SyncStatus, TagCount, VaultInfo, WriteResult } from "../lib/types";
import type { PluginApproval } from "../lib/plugins";
import type { HeldRequest, SessionEndNews, SyncSetupArgs } from "../lib/backend";
import { fileName, join, parent, stem } from "../lib/paths";
import { mergeText as merge3 } from "./gitsync";
import { GitHubSync, SyncError } from "./gitsync";
import { getNotebook, kvGet, kvSet, listNotebooks, putNotebook } from "./idb";
import { coreError, validateName, WebVault } from "./vault";

export type { HeldRequest, SessionEndNews, SyncSetupArgs } from "../lib/backend";

type UnlistenFn = () => void;

/** Wait this long after a change before syncing (to batch typing), and sync this often anyway. */
const DEBOUNCE_MS = 10_000;
const INTERVAL_MS = 60_000;

let vault: WebVault | null = null;
let sync: GitHubSync | null = null;
let syncTimer: ReturnType<typeof setTimeout> | null = null;

const listeners = {
  vault: new Set<(c: Change[]) => void>(),
  sync: new Set<(root: string, c: Change[]) => void>(),
  status: new Set<(s: SyncStatus) => void>(),
};

function on<T>(set: Set<T>, cb: T): Promise<UnlistenFn> {
  set.add(cb);
  return Promise.resolve(() => set.delete(cb));
}

function open(): WebVault {
  if (!vault) throw "no notebook is open";
  return vault;
}

function openSync(): GitHubSync {
  if (!sync) throw "no notebook is open";
  return sync;
}

/** A sync error as the page shows it: a sentence. */
function syncMessage(e: unknown): string {
  return e instanceof SyncError ? e.message : String(e);
}

function scheduleSync(ms = DEBOUNCE_MS) {
  if (!sync?.configured) return;
  if (syncTimer) clearTimeout(syncTimer);
  syncTimer = setTimeout(() => {
    syncTimer = null;
    if (sync?.configured && navigator.onLine !== false) void sync.sync();
  }, ms);
}

if (typeof window !== "undefined") {
  setInterval(() => {
    if (document.visibilityState === "visible" && sync?.configured && navigator.onLine !== false) void sync.sync();
  }, INTERVAL_MS);
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") scheduleSync(500);
  });
  window.addEventListener("online", () => scheduleSync(500));
}

async function recent(): Promise<string[]> {
  const names = new Set((await listNotebooks()).map((n) => n.name));
  return ((await kvGet<string[]>("recent")) ?? []).filter((n) => names.has(n));
}

async function openNotebook(name: string): Promise<VaultInfo> {
  if (!(await getNotebook(name))) throw coreError("notFound", name);
  if (syncTimer) clearTimeout(syncTimer);
  sync?.cancel();
  vault?.close();
  const v = await WebVault.open(name);
  v.onChange = (changes, bySync) => {
    if (bySync) for (const cb of listeners.sync) cb(v.name, changes);
    else {
      for (const cb of listeners.vault) cb(changes);
      scheduleSync();
    }
  };
  const s = new GitHubSync(v);
  await s.load();
  s.onStatus = (st) => {
    for (const cb of listeners.status) cb(st);
  };
  vault = v;
  sync = s;
  await kvSet("recent", [name, ...(await recent()).filter((n) => n !== name)].slice(0, 10));
  scheduleSync(1500);
  return { root: name, name, entries: v.list() };
}

/** URL under which the page loads a notebook file (images): the service worker serves it. */
export function vaultUrl(path: string): string {
  const nb = encodeURIComponent(vault?.name ?? "");
  const enc = path.split("/").map(encodeURIComponent).join("/");
  return new URL(`notebook-file/${nb}/${enc}`, document.baseURI).href;
}

export const backend = {
  startupVault: async (): Promise<string | null> => (await recent())[0] ?? null,
  openVault: (path: string) => openNotebook(path),
  createVault: async (path: string): Promise<VaultInfo> => {
    const name = path.trim();
    validateName(name);
    if (!(await getNotebook(name))) await putNotebook({ name, created: Date.now() });
    return openNotebook(name);
  },
  recentVaults: () => recent(),
  forgetVault: async (path: string) => {
    await kvSet("recent", (await recent()).filter((n) => n !== path));
  },
  listEntries: async (): Promise<FileStat[]> => open().list(),
  readNote: async (path: string, _inVault = false): Promise<NoteContent> => open().readNote(path),
  writeNote: async (path: string, content: string, baseHash: string | null, _inVault = false, _edit?: number): Promise<WriteResult> =>
    open().writeNote(path, content, baseHash),
  recreateNote: async (path: string, content: string, _edit?: number): Promise<WriteResult> => open().recreateNote(path, content),
  mergeText: async (base: string, ours: string, theirs: string): Promise<string | null> => merge3(base, ours, theirs),
  createNote: async (path: string, content = "", _inVault = false): Promise<WriteResult> => open().createNote(path, content),
  createFolder: async (path: string): Promise<Change[]> => open().createFolder(path),
  renameEntry: async (from: string, to: string): Promise<Change[]> => open().rename(from, to),
  deleteEntry: async (path: string): Promise<Change[]> => open().delete(path),
  uniquePath: async (dir: string, base: string, ext: string): Promise<string> => open().uniquePath(dir, base, ext),
  search: async (query: string, limit = 100): Promise<SearchHit[]> => open().search(query, limit),
  backlinks: async (path: string): Promise<Backlinks[]> => open().backlinks(path),
  outgoingLinks: async (path: string): Promise<OutgoingLink[]> => open().outgoing(path),
  resolveLink: async (target: string, source: string, kind: LinkKind = "wiki"): Promise<string | null> => open().resolveTarget(target, kind, source),
  rescan: async (): Promise<Change[]> => [],
  uiReady: async (): Promise<number> => Math.round(performance.now()),
  readConfig: async (name: string): Promise<string | null> => open().readConfig(name),
  writeConfig: async (name: string, content: string): Promise<void> => open().writeConfigBytes(name, new TextEncoder().encode(content)),
  listConfig: async (dir: string): Promise<string[]> => open().listConfig(dir),
  readConfigBytes: async (name: string, max: number): Promise<ArrayBuffer> => open().readConfigBytes(name, max),
  writeConfigBytes: async (name: string, bytes: Uint8Array): Promise<void> => open().writeConfigBytes(name, bytes),
  trashConfig: async (name: string): Promise<boolean> => open().trashConfig(name),
  pluginApprovals: async (): Promise<Record<string, PluginApproval>> => (await kvGet<Record<string, PluginApproval>>(`plugins:${open().name}`)) ?? {},
  setPluginApproval: async (file: string, approval: PluginApproval | null): Promise<void> => {
    const key = `plugins:${open().name}`;
    const all = (await kvGet<Record<string, PluginApproval>>(key)) ?? {};
    if (approval) all[file] = approval;
    else delete all[file];
    await kvSet(key, all);
  },
  readTextFile: async (path: string): Promise<string | null> => open().readText(path),
  // No symlinks in a notebook kept in the browser. (Renderer plugins do not run here: see app.svelte.ts.)
  pluginCanRead: async (path: string): Promise<boolean> => !path.split("/").some((p) => p.startsWith(".")),
  tags: async (): Promise<TagCount[]> => open().tags(),
  aliases: async (): Promise<NoteAliases[]> => open().aliases(),
  graph: async (includeUnresolved: boolean): Promise<GraphData> => open().graph(includeUnresolved),
  noteInfo: async (path: string): Promise<NoteInfo | null> => open().noteInfo(path),
  /** Open an attachment in a new browser tab. */
  openExternally: async (path: string): Promise<void> => {
    if (!open().has(path)) throw coreError("notFound", path);
    window.open(vaultUrl(path), "_blank", "noopener");
  },
  openExternallyCheck: async (path: string): Promise<"opens" | "type" | "linktype" | "executable" | "notfile" | "path"> =>
    open().kindOf(path) === "file" ? "opens" : "notfile",
  revealInFileManager: async (_path: string): Promise<void> => {
    throw "The web version has no file manager.";
  },
  /** Write `latex` as the .tex next to the note (it syncs like the note); returns its path. */
  exportLatex: async (path: string, latex: string): Promise<string> => {
    const v = open();
    const key = `exports:${v.name}`;
    // .tex files this device exported: path -> the note and what was written.
    const ledger = (await kvGet<Record<string, { note: string; oid: string }>>(key)) ?? {};
    const want = join(parent(path), `${stem(path)}.tex`);
    const ours = (p: string) => ledger[p]?.note === path && ledger[p].oid === v.oidOf(p);
    // Only an export of this note, unchanged since, is replaced; else Note.tmd.tex.
    const to = !v.has(want) || ours(want) ? want : ours(`${path}.tex`) ? `${path}.tex` : v.uniquePath(parent(path), fileName(path), "tex");
    const data = new TextEncoder().encode(latex);
    const r = v.has(to) ? await v.syncWrite(to, data, v.oidOf(to), false) : (await v.createFile(to, data), "ok");
    if (r !== "ok") throw coreError("conflict", to);
    ledger[to] = { note: path, oid: v.oidOf(to)! };
    await kvSet(key, ledger);
    return to;
  },
  buildPdf: async (_path: string, _latex: string): Promise<{ pdf: string | null; log: string }> => {
    throw "Build PDF needs LaTeX on a computer: use the desktop app, or Export to LaTeX here.";
  },
  mcpSetup: async (): Promise<string> => {
    throw "AI apps connect to the desktop app.";
  },
  saveAttachment: async (dir: string, name: string, bytes: Uint8Array): Promise<string> => {
    const v = open();
    const i = name.lastIndexOf(".");
    const [s, ext] = i > 0 ? [name.slice(0, i), name.slice(i + 1)] : [name, ""];
    const path = v.uniquePath(dir, s, ext);
    await v.createFile(path, bytes);
    return path;
  },
  syncStatus: async (): Promise<SyncStatus> => openSync().status(),
  syncSetup: async (args: SyncSetupArgs): Promise<SyncStatus> => {
    if (args.github) throw "Sign in with GitHub is not available in the web version. Connect with an access token.";
    try {
      await openSync().setup(args.url, args.token, args.branch, args.device);
    } catch (e) {
      throw syncMessage(e);
    }
    return openSync().sync();
  },
  githubAvailable: async () => ({ available: false, installUrl: "" }),
  githubSignInStart: async (): Promise<{ attempt: number; userCode: string; verificationUri: string; expiresIn: number }> => {
    throw "Sign in with GitHub is not available in the web version.";
  },
  githubSignInWait: async (_attempt: number): Promise<GithubSignedIn> => {
    throw "Sign in with GitHub is not available in the web version.";
  },
  githubSignInCancel: async (): Promise<void> => {},
  githubRepositories: async (): Promise<GithubSignedIn> => {
    throw "Sign in with GitHub is not available in the web version.";
  },
  syncNow: async (): Promise<SyncStatus> => openSync().sync(),
  syncCancel: async (): Promise<void> => openSync().cancel(),
  syncDisconnect: async (): Promise<SyncStatus> => openSync().disconnect(),
  syncHistory: async (path: string): Promise<HistoryEntry[]> => {
    try {
      return await openSync().history(path);
    } catch (e) {
      throw syncMessage(e);
    }
  },
  syncRevision: async (id: string, path: string): Promise<{ path: string; text: string }> => {
    try {
      return { path, text: await openSync().revision(id, path) };
    } catch (e) {
      throw syncMessage(e);
    }
  },
  syncRestore: async (path: string, id: string): Promise<void> => {
    try {
      await openSync().restore(path, id);
    } catch (e) {
      throw syncMessage(e);
    }
  },
  defaultDeviceName: async (): Promise<string> => {
    const ua = navigator.userAgent;
    if (/iPhone/.test(ua)) return "iPhone";
    if (/iPad/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1)) return "iPad";
    if (/Android/.test(ua)) return "Android";
    return "Browser";
  },
  platform: async (): Promise<string> => "web",
  setWindowTitle: async (_title: string): Promise<void> => {},
  appVaults: async (): Promise<[string, string][]> => (await listNotebooks()).map((n) => [n.name, n.name]),
  pickFolder: async (): Promise<{ uri: string | null; name: string | null }> => ({ uri: null, name: null }),
  sessionHold: async (_hold: HeldRequest): Promise<{ floor: number; applied: boolean }> => ({ floor: 0, applied: false }),
  sessionMoved: async (_path: string, _base: string): Promise<string | null> => null,
  onSessionEnd: (_cb: (round: number) => void): Promise<UnlistenFn> => Promise.resolve(() => {}),
  onSessionEndNews: (_cb: (news: SessionEndNews) => void): Promise<UnlistenFn> => Promise.resolve(() => {}),
  onSyncStatus: (cb: (s: SyncStatus) => void): Promise<UnlistenFn> => on(listeners.status, cb),
  onVaultChanged: (cb: (changes: Change[]) => void): Promise<UnlistenFn> => on(listeners.vault, cb),
  onSyncChanged: (cb: (root: string, changes: Change[]) => void): Promise<UnlistenFn> => on(listeners.sync, cb),
  /** The page's beforeunload handler already asks; nothing to add here. */
  onCloseRequested: (_canClose: () => Promise<boolean>): Promise<UnlistenFn> => Promise.resolve(() => {}),
};
