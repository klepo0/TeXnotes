// Note paths and note creation for core plugins (app/src/lib/corePlugins/files.ts).
//
// Run: cd app && npx vitest run src/lib/corePlugins/files.test.ts

import { describe, expect, it, vi } from "vitest";
import { cleanFolder, createOrOpen, noteOption, notePath, notePathProblem, notesIn, templateNote } from "./files";
import type { CoreHost } from "./core";

describe("template options", () => {
  it("find a template from before TeXmark when written without an extension", () => {
    const files = ["Templates/Day.md", "Templates/Week.tmd"];
    expect(templateNote("Templates/Day", files)).toBe("Templates/Day.md");
    expect(templateNote("Templates/Week", files)).toBe("Templates/Week.tmd");
    expect(templateNote("Templates/Day.tmd", files)).toBe("Templates/Day.tmd");
    expect(templateNote("Templates/None", files)).toBe("Templates/None.tmd");
    expect(templateNote("", files)).toBe("");
  });
});

describe("paths", () => {
  it("cleans a folder option", () => {
    expect(cleanFolder("")).toBe("");
    expect(cleanFolder(" /Journal/ ")).toBe("Journal");
    expect(cleanFolder("Work//Daily\\Notes/")).toBe("Work/Daily/Notes");
    // NFD typed on a Mac becomes NFC, as vault paths are.
    expect(cleanFolder("Café")).toBe("Café");
  });

  it("puts a note name in a folder, with .tmd", () => {
    expect(notePath("", "2026-10-05")).toBe("2026-10-05.tmd");
    expect(notePath("/Journal/", "2026/10/2026-10-05")).toBe("Journal/2026/10/2026-10-05.tmd");
    expect(notePath("Journal", "Notes.tmd")).toBe("Journal/Notes.tmd");
  });

  it("reads a note option with or without .tmd", () => {
    expect(noteOption("")).toBe("");
    expect(noteOption(" Templates/Daily ")).toBe("Templates/Daily.tmd");
    expect(noteOption("Templates/Daily.tmd")).toBe("Templates/Daily.tmd");
    expect(noteOption("Templates/Daily.markdown")).toBe("Templates/Daily.markdown");
  });

  it("lists the notes in a folder and its subfolders", () => {
    const files = ["A.tmd", "T/b.tmd", "T/a.tmd", "T/x/c.tmd", "T/pic.png", "T/.hidden.tmd", "TT/d.tmd"];
    expect(notesIn("T", files)).toEqual(["T/a.tmd", "T/b.tmd", "T/x/c.tmd"]);
    expect(notesIn("", files)).toEqual(["A.tmd", "T/a.tmd", "T/b.tmd", "T/x/c.tmd", "TT/d.tmd"]);
  });
});

