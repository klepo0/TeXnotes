// The web version's storage: IndexedDB in the browser. One database holds
// every notebook on this device. The service worker (public-web/sw.js)
// reads the same `files` store to serve images, so keep the two in step.

export const DB_NAME = "texnotes-web";
const DB_VERSION = 1;

/** A file or folder of a notebook, as stored. */
export interface StoredEntry {
  /** The notebook's name. */
  nb: string;
  path: string;
  kind: "file" | "dir";
  /** Unix milliseconds. */
  mtime: number;
  data?: Uint8Array;
  /** Git blob id of `data`, the content hash the backend hands out. */
  oid?: string;
}

export interface StoredNotebook {
  name: string;
  created: number;
}

let opening: Promise<IDBDatabase> | null = null;

export function db(): Promise<IDBDatabase> {
  opening ??= new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const d = req.result;
      if (!d.objectStoreNames.contains("notebooks")) d.createObjectStore("notebooks", { keyPath: "name" });
      if (!d.objectStoreNames.contains("files")) d.createObjectStore("files", { keyPath: ["nb", "path"] });
      if (!d.objectStoreNames.contains("kv")) d.createObjectStore("kv");
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => {
      opening = null;
      reject(req.error);
    };
    req.onblocked = () => reject(new Error("Close TeXnotes in your other tabs, then reload this one."));
  });
  return opening;
}

function done(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error ?? new Error("The browser did not save the change."));
  });
}

function result<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export async function listNotebooks(): Promise<StoredNotebook[]> {
  const d = await db();
  const all = await result(d.transaction("notebooks").objectStore("notebooks").getAll() as IDBRequest<StoredNotebook[]>);
  return all.sort((a, b) => a.name.localeCompare(b.name));
}

export async function putNotebook(nb: StoredNotebook): Promise<void> {
  const d = await db();
  const tx = d.transaction("notebooks", "readwrite");
  tx.objectStore("notebooks").put(nb);
  await done(tx);
}

export async function getNotebook(name: string): Promise<StoredNotebook | undefined> {
  const d = await db();
  return result(d.transaction("notebooks").objectStore("notebooks").get(name) as IDBRequest<StoredNotebook | undefined>);
}

/** Every file and folder of notebook `nb`, with the data. */
export async function loadEntries(nb: string): Promise<StoredEntry[]> {
  const d = await db();
  const range = IDBKeyRange.bound([nb, ""], [nb, "\uffff\uffff"]);
  return result(d.transaction("files").objectStore("files").getAll(range) as IDBRequest<StoredEntry[]>);
}

/**
 * What an entry must be for a write to go ahead: a file with this blob id,
 * nothing at all (null), or a folder ("dir").
 */
export interface Expect {
  path: string;
  oid: string | null;
}

/** `Expect.oid` for a folder. */
export const DIR = "dir";

/**
 * Write and delete entries in one transaction: all or nothing. Each of
 * `expect` is checked in the same transaction, so another tab's save in
 * between is never overwritten: the result is then the first path that is
 * not as expected, and nothing is written.
 */
export async function commit(nb: string, put: StoredEntry[], del: string[] = [], expect: Expect[] = []): Promise<string | null> {
  const d = await db();
  const tx = d.transaction("files", "readwrite");
  const s = tx.objectStore("files");
  let failed: string | null = null;
  // A folder written here may already be there, but must not replace a file.
  const checks: (Expect & { dirOk?: boolean })[] = [...expect, ...put.filter((e) => e.kind === "dir" && !expect.some((x) => x.path === e.path)).map((e) => ({ path: e.path, oid: null, dirOk: true }))];
  let left = checks.length;
  const write = () => {
    for (const p of del) s.delete([nb, p]);
    for (const e of put) s.put(e);
  };
  if (!left) write();
  for (const x of checks) {
    const req = s.get([nb, x.path]) as IDBRequest<StoredEntry | undefined>;
    req.onsuccess = () => {
      const e = req.result;
      const ok = x.oid === null ? !e || (!!x.dirOk && e.kind === "dir") : x.oid === DIR ? e?.kind === "dir" : e?.kind === "file" && e.oid === x.oid;
      if (!ok && failed === null) failed = x.path;
      if (--left === 0) {
        if (failed === null) write();
        else tx.abort();
      }
    };
  }
  try {
    await done(tx);
  } catch (e) {
    if (failed !== null) return failed;
    throw e;
  }
  return failed;
}

/** One stored entry, as it is now. */
export async function loadEntry(nb: string, path: string): Promise<StoredEntry | undefined> {
  const d = await db();
  return result(d.transaction("files").objectStore("files").get([nb, path]) as IDBRequest<StoredEntry | undefined>);
}

export async function kvGet<T>(key: string): Promise<T | undefined> {
  const d = await db();
  return result(d.transaction("kv").objectStore("kv").get(key) as IDBRequest<T | undefined>);
}

export async function kvSet(key: string, value: unknown): Promise<void> {
  const d = await db();
  const tx = d.transaction("kv", "readwrite");
  if (value === undefined) tx.objectStore("kv").delete(key);
  else tx.objectStore("kv").put(value, key);
  await done(tx);
}
