<script lang="ts">
  // A page that a renderer plugin drew, in a frame of its own: the plugin's
  // stylesheet and script (TeXglass lays out its diagrams with one) reach that
  // page and nothing else. The frame is sandboxed (an origin of its own, so no
  // access to this page, its storage or the app's IPC) and loads the empty
  // page of src-tauri/src/plugin_page.rs, whose Content-Security-Policy lets
  // it load nothing from the network. This page sends it the sanitized HTML;
  // it sends back clicks on links and the app's keys.
  import { app } from "../app.svelte";

  let { html, css, script, theme, label }: { html: string; css: string; script: string; theme: "light" | "dark"; label: string } = $props();

  let frame: HTMLIFrameElement | undefined = $state();
  let ready = false;

  /** The frame page's address (as vault:// in backend.ts: Windows and Android serve custom schemes over http). */
  const src = /Windows|Android/i.test(typeof navigator !== "undefined" ? navigator.userAgent : "") ? "http://plugin-page.localhost/" : "plugin-page://localhost/";

  function post(m: unknown) {
    // The frame's origin is opaque, so "*": what goes there is the page it shows anyway.
    frame?.contentWindow?.postMessage(m, "*");
  }

  $effect(() => {
    const t = theme;
    if (ready) post({ type: "theme", theme: t });
  });

  // The page drawn again (a file it uses changed): the frame swaps the HTML and keeps its scroll position.
  let sent = "";
  $effect(() => {
    const h = html;
    if (ready && h !== sent) {
      sent = h;
      post({ type: "update", html: h });
    }
  });

  $effect(() => {
    const onMessage = (e: MessageEvent) => {
      if (!frame || e.source !== frame.contentWindow) return;
      const m = (e.data ?? {}) as { type?: string; href?: unknown; key?: unknown; code?: unknown; ctrlKey?: unknown; metaKey?: unknown; altKey?: unknown; shiftKey?: unknown };
      if (m.type === "ready" && !ready) {
        ready = true;
        sent = html;
        post({ type: "page", html, css, script, theme });
      } else if (m.type === "open-url") {
        const href = String(m.href ?? "");
        if (/^(https?|mailto):/i.test(href)) app.openUrl(href);
      } else if (m.type === "key") {
        window.dispatchEvent(
          new KeyboardEvent("keydown", {
            key: String(m.key ?? ""),
            code: String(m.code ?? ""),
            ctrlKey: !!m.ctrlKey,
            metaKey: !!m.metaKey,
            altKey: !!m.altKey,
            shiftKey: !!m.shiftKey,
            bubbles: true,
            cancelable: true,
          }),
        );
      }
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  });
</script>

<iframe bind:this={frame} {src} sandbox="allow-scripts" referrerpolicy="no-referrer" title={label} data-testid="plugin-frame"></iframe>

<style>
  iframe {
    display: block;
    width: 100%;
    height: 100%;
    border: 0;
    background: transparent;
  }
</style>