describe("notePathProblem", () => {
  it("accepts names the core accepts, in any script", () => {
    for (const p of ["2026-10-05.tmd", "Journal/2026/10/05.tmd", "Monday, October 5th 2026.tmd", "日記 2026年10月5日.tmd", "Ημερολόγιο.tmd", "📓 notes.tmd", "a.b.tmd"]) {
      expect(notePathProblem(p), p).toBeNull();
    }
  });

  it("says why the core would refuse a name", () => {
    expect(notePathProblem("14:30.tmd")).toBe('"14:30.tmd" contains :, which names cannot contain.');
    for (const c of ["\\", "*", "?", '"', "<", ">", "|", "[", "]", "#", "^"]) expect(notePathProblem(`a${c}b.tmd`), c).toMatch(/which names cannot contain/);
    expect(notePathProblem(".hidden.tmd")).toBe('".hidden.tmd" starts with a dot, which would hide it.');
    expect(notePathProblem("Journal/.x/a.tmd")).toBe('".x" starts with a dot, which would hide it.');
    expect(notePathProblem("a//b.tmd")).toBe("A folder name in it is empty.");
    expect(notePathProblem(" a.tmd")).toBe('" a.tmd" starts or ends with a space.');
    expect(notePathProblem("Journal /a.tmd")).toBe('"Journal " starts or ends with a space.');
    expect(notePathProblem("dots./a.tmd")).toBe('"dots." ends with a dot.');
    expect(notePathProblem("a\tb.tmd")).toBe('"a\tb.tmd" contains a control character.');
    expect(notePathProblem("con.tmd")).toBe('"con.tmd" is a name Windows keeps for a device.');
    for (const p of ["NUL.tmd", "Journal/com1.tmd", "lpt9.tmd", "com².tmd", "aux .tar.tmd"]) expect(notePathProblem(p), p).toMatch(/Windows keeps for a device/);
    // Only the note's own name, and only spaces before the dot, as in the core.
    for (const p of ["console.tmd", "com10.tmd", "lpt.tmd", "nul-notes.tmd", "a nul.tmd", "Aux/2026-10-06.tmd", "con\u3000.tmd", "con\ufeff.tmd"]) expect(notePathProblem(p), p).toBeNull();
  });

  it("refuses a name longer than 255 bytes", () => {
    expect(notePathProblem(`${"a".repeat(251)}.tmd`)).toBeNull();
    expect(notePathProblem(`${"a".repeat(252)}.tmd`)).toMatch(/is too long for a file name/);
    // Two bytes each in UTF-8.
    expect(notePathProblem(`${"é".repeat(125)}.tmd`)).toBeNull();
    expect(notePathProblem(`${"é".repeat(126)}.tmd`)).toMatch(/is too long/);
  });
});

describe("createOrOpen", () => {
  function host(createNote: CoreHost["createNote"]) {
    const opened: [string, boolean | undefined][] = [];
    const toasts: string[] = [];
    const h = {
      createNote: vi.fn(createNote),
      openNote: async (p: string, newTab?: boolean) => void opened.push([p, newTab]),
      toast: (m: string) => void toasts.push(m),
    } as unknown as CoreHost;
    return { h, opened, toasts };
  }

  it("creates the note and opens it", async () => {
    const { h, opened, toasts } = host(async () => {});
    await createOrOpen(h, "2026-10-05.tmd", "text", true);
    expect(h.createNote).toHaveBeenCalledWith("2026-10-05.tmd", "text");
    expect(opened).toEqual([["2026-10-05.tmd", true]]);
    expect(toasts).toEqual([]);
  });

  it("opens the note that is already there instead of writing over it", async () => {
    const { h, opened, toasts } = host(async (p) => {
      throw { kind: "alreadyExists", detail: p };
    });
    await createOrOpen(h, "2026-10-05.tmd", "text");
    expect(opened).toEqual([["2026-10-05.tmd", false]]);
    expect(toasts).toEqual([]);
  });

  it("opens a note whose name differs only in case", async () => {
    const { h, opened } = host(async () => {
      throw { kind: "alreadyExists", detail: "Journal/2026-10-05.MD" };
    });
    await createOrOpen(h, "Journal/2026-10-05.tmd", "");
    expect(opened).toEqual([["Journal/2026-10-05.MD", false]]);
  });

  it("says so, and opens nothing, when a folder is in the way or the write fails", async () => {
    const folder = host(async () => {
      throw { kind: "alreadyExists", detail: "journal" };
    });
    await createOrOpen(folder.h, "Journal/2026-10-05.tmd", "");
    expect(folder.opened).toEqual([]);
    expect(folder.toasts).toEqual(['Could not create Journal/2026-10-05.tmd: Something named "journal" already exists.']);

    const io = host(async () => {
      throw { kind: "io", detail: "No space left on device" };
    });
    await createOrOpen(io.h, "a.tmd", "");
    expect(io.opened).toEqual([]);
    expect(io.toasts).toEqual(["Could not create a.tmd: No space left on device"]);
  });
});
