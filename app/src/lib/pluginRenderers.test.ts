// Renderer plugins (plugins.ts, "render" permission): a plugin draws .tex
// files through cairn.latex.setRenderer, reading only what the page on screen
// may reach, and only while it draws it.
//
// The plugin's own code runs in the real bootstrap (as in adv_plugins.test.ts),
// driven by a fake Worker, with a mocked backend.

import { describe, it, expect, vi, beforeEach } from "vitest";

const config = new Map<string, string>();

vi.mock("./backend", () => ({
  backend: {
    listConfig: async (dir: string) =>
      [...config.keys()].filter((k) => k.startsWith(dir + "/") && !k.slice(dir.length + 1).includes("/")).map((k) => k.slice(dir.length + 1)),
    readConfig: async (name: string) => config.get(name) ?? null,
    pluginApprovals: async () => approveAll(config),
    setPluginApproval: async () => {},
    // A symlink that leads out of the notebook (see plugin_can_read).
    pluginCanRead: async (p: string) => !p.startsWith("link-out/"),
  },
}));

import { PluginHost, parseManifest, type PluginRenderer, type RenderSources } from "./plugins";
import { approveAll } from "./plugins.testutil";
import { PageDrawer } from "./latex/watch";
import type { LatexSources } from "./latex/render";

class FakeWorker {
  static all: FakeWorker[] = [];
  terminated = false;
  onmessage: ((e: { data: unknown }) => unknown) | null = null;
  onerror: ((e: { message: string }) => unknown) | null = null;
  deliver: ((m: unknown) => void) | null = null;
  constructor(public url: string) {
    FakeWorker.all.push(this);
  }
  postMessage(m: unknown) {
    if (this.deliver) return this.deliver(m);
    if ((m as { type: string }).type === "ping") void this.onmessage?.({ data: { type: "pong" } });
  }
  terminate() {
    this.terminated = true;
  }
}

const toasts: string[] = [];
let renderers: (PluginRenderer | null)[] = [];
const makeHost = () =>
  new PluginHost({
    notePaths: () => [],
    activePath: () => null,
    getSelection: () => null,
    replaceSelection: () => false,
    toast: (m) => toasts.push(m),
    setLatexRenderer: (r) => renderers.push(r),
  });

/** Start `file` and run its code in the real bootstrap (see adv_plugins.test.ts runRealWorker). */
async function startReal(host: PluginHost, files: string[]) {
  const blobs: Blob[] = [];
  const create = URL.createObjectURL.bind(URL);
  const spy = vi.spyOn(URL, "createObjectURL").mockImplementation((b) => (blobs.push(b as Blob), create(b as Blob)));
  await host.sync(files);
  spy.mockRestore();
  for (const [i, w] of FakeWorker.all.entries()) {
    if (w.deliver) continue;
    const scope: { onmessage?: (e: { data: unknown }) => unknown } = {};
    w.deliver = (m) => {
      const data = structuredClone(m);
      queueMicrotask(() => void scope.onmessage?.({ data }));
    };
    const post = (m: unknown) => {
      const data = structuredClone(m);
      queueMicrotask(() => void w.onmessage?.({ data }));
    };
    new Function("self", "postMessage", await blobs[i].text())(scope, post);
  }
  await settle();
}
const settle = async () => {
  for (let i = 0; i < 8; i++) await new Promise((r) => setTimeout(r, 0));
};

/** Sources of a made-up notebook. */
function sources(files: Record<string, string>): RenderSources & { asked: string[] } {
  const asked: string[] = [];
  return {
    asked,
    read: async (p) => (asked.push(p), files[p] ?? null),
    exists: async (p) => p in files,
    imageUrl: (p) => (p in files ? `vault://${p}` : null),
  };
}

const RENDERER = `// @name Tex drawer
// @version 2.1
// @author Someone
// @license MIT
// @homepage https://example.org/tex
// @permissions render
cairn.latex.setRenderer(async (doc) => {
  const main = await doc.read(doc.path);
  const other = await doc.read("ch/one.tex");
  const pic = await doc.imageUrl("fig.png");
  return { html: "<p>" + main + "|" + other + "|" + pic + "</p>", title: "T", warnings: ["w1"] };
}, { css: "p { color: red }", script: "layout()" });
`;

