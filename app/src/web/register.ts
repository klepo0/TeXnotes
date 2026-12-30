// The web version's start: the service worker (offline use, images in
// notes) and a request that the browser keep the notes when space runs low.

if ("serviceWorker" in navigator) {
  navigator.serviceWorker.register("./sw.js").catch((e) => console.warn("TeXnotes: no offline copy:", e));
}
// Safari keeps the storage of a Home Screen app; elsewhere this asks for the same.
void navigator.storage?.persist?.().catch(() => false);
export {};
