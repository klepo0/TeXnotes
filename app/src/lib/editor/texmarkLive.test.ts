import { describe, expect, it } from "vitest";
import { EditorState } from "@codemirror/state";
import { EditorView, type DecorationSet } from "@codemirror/view";
import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import { ensureSyntaxTree } from "@codemirror/language";
import { texmarkLive, texmarkSyntax } from "./texmarkLive";

function decorations(doc: string, cursor?: number) {
  let state = EditorState.create({
    doc,
    extensions: [markdown({ base: markdownLanguage, extensions: [texmarkSyntax] }), texmarkLive(() => "a.tmd")],
  });
  ensureSyntaxTree(state, state.doc.length, 5000);
  // Typing moves the cursor and rebuilds the decorations with the full tree.
  state = state.update({ selection: { anchor: cursor ?? 0 } }).state;
  const out: { from: number; to: number; text: string; widget: string | null; cls: string | null }[] = [];
  for (const d of state.facet(EditorView.decorations)) {
    if (typeof d === "function") continue;
    (d as DecorationSet).between(0, state.doc.length, (from, to, deco) => {
      const w = deco.spec.widget as { constructor: { name: string }; text?: string; tex?: string } | undefined;
      out.push({ from, to, text: w?.text ?? w?.tex ?? "", widget: w ? w.constructor.name : null, cls: deco.spec.class ?? null });
    });
  }
  return out;
}

describe("Live Preview for TeXmark", () => {
  it("draws inline maths and leaves $5 alone", () => {
    const d = decorations("Let $a_1$ and \\(b\\) cost $5 and $6.\n");
    const maths = d.filter((x) => x.widget === "InlineMathWidget").map((x) => x.text);
    expect(maths).toEqual(["a_1", "b"]);
  });

  it("draws display maths as one block with its number", () => {
    const d = decorations("intro\n\n$$\nx = y\n$$ {#eq:x}\n\nSee @eq:x.\n");
    const block = d.find((x) => x.widget === "BlockMathWidget");
    expect(block?.text).toBe("\nx = y\n\\tag{1}");
    expect(d.find((x) => x.widget === "TextWidget" && x.text === "Equation (1)")).toBeTruthy();
  });

  it("shows the theorem heading in place of the fence, and the source on the cursor's line only when focused", () => {
    const doc = "# A\n\n::: theorem [Main] {#thm:m}\nText.\n:::\n";
    const d = decorations(doc);
    expect(d.find((x) => x.widget === "TextWidget" && x.text === "Theorem 1.1 (Main).")).toBeTruthy();
    expect(d.filter((x) => x.cls?.includes("cm-tmd-thm-line")).length).toBe(3);
    expect(d.find((x) => x.widget === "TextWidget" && x.text === "1 ")).toBeTruthy();
  });

  it("keeps maths in raw LaTeX environments as source", () => {
    const d = decorations("\\begin{tikzpicture}\n\\node {$t$};\n\\end{tikzpicture}\n");
    expect(d.filter((x) => x.widget === "InlineMathWidget")).toEqual([]);
  });
});
