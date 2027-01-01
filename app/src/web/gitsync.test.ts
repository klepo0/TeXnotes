// The web version's GitHub sync against a GitHub stand-in that keeps a
// repository in memory and answers the REST calls the sync makes.

import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { conflictName, GitHubSync, mergeText, parseRepoUrl } from "./gitsync";
import { putNotebook } from "./idb";
import { gitOid, WebVault } from "./vault";
import { FakeGitHub } from "./fakeGithub";

let gh: FakeGitHub;
let n = 0;

async function device(name: string) {
  const nb = `${name}-${++n}`;
  await putNotebook({ name: nb, created: 0 });
  const v = await WebVault.open(nb);
  const s = new GitHubSync(v);
  await s.load();
  await s.setup("https://github.com/me/notes", "token", "", name);
  return { v, s };
}

function text(v: WebVault, p: string) {
  return v.readNote(p).content;
}

beforeEach(() => {
  gh = new FakeGitHub();
  globalThis.fetch = gh.fetch as typeof fetch;
});

describe("web sync with GitHub", () => {
  it("sends notes to an empty repository and brings them to another device", async () => {
    const a = await device("iPhone");
    await a.v.createNote("Maths/Groups.tmd", "# Groups\n\nA group $G$.\n");
    await a.v.createNote("Index.tmd", "See [[Groups]].\n");
    await a.v.writeConfigBytes("settings.json", new TextEncoder().encode("{}"));
    const st = await a.s.sync();
    expect(st.lastError).toBeNull();
    expect(gh.headTree()).toEqual({ "Index.tmd": "See [[Groups]].\n", "Maths/Groups.tmd": "# Groups\n\nA group $G$.\n" });

    const b = await device("iPad");
    expect((await b.s.sync()).lastPulled).toBe(2);
    expect(text(b.v, "Maths/Groups.tmd")).toContain("A group $G$.");
    expect(b.v.backlinks("Maths/Groups.tmd").map((x) => x.source)).toEqual(["Index.tmd"]);
    // A sync with nothing new sends nothing.
    gh.requests = [];
    await b.s.sync();
    expect(gh.requests.filter((r) => r.startsWith("POST") || r.startsWith("PATCH"))).toEqual([]);
  });

  it("merges edits to different lines and keeps both versions of the same line", async () => {
    await gh.commitFiles({ "n.tmd": "one\ntwo\nthree\n" });
    const a = await device("iPhone");
    await a.s.sync();
    await gh.commitFiles({ "n.tmd": "one\ntwo\nthree, from the desktop\n" });
    await a.v.writeNote("n.tmd", "one, from the phone\ntwo\nthree\n", a.v.readNote("n.tmd").hash);
    const st = await a.s.sync();
    expect(st.lastError).toBeNull();
    expect(text(a.v, "n.tmd")).toBe("one, from the phone\ntwo\nthree, from the desktop\n");
    expect(gh.headTree()["n.tmd"]).toBe("one, from the phone\ntwo\nthree, from the desktop\n");

    await gh.commitFiles({ "n.tmd": "ONE\ntwo\nthree, from the desktop\n" });
    await a.v.writeNote("n.tmd", "uno\ntwo\nthree, from the desktop\n", a.v.readNote("n.tmd").hash);
    const st2 = await a.s.sync();
    expect(text(a.v, "n.tmd")).toBe("uno\ntwo\nthree, from the desktop\n");
    expect(st2.conflicts).toHaveLength(1);
    expect(st2.conflicts[0]).toMatch(/^n \(conflict \d{4}-\d\d-\d\d \d{4} iPhone\)\.tmd$/);
    expect(text(a.v, st2.conflicts[0])).toBe("ONE\ntwo\nthree, from the desktop\n");
    expect(Object.keys(gh.headTree()).sort()).toEqual([st2.conflicts[0], "n.tmd"].sort());
  });

  it("takes deletions both ways and never pushes hidden files", async () => {
    await gh.commitFiles({ "a.tmd": "a\n", "b.tmd": "b\n", ".github/workflows/x.yml": "on: push\n" });
    const a = await device("iPhone");
    await a.s.sync();
    expect(a.v.has(".github/workflows/x.yml")).toBe(false);
    await gh.commitFiles({ "a.tmd": null });
    await a.v.delete("b.tmd");
    await a.s.sync();
    expect(a.v.has("a.tmd")).toBe(false);
    expect(gh.headTree()).toEqual({ ".github/workflows/x.yml": "on: push\n" });
  });

  it("goes again when someone pushes between its read and its push", async () => {
    await gh.commitFiles({ "a.tmd": "a\n" });
    const a = await device("iPhone");
    await a.s.sync();
    await a.v.createNote("phone.tmd", "from the phone\n");
    gh.beforeUpdate = () => gh.commitFiles({ "desk.tmd": "from the desktop\n" });
    const st = await a.s.sync();
    expect(st.lastError).toBeNull();
    expect(Object.keys(gh.headTree()).sort()).toEqual(["a.tmd", "desk.tmd", "phone.tmd"]);
    expect(text(a.v, "desk.tmd")).toBe("from the desktop\n");
  });

  it("keeps another device's revert of a file it just pulled when its push has to go again", async () => {
    await gh.commitFiles({ "a.tmd": "v0\n", "b.tmd": "b\n" });
    const a = await device("iPhone");
    await a.s.sync();
    await gh.commitFiles({ "a.tmd": "v1\n" });
    await a.v.writeNote("b.tmd", "b, from the phone\n", a.v.readNote("b.tmd").hash);
    // While the phone sends its edit to b, the desktop puts a back as it was.
    gh.beforeUpdate = () => gh.commitFiles({ "a.tmd": "v0\n" });
    const st = await a.s.sync();
    expect(st.lastError).toBeNull();
    expect(gh.headTree()).toEqual({ "a.tmd": "v0\n", "b.tmd": "b, from the phone\n" });
    expect(text(a.v, "a.tmd")).toBe("v0\n");
    expect(st.conflicts).toEqual([]);
  });

  it("starts from what another tab's sync left, so a pulled change is not sent back", async () => {
    await gh.commitFiles({ "a.tmd": "v0\n" });
    const one = await device("iPhone");
    await one.s.sync();
    // A second tab on the same notebook, opened now.
    const v2 = await WebVault.open(one.v.name);
    const two = new GitHubSync(v2);
    await two.load();
    await gh.commitFiles({ "a.tmd": "v1\n" });
    await one.s.sync();
    await vi.waitFor(() => expect(text(v2, "a.tmd")).toBe("v1\n"));
    await gh.commitFiles({ "a.tmd": "v0\n" });
    const st = await two.sync();
    expect(st.lastError).toBeNull();
    expect(gh.headTree()).toEqual({ "a.tmd": "v0\n" });
    expect(text(v2, "a.tmd")).toBe("v0\n");
    expect(st.conflicts).toEqual([]);
  });

  it("runs one sync at a time across tabs", async () => {
    await gh.commitFiles({ "a.tmd": "a\n" });
    const one = await device("iPhone");
    await one.s.sync();
    const two = new GitHubSync(await WebVault.open(one.v.name));
    await two.load();
    await one.v.createNote("b.tmd", "b\n");
    const [x, y] = await Promise.all([one.s.sync(), two.sync()]);
    expect([x.lastError, y.lastError]).toEqual([null, null]);
    expect(gh.headTree()).toEqual({ "a.tmd": "a\n", "b.tmd": "b\n" });
    expect(gh.requests.filter((r) => r.startsWith("PATCH"))).toHaveLength(1);
  });

  it("stays disconnected (or on the new repository) when another tab was syncing", async () => {
    await gh.commitFiles({ "a.tmd": "a\n" });
    const one = await device("iPhone");
    await one.s.sync();
    await one.v.createNote("b.tmd", "b\n");
    // GitHub answers slowly while the first tab syncs.
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const fetch = gh.fetch;
    let held = false;
    globalThis.fetch = (async (...args: Parameters<typeof fetch>) => {
      if (!held) {
        held = true;
        await gate;
      }
      return fetch(...args);
    }) as typeof globalThis.fetch;
    const syncing = one.s.sync();
    const two = new GitHubSync(await WebVault.open(one.v.name));
    await two.load();
    let disconnected = false;
    const off = two.disconnect().then(() => (disconnected = true));
    await new Promise((r) => setTimeout(r, 20));
    expect(disconnected).toBe(false);
    release();
    await Promise.all([syncing, off]);
    const again = new GitHubSync(await WebVault.open(one.v.name));
    await again.load();
    expect(again.configured).toBe(false);
    expect((await one.s.sync()).configured).toBe(false);

    // Connecting another repository while a sync runs: the sync does not put the old one back.
    await again.setup("https://github.com/me/notes", "token", "", "iPhone");
    held = false;
    const gate2 = new Promise<void>((r) => (release = r));
    globalThis.fetch = (async (...args: Parameters<typeof fetch>) => {
      if (!held) {
        held = true;
        await gate2;
      }
      return fetch(...args);
    }) as typeof globalThis.fetch;
    const s2 = again.sync();
    const three = new GitHubSync(again["vault"]);
    await three.load();
    const moved = three.setup("https://github.com/me/notes", "token2", "", "iPad");
    release();
    await Promise.all([s2, moved]);
    const last = new GitHubSync(await WebVault.open(one.v.name));
    await last.load();
    expect(last.status().device).toBe("iPad");
  });

  it("refuses to empty the repository when the notebook looks empty", async () => {
    await gh.commitFiles({ "a.tmd": "a\n" });
    const a = await device("iPhone");
    await a.s.sync();
    await a.v.delete("a.tmd");
    const st = await a.s.sync();
    expect(st.lastError).toMatch(/looks empty/);
    expect(gh.headTree()).toEqual({ "a.tmd": "a\n" });
  });

  it("lists, reads and restores earlier versions", async () => {
    await gh.commitFiles({ "a.tmd": "first\n" });
    await gh.commitFiles({ "a.tmd": "second\n" });
    const a = await device("iPhone");
    await a.s.sync();
    const h = await a.s.history("a.tmd");
    expect(h).toHaveLength(2);
    expect(await a.s.revision(h[1].id, "a.tmd")).toBe("first\n");
    await a.s.restore("a.tmd", h[1].id);
    expect(text(a.v, "a.tmd")).toBe("first\n");
  });

  it("restores an earlier version of an image byte for byte", async () => {
    const a = await device("iPhone");
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xff, 0x00, 0xfe]);
    await a.v.createFile("figure.png", png);
    await a.s.sync();
    await a.v.syncWrite("figure.png", new Uint8Array([1, 2, 3]), a.v.oidOf("figure.png"), false);
    await a.s.sync();
    const h = await a.s.history("figure.png");
    expect(h).toHaveLength(2);
    await a.s.restore("figure.png", h[1].id);
    expect([...(await a.v.readBytes("figure.png"))]).toEqual([...png]);
  });
});

