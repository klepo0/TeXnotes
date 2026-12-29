<script lang="ts">
  // A LaTeX file of the notebook drawn as a page (read only). The page is
  // made from the file, the files it \input-s, the author's .sty files and
  // the .bbl beside it (see latex/render.ts), and drawn again when any of
  // them changes on disk.
  import { untrack } from "svelte";
  import { app, type Tab } from "../app.svelte";
  import { backend } from "../backend";
  import { renderLatex, type LatexPage, type LatexSources } from "../latex/render";
  import { PageInputs } from "../latex/watch";
  import { fileName } from "../paths";

  let { tab }: { tab: Tab } = $props();
  let page = $state<LatexPage | null>(null);
  let failed = $state<string | null>(null);
  let showWarnings = $state(false);
  let scroller: HTMLDivElement;
  let gen = 0;
  /** What the page on screen was drawn from (see latex/watch.ts). */
  let inputs: PageInputs | null = null;

  /** The notebook as it is now. Read outside any effect's tracking: only fileSeq starts a redraw. */
  function sources(): LatexSources {
    const exists = new Set(untrack(() => app.filePaths));
    return {
      read: (p) => backend.readTextFile(p),
      exists: (p) => exists.has(p),
      imageUrl: (p) => untrack(() => app.imageSrc(p)),
    };
  }

  /** Draw the page. The one on screen stays (and keeps its scroll position) until the new one is ready. */
  async function draw(path: string) {
    const my = ++gen;
    const rec = new PageInputs();
    try {
      const out = await renderLatex(path, rec.record(sources()));
      if (my !== gen) return;
      page = out;
      failed = null;
      inputs = rec;
    } catch (e) {
      if (my !== gen) return;
      failed = e instanceof Error ? e.message : String(e);
      inputs = rec;
    }
  }

  // Another file in this tab: start from an empty page.
  $effect(() => {
    const path = tab.path;
    untrack(() => {
      page = null;
      inputs = null;
      void draw(path);
    });
  });

  // Changes on disk, and the file list once it is read again after them (a
  // file added or removed): draw again only if they touch what the page was
  // drawn from.
  $effect(() => {
    void app.fileSeq;
    void app.entries;
    const t = setTimeout(() => {
      const path = untrack(() => tab.path);
      const was = inputs;
      if (!was) return;
      const my = gen;
      void was.stale(sources()).then((stale) => {
        if (stale && my === gen && inputs === was) void draw(path);
      });
    }, 150);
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
