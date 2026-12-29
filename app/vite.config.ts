import { defineConfig, type Plugin } from "vite";
import { svelte } from "@sveltejs/vite-plugin-svelte";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";

const host = process.env.TAURI_DEV_HOST;
const here = fileURLToPath(new URL(".", import.meta.url));

/**
 * The web version (`vite build --mode web`, into dist-web/): the browser
 * backend in src/web/ in place of the one that talks to Tauri, a service
 * worker for offline use, and a manifest for the Home Screen.
 */
function webVersion(): Plugin {
  const swap: Record<string, string> = {
    [resolve(here, "src/lib/backend.ts")]: resolve(here, "src/web/backend.ts"),
  };
  const icons: [string, string, number][] = [
    ["src-tauri/icons/android/mipmap-xxxhdpi/ic_launcher.png", "icon-192.png", 192],
    ["src-tauri/icons/icon.png", "icon-512.png", 512],
    ["src-tauri/icons/ios/AppIcon-60x60@3x.png", "apple-touch-icon.png", 180],
  ];
  return {
    name: "texnotes-web",
    enforce: "pre",
    async resolveId(source, importer, options) {
      if (source === "@tauri-apps/plugin-dialog") return resolve(here, "src/web/stubs/dialog.ts");
      if (source === "@tauri-apps/plugin-opener") return resolve(here, "src/web/stubs/opener.ts");
      if (!importer || importer.includes("/src/web/")) return null;
      if (!source.endsWith("backend") && !source.endsWith("backend.ts")) return null;
      const r = await this.resolve(source, importer, { ...options, skipSelf: true });
      return r && swap[r.id] ? swap[r.id] : null;
    },
    transformIndexHtml(html) {
      return html
        .replace("<title>Cairn</title>", "<title>TeXnotes</title>")
        .replace(
          "</head>",
          `    <link rel="manifest" href="./manifest.webmanifest" />
    <link rel="apple-touch-icon" href="./apple-touch-icon.png" />
    <link rel="icon" type="image/png" href="./icon-192.png" />
    <meta name="apple-mobile-web-app-capable" content="yes" />
    <meta name="mobile-web-app-capable" content="yes" />
    <meta name="apple-mobile-web-app-title" content="TeXnotes" />
    <meta name="apple-mobile-web-app-status-bar-style" content="default" />
    <meta name="theme-color" content="#25282d" />
  </head>`,
        );
    },
    generateBundle(_options, bundle) {
      for (const [from, to] of icons) this.emitFile({ type: "asset", fileName: to, source: readFileSync(resolve(here, from)) });
      const manifest = {
        name: "TeXnotes",
        short_name: "TeXnotes",
        description: "Notes with LaTeX maths, synced through GitHub.",
        start_url: "./",
        scope: "./",
        display: "standalone",
        background_color: "#25282d",
        theme_color: "#25282d",
        icons: icons.map(([, f, n]) => ({ src: `./${f}`, sizes: `${n}x${n}`, type: "image/png", purpose: "any" })),
      };
      this.emitFile({ type: "asset", fileName: "manifest.webmanifest", source: JSON.stringify(manifest, null, 2) });
      const files = ["./", "./index.html", ...Object.keys(bundle).map((f) => `./${f}`), ...icons.map(([, f]) => `./${f}`), "./manifest.webmanifest"];
      const unique = [...new Set(files)].filter((f) => !f.endsWith(".map"));
      // A new version for every build whose files differ.
      let h = 0;
      for (const f of unique.sort()) for (const c of f) h = (Math.imul(h, 31) + c.charCodeAt(0)) | 0;
      const sw = readFileSync(resolve(here, "web/sw.js"), "utf8")
        .replace("__VERSION__", (h >>> 0).toString(36))
        .replace("__FILES__", JSON.stringify(unique));
      this.emitFile({ type: "asset", fileName: "sw.js", source: sw });
    },
  };
}

export default defineConfig(({ mode }) => {
  const web = mode === "web";
  return {
    plugins: [...(web ? [webVersion()] : []), svelte()],
    base: web ? "./" : "/",
    clearScreen: false,
    define: web ? { "import.meta.env.VITE_TEXNOTES_WEB": JSON.stringify("1") } : {},
    server: {
      port: web ? 1430 : 1420,
      strictPort: true,
      host: host || false,
      hmr: host ? { protocol: "ws", host, port: 1421 } : undefined,
      watch: { ignored: ["**/src-tauri/**"] },
    },
    build: {
      target: web ? ["es2022", "safari16"] : "es2022",
      outDir: web ? "dist-web" : "dist",
      sourcemap: false,
      chunkSizeWarningLimit: 2000,
    },
    test: {
      include: ["src/**/*.test.ts"],
      environment: "node",
    },
  };
});