describe("changes after the web sync scan", () => {
  // A second tab can commit before this tab receives its notification.
  beforeEach(() => vi.stubGlobal("BroadcastChannel", undefined));
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  async function start(path = "n.tmd") {
    await gh.commitFiles({ [path]: "base\n" });
    const a = await device("phone");
    expect((await a.s.sync()).lastError).toBeNull();
    await gh.commitFiles({ [path]: "incoming\n" });
    return a;
  }

  // Withhold a specific blob response until the local save has committed.
  async function duringPull(s: GitHubSync, change: () => Promise<unknown>, blob = "incoming\n") {
    const oid = await gitOid(new TextEncoder().encode(blob));
    let changed: Promise<unknown> | undefined;
    const fetch: typeof globalThis.fetch = async (url, init) => {
      const response = await gh.fetch(url, init);
      if (!changed && init?.method === "GET" && String(url).endsWith(`/git/blobs/${oid}`)) {
        changed = change();
        await changed;
      }
      return response;
    };
    vi.stubGlobal("fetch", fetch);
    const st = await s.sync();
    expect(changed).toBeDefined();
    await changed;
    return st;
  }

  function notes(v: WebVault) {
    return Object.fromEntries(v.list().filter((f) => f.kind === "file").map(({ path }) => [path, text(v, path)]));
  }

  async function converges(v: WebVault, expected: Record<string, string>, conflicts: string[]) {
    const reopened = await WebVault.open(v.name);
    const s = new GitHubSync(reopened);
    await s.load();
    expect(notes(reopened)).toEqual(expected);
    expect(s.status().conflicts).toEqual(conflicts);
    expect((await s.sync()).lastError).toBeNull();
    expect(gh.headTree()).toEqual(expected);
    gh.requests = [];
    expect(await s.sync()).toMatchObject({ lastError: null, lastPulled: 0, lastPushed: 0, conflicts });
    expect(gh.requests.filter((r) => !r.startsWith("GET "))).toEqual([]);
    expect(notes(reopened)).toEqual(expected);
  }

  it.each(["edit", "rename", "deletion"])("preserves both sides after a late %s", async (action) => {
    const { v, s } = await start();
    const st = await duringPull(s, () => {
      if (action === "rename") return v.rename("n.tmd", "m.tmd");
      if (action === "deletion") return v.delete("n.tmd");
      return v.writeNote("n.tmd", "local\n", v.oidOf("n.tmd"));
    });
    expect(st.lastError).toBeNull();
    expect(st.conflicts).toHaveLength(1);
    expect(st.conflicts[0]).toMatch(/^n \(conflict .* phone\)\.tmd$/);
    const expected: Record<string, string> = { [st.conflicts[0]]: "incoming\n" };
    if (action === "rename") expected["m.tmd"] = "base\n";
    else if (action === "edit") expected["n.tmd"] = "local\n";
    expect(notes(v)).toEqual(expected);
    await converges(v, expected, st.conflicts);
  });

  it.each(["this", "another"])("does not upload a draft replaced in %s tab during the merge", async (tab) => {
    const { v, s } = await start();
    const draft = await v.writeNote("n.tmd", "unsent\n", v.oidOf("n.tmd"));
    const editor = tab === "this" ? v : await WebVault.open(v.name);
    // The merge fetches the base before reading the local side.
    const st = await duringPull(s, () => editor.writeNote("n.tmd", "local\n", draft.hash), "base\n");
    expect(st.lastError).toBeNull();
    expect(st.conflicts).toHaveLength(1);
    expect(gh.blobs.has(draft.hash)).toBe(false);
    await converges(v, { "n.tmd": "local\n", [st.conflicts[0]]: "incoming\n" }, st.conflicts);
  });

  it.each(["replace", "delete"])("keeps discarded lines out of a clean merge when a late save wins (%s)", async (action) => {
    const base = "first\nmiddle\nlast\n";
    const incoming = "first\nmiddle\nremote\n";
    const latest = "replacement\nmiddle\nlast\n";
    await gh.commitFiles({ "n.tmd": base });
    const { v, s } = await device("phone");
    expect((await s.sync()).lastError).toBeNull();
    const draft = await v.writeNote("n.tmd", "discarded\nmiddle\nlast\n", v.oidOf("n.tmd"));
    await gh.commitFiles({ "n.tmd": incoming });
    const st = await duringPull(s, () => action === "delete" ? v.delete("n.tmd") : v.writeNote("n.tmd", latest, draft.hash), base);
    expect(st.lastError).toBeNull();
    expect(st.conflicts).toHaveLength(1);
    expect(text(v, st.conflicts[0])).toBe(incoming);
    const expected: Record<string, string> = { [st.conflicts[0]]: incoming };
    if (action === "replace") expected["n.tmd"] = latest;
    await converges(v, expected, st.conflicts);
    for (const bytes of gh.blobs.values()) expect(new TextDecoder().decode(bytes)).not.toContain("discarded");
  });

  it("does not duplicate an identical late edit", async () => {
    const { v, s } = await start();
    const st = await duringPull(s, () => v.writeNote("n.tmd", "incoming\n", v.oidOf("n.tmd")));
    expect(st.lastError).toBeNull();
    expect(st.conflicts).toEqual([]);
    await converges(v, { "n.tmd": "incoming\n" }, []);
  });

  it("keeps a folder moved in another tab out of the old location", async () => {
    const { v, s } = await start("Old/n.tmd");
    const other = await WebVault.open(v.name);
    const st = await duringPull(s, () => other.rename("Old", "New"));
    expect(st.lastError).toBeNull();
    expect(st.conflicts).toHaveLength(1);
    expect(st.conflicts[0]).not.toContain("/");
    expect((await WebVault.open(v.name)).has("Old")).toBe(false);
    await converges(v, { "New/n.tmd": "base\n", [st.conflicts[0]]: "incoming\n" }, st.conflicts);
  });

  it.each(["move", "delete", "move in another tab"])("does not recreate a folder for an incoming addition after a %s", async (action) => {
    await gh.commitFiles({ "Old/n.tmd": "base\n" });
    const { v, s } = await device("phone");
    expect((await s.sync()).lastError).toBeNull();
    const editor = action === "move in another tab" ? await WebVault.open(v.name) : v;
    const path = action === "delete" ? "Old/sub/new.tmd" : "Old/new.tmd";
    await gh.commitFiles({ [path]: "incoming\n" });
    const st = await duringPull(s, () => action === "delete" ? editor.delete("Old") : editor.rename("Old", "New"));
    expect(st.lastError).toBeNull();
    expect((await WebVault.open(v.name)).has("Old")).toBe(false);
    expect(st.conflicts).toHaveLength(1);
    expect(st.conflicts[0]).not.toContain("/");
    const expected: Record<string, string> = { [st.conflicts[0]]: "incoming\n" };
    if (action !== "delete") expected["New/n.tmd"] = "base\n";
    await converges(v, expected, st.conflicts);
  });

  it("allows a pull to replace the last file in a folder with a new subtree", async () => {
    await gh.commitFiles({ "Old/n.tmd": "base\n" });
    const { v, s } = await device("phone");
    expect((await s.sync()).lastError).toBeNull();
    await gh.commitFiles({ "Old/n.tmd": null, "Old/sub/new.tmd": "incoming\n" });
    expect(await s.sync()).toMatchObject({ lastError: null, conflicts: [] });
    await converges(v, { "Old/sub/new.tmd": "incoming\n" }, []);
  });

  it("keeps both edits when another tab takes the conflict name", async () => {
    const { v, s } = await start();
    const other = await WebVault.open(v.name);
    vi.spyOn(Date, "now").mockReturnValue(Date.UTC(2026, 9, 3, 15, 30));
    const taken = conflictName("n.tmd", "phone");
    const st = await duringPull(s, async () => {
      await other.writeNote("n.tmd", "local\n", other.oidOf("n.tmd"));
      await other.createNote(taken, "unrelated\n");
    });
    expect(st.lastError).toBeNull();
    expect(st.conflicts).toHaveLength(1);
    expect(st.conflicts[0]).not.toBe(taken);
    await converges(v, { "n.tmd": "local\n", [taken]: "unrelated\n", [st.conflicts[0]]: "incoming\n" }, st.conflicts);
  });

  it("keeps the old sync base if the conflict copy cannot be saved", async () => {
    const { v, s } = await start();
    const write = v.syncWrite.bind(v);
    const spy = vi.spyOn(v, "syncWrite").mockImplementation(async (path, ...args) =>
      path === "n.tmd" ? write(path, ...args) : "conflict",
    );
    const st = await duringPull(s, () => v.writeNote("n.tmd", "local\n", v.oidOf("n.tmd")));
    expect(st.lastError).toMatch(/conflict copy/);
    expect(gh.headTree()).toEqual({ "n.tmd": "incoming\n" });
    spy.mockRestore();
    const retry = await s.sync();
    expect(retry.lastError).toBeNull();
    expect(retry.conflicts).toHaveLength(1);
    await converges(v, { "n.tmd": "local\n", [retry.conflicts[0]]: "incoming\n" }, retry.conflicts);
  });

  it("does not apply a remote deletion over a late local edit", async () => {
    const { v, s } = await start();
    await gh.commitFiles({ "n.tmd": null });
    const remove = v.syncDelete.bind(v);
    const spy = vi.spyOn(v, "syncDelete").mockImplementationOnce(async (path, oid) => {
      await v.writeNote(path, "local\n", oid);
      return remove(path, oid);
    });
    expect(await s.sync()).toMatchObject({ lastError: null, conflicts: [] });
    expect(spy).toHaveBeenCalledOnce();
    await converges(v, { "n.tmd": "local\n" }, []);
  });
});

