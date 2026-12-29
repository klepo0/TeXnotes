<script lang="ts">
  // A LaTeX file of the notebook drawn as a page (read only). The page is
  // made from the file, the files it \input-s, the author's .sty files and
  // the .bbl beside it (see latex/render.ts), and drawn again when any of
  // them changes on disk.
  import { app, type Tab } from "../app.svelte";
  import { backend } from "../backend";
  import { renderLatex, type LatexPage } from "../latex/render";
  import { fileName } from "../paths";

  let { tab }: { tab: Tab } = $props();
  let page = $state<LatexPage | null>(null);
  let failed = $state<string | null>(null);
  let showWarnings = $state(false);
  let scroller: HTMLDivElement;
  let gen = 0;
  /** The text of each file the page was made from: a change elsewhere does not draw it again. */
  let seen = new Map<string, string | null>();

  async function draw() {
    const my = ++gen;
    const read = new Map<string, string | null>();
    const exists = new Set(app.filePaths);
    try {
      const out = await renderLatex(tab.path, {
        read: async (p) => {
          const text = await backend.readTextFile(p);
          read.set(p, text);
          return text;
        },
        exists: (p) => exists.has(p),
        imageUrl: (p) => app.imageSrc(p),
      });
      if (my !== gen) return;
      page = out;
      failed = null;
      seen = read;
    } catch (e) {
      if (my !== gen) return;
      failed = e instanceof Error ? e.message : String(e);
    }
  }

  // Changes on disk: draw again only if one of the page's files changed.
  async function maybeRedraw() {
    if (!page || seen.size === 0) return draw();
    for (const [p, text] of seen) {
      if ((await backend.readTextFile(p).catch(() => null)) !== text) return draw();
    }
  }

  $effect(() => {
    void tab.path;
    page = null;
    seen = new Map();
    void draw();
  });

  $effect(() => {
    void app.fileSeq;
    const t = setTimeout(() => void maybeRedraw(), 150);
    return () => clearTimeout(t);
  });

  // Take the keyboard focus when shown and when asked, as the image view does.
  $effect(() => {
    void app.imageFocus;
    const id = requestAnimationFrame(() => {
      if (!app.renaming && !app.switcherOpen && !app.paletteOpen && !app.dialog && !app.settingsOpen && !app.historyFor) scroller?.focus({ preventScroll: true });
    });
    return () => cancelAnimationFrame(id);
  });

  function onClick(e: MouseEvent) {
    const a = (e.target as HTMLElement).closest("a");
    if (!a) return;
    e.preventDefault();
    const href = a.getAttribute("href") ?? "";
    if (href.startsWith("#") && href.length > 1) {
      // A reference, citation or footnote of this page: scroll to it here.
      const id = decodeURIComponent(href.slice(1));
      scroller.querySelector(`[id="${CSS.escape(id)}"]`)?.scrollIntoView({ block: "center" });
    } else if (/^(https?|mailto):/i.test(href)) app.openUrl(href);
  }
</script>

<div class="tex-view" data-testid="tex-view">
  <div class="bar">
    <span class="info" title={tab.path}>{fileName(tab.path)}{page && page.files.length > 1 ? ` · ${page.files.length} files` : ""}</span>
    {#if page && page.warnings.length}
      <button class="btn" aria-pressed={showWarnings} onclick={() => (showWarnings = !showWarnings)} data-testid="tex-warnings-toggle">
        {page.warnings.length} {page.warnings.length === 1 ? "warning" : "warnings"}
      </button>
    {/if}
    {#if !app.isMobile}
      <button class="btn" onclick={() => app.openAttachment(tab.path)} data-testid="tex-open-default">Open in default app</button>
    {/if}
  </div>
  {#if showWarnings && page}
    <ul class="warnings" data-testid="tex-warnings">
      {#each page.warnings as w, i (i)}<li>{w}</li>{/each}
    </ul>
  {/if}
  <!-- Focusable so that the keys scroll the page. -->
  <!-- svelte-ignore a11y_no_noninteractive_tabindex, a11y_click_events_have_key_events, a11y_no_noninteractive_element_interactions -->
  <div class="scroller" bind:this={scroller} tabindex="0" role="document" aria-label={fileName(tab.path)} onclick={onClick}>
    {#if failed}
      <p class="state" role="alert" data-testid="tex-failed">Could not show {fileName(tab.path)}: {failed}</p>
    {:else if page}
      <article class="md-render tex-doc" data-testid="tex-page">
        {@html page.html}
      </article>
    {:else}
      <p class="state muted">Drawing {fileName(tab.path)}…</p>
    {/if}
  </div>
</div>

<style>
  .tex-view {
    display: flex;
    flex-direction: column;
    height: 100%;
    min-height: 0;
  }
  .bar {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 6px 12px;
    border-bottom: 1px solid var(--border);
    flex: none;
  }
  .info {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    color: var(--text-muted);
    font-size: 0.9em;
  }
  .warnings {
    margin: 0;
    padding: 6px 12px 6px 30px;
    max-height: 30%;
    overflow: auto;
    border-bottom: 1px solid var(--border);
    color: var(--text-muted);
    font-size: 0.9em;
    flex: none;
  }
  .scroller {
    flex: 1;
    min-height: 0;
    overflow: auto;
    outline: none;
    user-select: text;
    -webkit-user-select: text;
  }
  .scroller .md-render {
    max-width: var(--line-width);
    margin: 0 auto;
    padding: 28px 32px 30vh;
  }
  .state {
    padding: 24px;
  }
</style>
