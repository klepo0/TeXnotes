// TeXnotes web version: keeps the app's files for offline use, and serves
// notebook files (images in notes) from the browser's storage at
// notebook-file/<notebook>/<path>. vite.config.ts fills in VERSION and FILES
// when it builds the web version.

const VERSION = "__VERSION__";
const FILES = __FILES__;
const CACHE = `texnotes-${VERSION}`;
// Must match src/web/idb.ts.
const DB_NAME = "texnotes-web";

self.addEventListener("install", (e) => {
  e.waitUntil(
    caches
      .open(CACHE)
      .then((c) => c.addAll(FILES.map((f) => new Request(f, { cache: "reload" }))))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener("activate", (e) => {
  e.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k.startsWith("texnotes-") && k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

const TYPES = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  avif: "image/avif",
  svg: "image/svg+xml",
  bmp: "image/bmp",
  ico: "image/x-icon",
  pdf: "application/pdf",
  mp3: "audio/mpeg",
  ogg: "audio/ogg",
  oga: "audio/ogg",
  wav: "audio/wav",
  m4a: "audio/mp4",
  flac: "audio/flac",
  mp4: "video/mp4",
  m4v: "video/mp4",
  webm: "video/webm",
  mov: "video/quicktime",
  txt: "text/plain; charset=utf-8",
  md: "text/plain; charset=utf-8",
  tmd: "text/plain; charset=utf-8",
  tex: "text/plain; charset=utf-8",
};

function readFile(nb, path) {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open(DB_NAME);
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result;
      try {
        const req = db.transaction("files").objectStore("files").get([nb, path]);
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      } catch (err) {
        reject(err);
      } finally {
        db.close();
      }
    };
  });
}

async function vaultFile(url) {
  const rest = url.pathname.slice(url.pathname.indexOf("/notebook-file/") + "/notebook-file/".length);
  const [nb, ...parts] = rest.split("/").map(decodeURIComponent);
  const path = parts.join("/");
  if (!nb || !path || path.split("/").some((c) => c.startsWith("."))) return new Response("Not found", { status: 404 });
  const e = await readFile(nb, path).catch(() => null);
  if (!e || e.kind !== "file") return new Response("Not found", { status: 404 });
  const ext = path.slice(path.lastIndexOf(".") + 1).toLowerCase();
  return new Response(e.data || new Uint8Array(), {
    headers: {
      "Content-Type": TYPES[ext] || "application/octet-stream",
      "Cache-Control": "no-store",
      // Notebook files never run as pages of this site.
      "Content-Security-Policy": "sandbox; default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; media-src 'self'",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

self.addEventListener("fetch", (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== "GET" || url.origin !== self.location.origin) return;
  if (url.pathname.includes("/notebook-file/")) {
    e.respondWith(vaultFile(url));
    return;
  }
  // The app's own files: from the cache, so the app opens offline; the page itself from the network first.
  const page = e.request.mode === "navigate";
  e.respondWith(
    (async () => {
      const cache = await caches.open(CACHE);
      if (page) {
        try {
          const res = await Promise.race([fetch(e.request), new Promise((_, no) => setTimeout(() => no(new Error("slow")), 3000))]);
          if (res.ok) return res;
        } catch {}
        return (await cache.match("./index.html", { ignoreVary: true })) || (await cache.match("./", { ignoreVary: true })) || fetch(e.request);
      }
      return (await cache.match(e.request, { ignoreSearch: true, ignoreVary: true })) || fetch(e.request);
    })(),
  );
});
