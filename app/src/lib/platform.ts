// Platform checks for layout and features.

const ua = typeof navigator !== "undefined" ? navigator.userAgent : "";

export const isAndroid = /Android/i.test(ua);
/** The web version (vite build --mode web): notes in the browser, sync through GitHub's API. */
export const isWeb = import.meta.env?.VITE_TEXNOTES_WEB === "1";
/** iPadOS Safari says "Macintosh"; it has a touch screen. */
const isIos = /iPhone|iPad|iPod/i.test(ua) || (/Macintosh/.test(ua) && typeof navigator !== "undefined" && navigator.maxTouchPoints > 1);
/** WebView2 on Windows. (Node, under the tests, says "Node.js/..." on every system.) */
export const isWindows = /Windows NT/.test(ua);
export const isMobile = isAndroid || isIos;

/** Narrow layout: sidebars become drawers. */
export function narrowQuery(): MediaQueryList | null {
  return typeof matchMedia === "function" ? matchMedia("(max-width: 760px)") : null;
}

/** Human-friendly name for a vault location (folder path or content:// URI). */
export function vaultLabel(root: string): string {
  if (root.startsWith("content://")) {
    const decoded = decodeURIComponent(root);
    return decoded.split(/[/:]/).filter(Boolean).pop() ?? "Notebook";
  }
  return root.split(/[\\/]/).filter(Boolean).pop() ?? root;
}
