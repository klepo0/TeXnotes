// Installing and removing plugin files from Settings > Plugins (plugins.ts install/remove).
import { describe, it, expect, vi, beforeEach } from "vitest";

const config = new Map<string, string>();
const approvals = new Map<string, unknown>();

vi.mock("./backend", () => ({
  backend: {
    listConfig: async (dir: string) => [...config.keys()].filter((k) => k.startsWith(dir + "/")).map((k) => k.slice(dir.length + 1)),
    readConfig: async (name: string) => config.get(name) ?? null,
    writeConfig: async (name: string, content: string) => void config.set(name, content),
    trashConfig: async (name: string) => config.delete(name),
    pluginApprovals: async () => Object.fromEntries(approvals),
    setPluginApproval: async (file: string, a: unknown) => void (a ? approvals.set(file, a) : approvals.delete(file)),
  },
}));

import { PluginHost, pluginFileName } from "./plugins";

const host = () =>
  new PluginHost({ notePaths: () => [], activePath: () => null, getSelection: () => null, replaceSelection: () => false, toast: () => {} });

beforeEach(() => {
  config.clear();
  approvals.clear();
});

describe("pluginFileName", () => {
  it("keeps a plain name and cleans the rest", () => {
    expect(pluginFileName("texglass-texnotes-plugin.js")).toBe("texglass-texnotes-plugin.js");
    expect(pluginFileName("My Plugin (1).JS")).toBe("My-Plugin-1.js");
    expect(pluginFileName("C:\\Downloads\\a.js")).toBe("a.js");
    expect(pluginFileName("../../settings.json")).toBe("settings.json.js");
    expect(pluginFileName(".hidden.js")).toBe("hidden.js");
    expect(pluginFileName("....js")).toBe("");
  });
});

describe("install and remove", () => {
  it("installs a picked file off, lists it, and removes it with its approval", async () => {
    const h = host();
    await h.install("tex.js", "// @name Tex\n// @version 3\n");
    expect(config.get("plugins/tex.js")).toBe("// @name Tex\n// @version 3\n");
    const [p] = await h.available();
    expect(p).toMatchObject({ file: "tex.js", name: "Tex", version: "3", approved: false });
    await h.approve(p);
    expect((await h.available())[0].approved).toBe(true);
    await h.remove("tex.js");
    expect(config.has("plugins/tex.js")).toBe(false);
    expect(approvals.has("tex.js")).toBe(false);
  });

  it("a replaced file needs turning on again", async () => {
    const h = host();
    await h.install("tex.js", "// @name Tex\n");
    await h.approve((await h.available())[0]);
    await h.install("tex.js", "// @name Tex\n// changed\n");
    expect((await h.available())[0].approved).toBe(false);
  });

  it("refuses names that are not plugin file names", async () => {
    const h = host();
    await expect(h.install("../settings.json", "x")).rejects.toThrow(/not a plugin file name/);
    await expect(h.remove("../settings.json")).rejects.toThrow(/not a plugin file/);
    config.set("settings.json", "{}");
    config.set("plugins/sub/x.js", "x");
    await expect(h.remove("../settings.json")).rejects.toThrow(/not a plugin file/);
    await expect(h.remove("sub/x.js")).rejects.toThrow(/not a plugin file/);
    expect(config.has("settings.json") && config.has("plugins/sub/x.js")).toBe(true);
  });

  it("removes a plugin put in the folder by hand under any name Settings lists", async () => {
    const h = host();
    config.set("plugins/My Plugin.js", "// @name Mine\n");
    config.set("plugins/日本語.js", "// @name Nihongo\n");
    await h.remove("My Plugin.js");
    await h.remove("日本語.js");
    expect(config.size).toBe(0);
  });
});
