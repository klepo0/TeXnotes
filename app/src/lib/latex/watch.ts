// What a drawn LaTeX page depended on, and whether a change on disk touches
// it: the text of each file it read, whether each file it looked for was
// there, and the URL of each image it showed. A change to anything else in
// the notebook (another note, an unrelated attachment) leaves the page as
// it is, with its scroll position.

import type { LatexSources } from "./render";

export class PageInputs {
  readonly texts = new Map<string, string | null>();
  readonly lookups = new Map<string, boolean>();
  readonly images = new Map<string, string>();

  /** `src`, recording each answer it gives. */
  record(src: LatexSources): LatexSources {
    return {
      read: async (p) => {
        const t = await src.read(p);
        this.texts.set(p, t);
        return t;
      },
      exists: (p) => {
        const e = src.exists(p);
        this.lookups.set(p, e);
        return e;
      },
      imageUrl: (p) => {
        const u = src.imageUrl(p);
        this.images.set(p, u);
        return u;
      },
    };
  }

  /** True if `now` answers anything the page asked differently, so the page must be drawn again. */
  async stale(now: LatexSources): Promise<boolean> {
    for (const [p, e] of this.lookups) if (now.exists(p) !== e) return true;
    for (const [p, u] of this.images) if (now.imageUrl(p) !== u) return true;
    for (const [p, t] of this.texts) if ((await now.read(p).catch(() => null)) !== t) return true;
    return false;
  }
}

/**
 * Draws one LaTeX page and keeps it up to date. `changed()` is called for
 * each change on disk; one that comes while a page is being drawn is not
 * lost: once that page is shown, it is checked against the notebook again.
 */
export class PageDrawer<P> {
  private gen = 0;
  private inputs: PageInputs | null = null;
  private path = "";
  /** Changes seen since the draw in progress started. */
  private missed = false;
  private drawing = false;

  constructor(
    private readonly render: (path: string, src: LatexSources) => Promise<P>,
    private readonly sources: () => LatexSources,
    private readonly show: (page: P | null, error: string | null) => void,
  ) {}

  /** Draw `path`, or the same file again. */
  async draw(path: string): Promise<void> {
    this.path = path;
    const my = ++this.gen;
    const rec = new PageInputs();
    this.missed = false;
    this.drawing = true;
    let page: P | null = null;
    let error: string | null = null;
    try {
      page = await this.render(path, rec.record(this.sources()));
    } catch (e) {
      error = e instanceof Error ? e.message : String(e);
    }
    if (my !== this.gen) return;
    this.drawing = false;
    this.inputs = rec;
    this.show(page, error);
    if (this.missed) await this.changed();
  }

  /** Something changed on disk: draw again if it touches what the page was drawn from. */
  async changed(): Promise<void> {
    if (this.drawing || !this.inputs) {
      this.missed = true;
      return;
    }
    const was = this.inputs;
    const my = this.gen;
    if ((await was.stale(this.sources())) && my === this.gen && this.inputs === was) await this.draw(this.path);
  }
}
