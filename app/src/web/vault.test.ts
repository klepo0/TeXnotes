// Two tabs (two vaults) on the same notebook in the browser's storage.

import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { putNotebook } from "./idb";
import { WebVault } from "./vault";

let n = 0;
async function twoTabs() {
  const nb = `tabs-${++n}`;
  await putNotebook({ name: nb, created: 0 });
  const one = await WebVault.open(nb);
  await one.createNote("n.tmd", "A\n");
  const two = await WebVault.open(nb);
  return { one, two };
}

const code = (p: Promise<unknown>) => p.then(() => "ok", (e: { kind?: string }) => e.kind);

describe("the web notebook in two tabs", () => {
  // Without the tabs telling each other about saves: what is stored must be enough.
  beforeEach(() => vi.stubGlobal("BroadcastChannel", undefined));
  afterEach(() => vi.unstubAllGlobals());

  it("never saves over another tab's save", async () => {
    const { one, two } = await twoTabs();
    const a = two.readNote("n.tmd").hash;
    await one.writeNote("n.tmd", "B\n", one.readNote("n.tmd").hash);
    expect(await code(two.writeNote("n.tmd", "C\n", a))).toBe("conflict");
    // The stale tab now has what is stored, so a save from there goes over B.
    expect(two.readNote("n.tmd").content).toBe("B\n");
    const reopened = await WebVault.open(one.name);
    expect(reopened.readNote("n.tmd").content).toBe("B\n");
    await two.writeNote("n.tmd", "C\n", two.readNote("n.tmd").hash);
    expect((await WebVault.open(one.name)).readNote("n.tmd").content).toBe("C\n");
  });

  it("lets only one of two saves from the same version through, even when both start at once", async () => {
    const { one } = await twoTabs();
    const a = one.readNote("n.tmd").hash;
    const r = await Promise.all([code(one.writeNote("n.tmd", "B\n", a)), code(one.writeNote("n.tmd", "C\n", a))]);
    expect(r.sort()).toEqual(["conflict", "ok"]);
  });

  it("sync writes and deletes check what is stored too", async () => {
    const { one, two } = await twoTabs();
    const a = two.readNote("n.tmd").hash;
    await one.writeNote("n.tmd", "B\n", one.readNote("n.tmd").hash);
    expect(await two.syncWrite("n.tmd", new TextEncoder().encode("from GitHub\n"), a)).toBe("conflict");
    expect(await two.syncDelete("n.tmd", a)).toBe(false);
    expect((await WebVault.open(one.name)).readNote("n.tmd").content).toBe("B\n");
  });

  it("does not create a note over one another tab just created", async () => {
    const { one, two } = await twoTabs();
    await one.createNote("new.tmd", "from tab one\n");
    expect(await code(two.createNote("new.tmd", "from tab two\n"))).toBe("alreadyExists");
    expect((await WebVault.open(one.name)).readNote("new.tmd").content).toBe("from tab one\n");
  });

  it("does not move or delete a note another tab changed since", async () => {
    const { one, two } = await twoTabs();
    await one.writeNote("n.tmd", "B\n", one.readNote("n.tmd").hash);
    // two still has A; delete would put A in the trash and drop B, rename would move A.
    await expect(two.rename("n.tmd", "m.tmd")).rejects.toMatchObject({ kind: "conflict" });
    expect((await WebVault.open(one.name)).readNote("n.tmd").content).toBe("B\n");
    const three = await WebVault.open(one.name);
    await one.writeNote("n.tmd", "C\n", one.readNote("n.tmd").hash);
    await expect(three.delete("n.tmd")).rejects.toMatchObject({ kind: "conflict" });
    expect((await WebVault.open(one.name)).readNote("n.tmd").content).toBe("C\n");
    // Once up to date, both go through.
    await three.rename("n.tmd", "m.tmd");
    expect((await WebVault.open(one.name)).has("m.tmd")).toBe(true);
  });
});

describe("folders in two tabs", () => {
  beforeEach(() => vi.stubGlobal("BroadcastChannel", undefined));
  afterEach(() => vi.unstubAllGlobals());

  it("does not turn another tab's file into a folder", async () => {
    const { one, two } = await twoTabs();
    await one.createFile("D", new Uint8Array([1, 2, 3]));
    expect(await code(two.createNote("D/note.tmd", "x\n"))).not.toBe("ok");
    const now = await WebVault.open(one.name);
    expect(now.kindOf("D")).toBe("file");
    expect([...now.readBytes("D")]).toEqual([1, 2, 3]);
    expect(now.has("D/note.tmd")).toBe(false);
  });

  it("does not write into a folder another tab deleted", async () => {
    const { one } = await twoTabs();
    await one.createFolder("F");
    const two = await WebVault.open(one.name);
    await one.delete("F");
    expect(await code(two.createNote("F/note.tmd", "x\n"))).not.toBe("ok");
    expect((await WebVault.open(one.name)).has("F/note.tmd")).toBe(false);
  });
});

describe("tabs telling each other", () => {
  it("brings another tab's save into this tab", async () => {
    const { one, two } = await twoTabs();
    const seen: string[] = [];
    two.onChange = (c) => seen.push(...c.map((x) => x.type));
    await one.writeNote("n.tmd", "B\n", one.readNote("n.tmd").hash);
    await vi.waitFor(() => expect(two.readNote("n.tmd").content).toBe("B\n"));
    expect(seen).toEqual(["modified"]);
    expect(two.search("B", 5).map((r) => r.path)).toEqual(["n.tmd"]);
    one.close();
    two.close();
  });
});