describe("sync helpers", () => {
  it("reads GitHub addresses", () => {
    expect(parseRepoUrl("https://github.com/me/notes")).toEqual({ owner: "me", repo: "notes" });
    expect(parseRepoUrl("https://github.com/me/notes.git")).toEqual({ owner: "me", repo: "notes" });
    expect(parseRepoUrl("https://github.com/me/notes/tree/main")).toEqual({ owner: "me", repo: "notes" });
    expect(parseRepoUrl("me/notes")).toEqual({ owner: "me", repo: "notes" });
    expect(() => parseRepoUrl("https://gitlab.com/me/notes")).toThrow(/GitHub/);
  });

  it("merges text as the desktop app does", () => {
    expect(mergeText("a\nb\n", "a\nB\n", "a\nb\n")).toBe("a\nB\n");
    expect(mergeText("a\nb\nc\n", "A\nb\nc\n", "a\nb\nC\n")).toBe("A\nb\nC\n");
    expect(mergeText("a\n", "x\n", "y\n")).toBeNull();
    expect(mergeText("a\n", "x\n", "x\n")).toBe("x\n");
  });

  it("names conflict copies as the desktop app does", () => {
    const at = Date.UTC(2026, 9, 3, 15, 30);
    expect(conflictName("a/n.tmd", "phone", at)).toBe("a/n (conflict 2026-10-03 1530 phone).tmd");
    expect(conflictName("Makefile", "phone", at)).toBe("Makefile (conflict 2026-10-03 1530 phone)");
    expect(conflictName("n.md", "Sam's Pixel? [old]", at)).toBe("n (conflict 2026-10-03 1530 Sam's Pixel- -old-).md");
  });
});
