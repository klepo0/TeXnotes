import "fake-indexeddb/auto";
import { describe, expect, it } from "vitest";
import { parseNote } from "./parse";
import { search } from "./search";
import { prepareDoc } from "./search";
import { putNotebook } from "./idb";
import { WebVault } from "./vault";

const targets = (src: string, tmd = true) => parseNote(src, tmd).links.map((l) => `${l.embed ? "!" : ""}${l.kind === "wiki" ? "w" : "m"}:${l.target}`);

describe("web note parsing (as cairn-core's parse.rs)", () => {
  it("finds wikilinks and Markdown links, not inside code, maths or comments", () => {
    const src = [
      "See [[Groups]], [[Rings#Ideals|ideals]] and ![[fig.png]].",
      "A [Markdown link](Fields.tmd) and [external](https://example.com).",
      "[![badge](img/b.png)](Notes/Badge.md)",
      "`[[not a link]]` and $[[x]]$ and \\([[y]]\\)",
      "```",
      "[[in code]]",
      "```",
      "% [[in a comment]]",
      "50% of [[Kept]]",
      "\\[[escaped]]",
      "\\begin{align}",
      "[[in maths]]",
      "\\end{align}",
    ].join("\n");
    expect(targets(src)).toEqual(["w:Groups", "w:Rings", "!w:fig.png", "m:Fields.tmd", "m:Notes/Badge.md", "!m:img/b.png", "w:Kept"]);
    // In a .md note, % is text.
    expect(targets("% [[seen]]", false)).toEqual(["w:seen"]);
  });

  it("reads tags, aliases and headings", () => {
    const src = ["---", "tags: [algebra, Topology]", "aliases: Group theory, groups", "---", "# Groups and `rings`", "Text #todo and #2024 and #maths/linear.", "", "Second **heading**", "------", "`#notatag`"].join("\n");
    const p = parseNote(src, true);
    expect(p.tags).toEqual(["algebra", "topology", "todo", "maths/linear"]);
    expect(p.aliases).toEqual(["Group theory", "groups"]);
    expect(p.headings).toEqual([
      { level: 1, text: "Groups and rings", line: 4 },
      { level: 2, text: "Second heading", line: 7 },
    ]);
  });

  it("does not take a thematic break or a list for a setext heading", () => {
    expect(parseNote("- item\n---\n", true).headings).toEqual([]);
    expect(parseNote("\n---\n", true).headings).toEqual([]);
  });
});

describe("web search", () => {
  const docs = [
    prepareDoc("Groups.tmd", "Groups", "A group is a set with an operation.\n#algebra", ["algebra"]),
    prepareDoc("Rings.tmd", "Rings", "A ring has two operations; every ring is a group under addition.", []),
    prepareDoc("Other/Notes.tmd", "Notes", "Nothing here.", []),
  ];
  it("ranks the file name first and matches word starts", () => {
    expect(search(docs, "group", 10).map((h) => h.path)).toEqual(["Groups.tmd", "Rings.tmd"]);
    expect(search(docs, "oper", 10).map((h) => h.path).sort()).toEqual(["Groups.tmd", "Rings.tmd"]);
    expect(search(docs, "roup", 10)).toEqual([]);
  });
  it("filters by tag and path, and finds phrases", () => {
    expect(search(docs, "tag:algebra", 10).map((h) => h.path)).toEqual(["Groups.tmd"]);
    expect(search(docs, "path:other", 10).map((h) => h.path)).toEqual(["Other/Notes.tmd"]);
    expect(search(docs, '"two operations"', 10).map((h) => h.path)).toEqual(["Rings.tmd"]);
    const hit = search(docs, "addition", 10)[0];
    expect(hit.snippets[0].segments.filter((s) => s.hit).map((s) => s.text)).toEqual(["addition"]);
  });
});

describe("web notebook", () => {
  it("creates, renames and deletes notes and keeps links resolved", async () => {
    await putNotebook({ name: "t", created: 0 });
    const v = await WebVault.open("t");
    const seen: string[] = [];
    v.onChange = (c) => seen.push(...c.map((x) => x.type));
    await v.createNote("A/Note.tmd", "Links to [[Other]].");
    await v.createNote("Other.tmd", "# Other");
    expect(v.list().map((e) => e.path)).toEqual(["A", "A/Note.tmd", "Other.tmd"]);
    expect(v.backlinks("Other.tmd").map((b) => b.source)).toEqual(["A/Note.tmd"]);
    await expect(v.createNote("other.tmd", "")).rejects.toMatchObject({ kind: "alreadyExists" });
    await expect(v.writeNote("Other.tmd", "x", "0".repeat(40))).rejects.toMatchObject({ kind: "conflict" });
    await v.rename("A", "B");
    expect(v.list().map((e) => e.path)).toEqual(["B", "B/Note.tmd", "Other.tmd"]);
    await v.delete("B");
    expect(v.list().map((e) => e.path)).toEqual(["Other.tmd"]);
    expect(seen).toEqual(["created", "created", "created", "renamed", "deleted"]);
    // Kept on reload, the trash hidden.
    const again = await WebVault.open("t");
    expect(again.list().map((e) => e.path)).toEqual(["Other.tmd"]);
    expect(again.files().some((f) => f.path.startsWith(".trash/") && f.path.endsWith("B/Note.tmd"))).toBe(true);
  });
});
