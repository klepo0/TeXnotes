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
