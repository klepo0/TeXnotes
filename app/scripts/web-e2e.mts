// End-to-end check of the web version on an iPhone-sized screen:
//   npx vite build --mode web && node --experimental-strip-types scripts/web-e2e.mts [screenshot-dir]
// Serves dist-web/, answers api.github.com with the in-memory GitHub of
// src/web/fakeGithub.ts, and walks through: create a notebook, connect
// sync with a token, get the desktop's notes, edit one, sync it back.

import { spawn } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";
import { createRequire } from "node:module";
import { FakeGitHub } from "../src/web/fakeGithub.ts";

// Playwright as installed (not a dependency of the app).
const { chromium, devices } = createRequire(import.meta.url)("playwright");
const shots = process.argv[2] ?? null;
const port = 4179;
const server = spawn("npx", ["vite", "preview", "--mode", "web", "--outDir", "dist-web", "--port", String(port), "--strictPort"], { stdio: "ignore", detached: true });
const fail = (msg: string) => {
  console.error("FAIL:", msg);
  process.exitCode = 1;
};

try {
  for (let i = 0; i < 50; i++) {
    try {
      if ((await fetch(`http://localhost:${port}/`)).ok) break;
    } catch {}
    await sleep(200);
  }
  const gh = new FakeGitHub();
  await gh.commitFiles({
    "Algebra/Groups.tmd": "# Groups\n\n::: theorem [Lagrange]\nIf $H \\le G$ then $|H|$ divides $|G|$.\n:::\n\nSee [[Rings]].\n",
    "Algebra/Rings.tmd": "# Rings\n\n$$\n(a+b)^2 = a^2 + 2ab + b^2\n$$\n",
  });

  const browser = await chromium.launch();
  const context = await browser.newContext({ ...devices["iPhone 14"] });
  await context.route("https://api.github.com/**", async (route) => {
    const req = route.request();
    const res = await gh.fetch(req.url(), { method: req.method(), body: req.postData() ?? undefined });
    await route.fulfill({ status: res.status, contentType: "application/json", headers: { "access-control-allow-origin": "*" }, body: await res.text() });
  });
  const page = await context.newPage();
  page.on("pageerror", (e) => fail(`page error: ${e.message}`));
  // The file drawer: opened if it is not open already.
  const files = async () => {
    const b = page.getByTestId("mobile-files");
    if ((await b.getAttribute("aria-expanded")) !== "true") await b.click();
  };
  const shot = async (name: string) => {
    if (shots) await page.screenshot({ path: `${shots}/${name}.png` });
  };

  await page.goto(`http://localhost:${port}/`);
  await page.getByTestId("create-on-device").waitFor();
  await shot("1-welcome");
  await page.getByTestId("create-on-device").click();
  await page.getByTestId("dialog-input").fill("Notes");
  await page.getByTestId("dialog-ok").click();

  // Settings > Sync, with a token.
  await files();
  await page.getByTestId("open-settings").click();
  await page.getByTestId("settings").getByRole("button", { name: "Sync", exact: true }).click();
  await page.getByTestId("sync-url").fill("https://github.com/me/notes");
  await page.getByTestId("sync-token").fill("github_pat_test");
  await shot("2-sync-setup");
  await page.getByTestId("sync-connect").click();
  await page.getByTestId("sync-state").filter({ hasText: "idle" }).waitFor({ timeout: 15000 });
  await shot("3-synced");
  await page.keyboard.press("Escape");

  // The desktop's notes are here, with maths drawn.
  await files();
  const tree = page.getByTestId("file-tree");
  await tree.getByText("Algebra", { exact: true }).click();
  await tree.getByText("Groups", { exact: true }).click();
  await page.locator(".katex").first().waitFor({ timeout: 10000 });
  await shot("4-note");

  // Edit on the phone; Sync now sends it.
  await page.getByTestId("editor").locator(".cm-content").click();
  await page.keyboard.press("Control+End");
  await page.keyboard.type("\nEdited on the iPhone with $e^{i\\pi} = -1$.\n");
  await sleep(1500);
  await shot("5-edited");
  await files();
  await page.getByTestId("open-settings").click();
  await page.getByTestId("settings").getByRole("button", { name: "Sync", exact: true }).click();
  await page.getByTestId("sync-now").click();
  await sleep(500);
  await page.getByTestId("sync-state").filter({ hasText: "idle" }).waitFor({ timeout: 15000 });
  const remote = gh.headTree()["Algebra/Groups.tmd"] ?? "";
  if (!remote.includes("Edited on the iPhone")) fail(`the edit did not reach GitHub: ${JSON.stringify(remote)}`);
  else console.log("ok: edit reached GitHub");

  // Offline: the app opens again without the network, notes kept. (Playwright's
  // routing keeps service workers from answering, so it is turned off first.)
  await page.reload();
  await page.waitForTimeout(1500);
  await context.unrouteAll();
  page.on("requestfailed", (r) => console.log("offline request failed:", r.url(), r.failure()?.errorText));
  await context.setOffline(true);
  await page.reload();
  await page.getByText("Edited on the iPhone").waitFor({ timeout: 10000 }).catch(() => fail("did not open offline"));
  await shot("6-offline");
  console.log(process.exitCode ? "FAILED" : "ok: web version works end to end");
  await browser.close();
} finally {
  // npx runs vite as its own child: stop the whole group, or vite keeps running (and this script with it).
  try {
    process.kill(-server.pid!, "SIGTERM");
  } catch {
    server.kill();
  }
}
