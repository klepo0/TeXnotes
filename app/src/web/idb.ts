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

/** Write and delete entries in one transaction: all or nothing. */
export async function commit(put: StoredEntry[], del: { nb: string; path: string }[] = []): Promise<void> {
  const d = await db();
  const tx = d.transaction("files", "readwrite");
  const s = tx.objectStore("files");
  for (const x of del) s.delete([x.nb, x.path]);
  for (const e of put) s.put(e);
  await done(tx);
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
