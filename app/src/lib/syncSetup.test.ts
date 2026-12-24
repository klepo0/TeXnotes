// Sync setup from Settings: the details go to the backend, which asks the
// repository before it sets anything up; a failure goes back to the form, and
// a setup given up while connecting leaves nothing behind.
//
// Run: cd app && npx vitest run src/lib/syncSetup.test.ts

import { describe, it, expect, vi, beforeEach } from "vitest";

const calls: string[] = [];
let fail: string | null = null;
let release: (() => void) | null = null;

vi.mock("./backend", () => ({
  backend: {
    syncSetup: async (a: { url: string; branch: string; github?: boolean }) => {
      calls.push(`setup ${a.url} ${a.branch || "(default)"}${a.github ? " github" : ""}`);
      await new Promise<void>((r) => (release = r));
      if (fail) throw fail;
      return { root: "", configured: true, state: "idle", repo: a.url, branch: a.branch || "main", conflicts: [], skipped: [] };
    },
    syncCancel: async () => {
      calls.push("cancel");
    },
  },
}));

import { app } from "./app.svelte";

const ARGS = { url: "https://github.com/me/notes", token: "github_pat_x", branch: "", device: "phone" };
const tick = () => new Promise((r) => setTimeout(r, 0));

beforeEach(() => {
  calls.length = 0;
  fail = null;
  app.syncSetup = null;
});

describe("sync setup with a Git repository", () => {
  it("connects and clears the form state", async () => {
    const run = app.setupSync(ARGS);
    await tick();
    expect(app.syncSetup).toMatchObject({ busy: true, url: ARGS.url, device: "phone" });
    release!();
    await run;
    expect(calls).toEqual(["setup https://github.com/me/notes (default)"]);
    expect(app.syncSetup).toBeNull();
  });

  it("shows why it failed and keeps what was typed", async () => {
    fail = "the repository refused the access token";
    const run = app.setupSync({ ...ARGS, branch: "notes" });
    await tick();
    release!();
    await run;
    expect(app.syncSetup).toMatchObject({ busy: false, error: "the repository refused the access token", url: ARGS.url, branch: "notes" });
  });

  it("ignores the answer of a setup that was cancelled", async () => {
    const run = app.setupSync(ARGS);
    await tick();
    app.cancelSyncSetup();
    release!();
    await run;
    expect(calls).toEqual(["setup https://github.com/me/notes (default)", "cancel"]);
    expect(app.syncSetup).toBeNull();
  });

  it("hands a GitHub sign-in on", async () => {
    const run = app.setupSync({ url: "https://github.com/me/notes", token: "", branch: "", device: "phone", github: true });
    await tick();
    release!();
    await run;
    expect(calls).toEqual(["setup https://github.com/me/notes (default) github"]);
  });
});