beforeEach(() => {
  config.clear();
  toasts.length = 0;
  renderers = [];
  FakeWorker.all = [];
  (globalThis as unknown as { Worker: unknown }).Worker = FakeWorker;
});

describe("renderer plugins", () => {
  it("draw a page through the files it may reach, and say which ones it used", async () => {
    config.set("plugins/tex.js", RENDERER);
    const host = makeHost();
    await startReal(host, ["tex.js"]);
    const r = renderers.at(-1)!;
    expect(r.file).toBe("tex.js");
    expect(r.name).toBe("Tex drawer");
    const src = sources({ "main.tex": "M", "ch/one.tex": "O", "fig.png": "" });
    const page = await r.render("main.tex", src);
    expect(page.html).toBe("<p>M|O|vault://fig.png</p>");
    expect(page.title).toBe("T");
    expect(page.warnings).toEqual(["w1"]);
    expect(page.css).toBe("p { color: red }");
    expect(page.script).toBe("layout()");
    expect(page.files.sort()).toEqual(["ch/one.tex", "fig.png", "main.tex"]);
  });

  it("files it could not read are not counted as used", async () => {
    config.set("plugins/tex.js", RENDERER);
    const host = makeHost();
    await startReal(host, ["tex.js"]);
    const page = await renderers.at(-1)!.render("main.tex", sources({ "main.tex": "M" }));
    expect(page.html).toBe("<p>M|null|null</p>");
    expect(page.files).toEqual(["main.tex"]);
  });

  it("a missing \\input or figure that turns up later draws the page again", async () => {
    config.set("plugins/tex.js", RENDERER);
    const host = makeHost();
    await startReal(host, ["tex.js"]);
    const r = renderers.at(-1)!;
    const files: Record<string, string> = { "main.tex": "M" };
    // The notebook as TexView gives it (exists answers from the file list).
    const now = (): LatexSources => ({
      read: async (p) => files[p] ?? null,
      exists: (p) => p in files,
      imageUrl: (p) => `vault://${p}`,
    });
    const shown: string[] = [];
    const drawer = new PageDrawer((path, src) => r.render(path, src), now, (page) => page && shown.push(page.html));
    await drawer.draw("main.tex");
    expect(shown).toEqual(["<p>M|null|null</p>"]);
    // An unrelated file: nothing to draw.
    files["other.md"] = "x";
    await drawer.changed();
    expect(shown).toHaveLength(1);
    // The include arrives (by sync, say), without any change to main.tex.
    files["ch/one.tex"] = "O";
    await drawer.changed();
    expect(shown.at(-1)).toBe("<p>M|O|null</p>");
    // Then the figure.
    files["fig.png"] = "";
    await drawer.changed();
    expect(shown.at(-1)).toBe("<p>M|O|vault://fig.png</p>");
  });

  it("only plain paths inside the notebook can be looked up", async () => {
    const host = makeHost();
    const manifest = parseManifest("tex.js", RENDERER);
    const src = sources({ "main.tex": "M" });
    const renders = new Map([[1, { src, files: new Set<string>(), css: "", script: "", resolve: () => {}, reject: () => {}, timer: 0 as unknown as ReturnType<typeof setTimeout> }]]);
    for (const bad of ["/etc/passwd", "../x.tex", "a/../main.tex", "./main.tex", "a//b.tex", "a\\b.tex", ""]) {
      for (const m of ["render.read", "render.exists", "render.imageUrl"]) {
        await expect(host.handle(manifest, m, ["1", bad], renders)).rejects.toThrow(/not a path inside the notebook/);
      }
    }
    expect(src.asked).toEqual([]);
    expect(await host.handle(manifest, "render.read", ["1", "main.tex"], renders)).toBe("M");
  });

  it("files a symlink leads out of the notebook, and files that cannot be read, are null", async () => {
    const host = makeHost();
    const manifest = parseManifest("tex.js", RENDERER);
    const src: RenderSources = {
      read: async (p) => {
        if (p === "broken.tex") throw new Error("not found");
        return `text of ${p}`;
      },
      exists: () => true,
      imageUrl: (p) => `vault://${p}`,
    };
    const files = new Set<string>();
    const renders = new Map([[1, { src, files, css: "", script: "", resolve: () => {}, reject: () => {}, timer: 0 as unknown as ReturnType<typeof setTimeout> }]]);
    expect(await host.handle(manifest, "render.read", ["1", "link-out/secrets.tex"], renders)).toBeNull();
    expect(await host.handle(manifest, "render.imageUrl", ["1", "link-out/pic.png"], renders)).toBeNull();
    expect(await host.handle(manifest, "render.read", ["1", "broken.tex"], renders)).toBeNull();
    expect(await host.handle(manifest, "render.read", ["1", "ok.tex"], renders)).toBe("text of ok.tex");
    expect([...files]).toEqual(["ok.tex"]);
  });

  it("where the app has no frame for plugin pages (the web version), the built-in converter stays and a toast says so", async () => {
    config.set("plugins/tex.js", RENDERER);
    const host = new PluginHost({ notePaths: () => [], activePath: () => null, getSelection: () => null, replaceSelection: () => false, toast: (m) => toasts.push(m) });
    await startReal(host, ["tex.js"]);
    expect(toasts.join(" ")).toMatch(/only in the desktop app/);
  });

  it("cannot read anything outside a page it is drawing", async () => {
    config.set("plugins/tex.js", RENDERER);
    const host = makeHost();
    const manifest = parseManifest("tex.js", RENDERER);
    await expect(host.handle(manifest, "render.read", ["1", "secret.tex"], new Map())).rejects.toThrow(/while a page is being drawn/);
    // Without the permission, not even then.
    await expect(host.handle({ ...manifest, permissions: [] }, "render.read", ["1", "x"])).rejects.toThrow(/"render" permission/);
  });

  it("a plugin without the render permission cannot set a renderer", async () => {
    config.set("plugins/sneaky.js", "// @name Sneaky\ncairn.latex.setRenderer(async () => ({ html: 'x' }));\n");
    const host = makeHost();
    await startReal(host, ["sneaky.js"]);
    expect(renderers).toEqual([]);
    expect(toasts.join(" ")).toMatch(/does not have the "render" permission/);
  });

  it("the last plugin to set a renderer draws, and the one before takes over when it stops", async () => {
    config.set("plugins/a.js", RENDERER.replace("Tex drawer", "A"));
    config.set("plugins/b.js", RENDERER.replace("Tex drawer", "B"));
    const host = makeHost();
    await startReal(host, ["a.js", "b.js"]);
    expect(renderers.at(-1)?.file).toBe("b.js");
    host.stop("b.js");
    expect(renderers.at(-1)?.file).toBe("a.js");
    host.stop("a.js");
    expect(renderers.at(-1)).toBeNull();
  });

  it("a page still being drawn fails when the plugin stops", async () => {
    config.set("plugins/slow.js", "// @name Slow\n// @permissions render\ncairn.latex.setRenderer(() => new Promise(() => {}));\n");
    const host = makeHost();
    await startReal(host, ["slow.js"]);
    const page = renderers.at(-1)!.render("main.tex", sources({}));
    host.stop("slow.js");
    await expect(page).rejects.toThrow(/was stopped/);
  });

  it("an error in the renderer comes back as the page's error", async () => {
    config.set("plugins/bad.js", "// @name Bad\n// @permissions render\ncairn.latex.setRenderer(async () => { throw new Error('no luck'); });\n");
    const host = makeHost();
    await startReal(host, ["bad.js"]);
    await expect(renderers.at(-1)!.render("main.tex", sources({}))).rejects.toThrow("no luck");
  });
});

describe("plugin header", () => {
  it("reads version, author, licence and an https home page", () => {
    const m = parseManifest("tex.js", RENDERER);
    expect(m).toMatchObject({ version: "2.1", author: "Someone", license: "MIT", homepage: "https://example.org/tex", permissions: ["render"] });
    expect(parseManifest("x.js", "// @homepage javascript:alert(1)\n").homepage).toBe("");
    expect(parseManifest("x.js", "").version).toBe("");
  });
});
