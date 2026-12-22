// TeXmark in Live Preview: maths drawn with KaTeX on every line without the
// cursor, theorem fences shown as their headings ("Theorem 1.2 (Title)."),
// and @refs shown as what they point to. As elsewhere in Live Preview, the
// file's text is never changed, and the line with the cursor shows the source.

import { type EditorState, type Extension, type Range, StateEffect, StateField, type Text } from "@codemirror/state";
import { Decoration, type DecorationSet, EditorView, WidgetType } from "@codemirror/view";
import { syntaxTree } from "@codemirror/language";
import type { MarkdownConfig } from "@lezer/markdown";
import { tags } from "@lezer/highlight";
import { texmarkLayout, type TexmarkLayout } from "../markdown";
import { refText, renderTex } from "../texmark/render";

// ---------- syntax: maths as its own node, so Markdown marks inside it stay text ----------

const MATH_ENVS = /^\\begin\{(equation|align|gather|multline|flalign|alignat|eqnarray|displaymath|math)\*?\}/;

/** Index after the closing `$` of inline maths opened at `start`, or -1 (TeXmark's rule). */
function closeDollar(text: string, start: number): number {
  const next = text[start + 1];
  if (!next || next === "$" || /\s/.test(next)) return -1;
  for (let i = start + 1; i < text.length; i++) {
    const c = text[i];
    if (c === "\\") {
      i++;
      continue;
    }
    if (c === "\n" && text[i + 1] === "\n") return -1;
    if (c === "$" && !/\s/.test(text[i - 1]) && !/\d/.test(text[i + 1] ?? "")) return i + 1;
  }
  return -1;
}

/**
 * Lezer Markdown extension: `InlineMath` for `$...$` and `\(...\)`,
 * `BlockMath` for `$$...$$`, `\[...\]` and display environments, each with
 * `MathMark` children for the delimiters.
 */
export const texmarkSyntax: MarkdownConfig = {
  defineNodes: [
    { name: "InlineMath", style: tags.special(tags.string) },
    { name: "BlockMath", block: true, style: tags.special(tags.string) },
    { name: "MathMark", style: tags.processingInstruction },
  ],
  parseInline: [
    {
      name: "InlineMath",
      before: "Escape",
      parse(cx, next, pos) {
        const rel = pos - cx.offset;
        if (next === 36 /* $ */) {
          if (cx.char(pos + 1) === 36) return -1;
          const end = closeDollar(cx.text, rel);
          if (end < 0) return -1;
          return cx.addElement(
            cx.elt("InlineMath", pos, cx.offset + end, [cx.elt("MathMark", pos, pos + 1), cx.elt("MathMark", cx.offset + end - 1, cx.offset + end)]),
          );
        }
        if (next === 92 /* \ */ && cx.char(pos + 1) === 40 /* ( */) {
          const close = cx.text.indexOf("\\)", rel + 2);
          if (close < 0) return -1;
          const end = cx.offset + close + 2;
          return cx.addElement(cx.elt("InlineMath", pos, end, [cx.elt("MathMark", pos, pos + 2), cx.elt("MathMark", end - 2, end)]));
        }
        return -1;
      },
    },
  ],
  parseBlock: [
    {
      name: "BlockMath",
      before: "FencedCode",
      parse(cx, line) {
        if (line.indent - line.baseIndent >= 4) return false;
        const text = line.text.slice(line.pos);
        let closer: RegExp;
        let openLen: number;
        if (text.startsWith("$$")) {
          closer = /\$\$/;
          openLen = 2;
        } else if (text.startsWith("\\[")) {
          closer = /\\\]/;
          openLen = 2;
        } else {
          const m = MATH_ENVS.exec(text);
          if (!m) return false;
          const env = text.slice(7, text.indexOf("}"));
          closer = new RegExp(`\\\\end\\{${env.replace("*", "\\*")}\\}`);
          openLen = text.indexOf("}") + 1;
        }
        const from = cx.lineStart + line.pos;
        let rest = text.slice(openLen);
        // The block runs to the end of the closing line, so `$$ {#eq:x}` is in it.
        let to = closer.test(rest) ? cx.lineStart + line.text.length : -1;
        while (to < 0) {
          if (!cx.nextLine()) {
            to = cx.prevLineEnd();
            cx.addElement(cx.elt("BlockMath", from, to, []));
            return true;
          }
          rest = line.text;
          if (closer.test(rest)) to = cx.lineStart + line.text.length;
        }
        cx.nextLine();
        cx.addElement(cx.elt("BlockMath", from, to, []));
        return true;
      },
    },
  ],
};

// ---------- widgets ----------

class InlineMathWidget extends WidgetType {
  constructor(
    readonly tex: string,
    readonly macros: Record<string, string>,
    readonly macroKey: string,
  ) {
    super();
  }
  eq(other: InlineMathWidget) {
    return other.tex === this.tex && other.macroKey === this.macroKey;
  }
  toDOM() {
    const span = document.createElement("span");
    span.className = "cm-tmd-math";
    span.innerHTML = renderTex(this.tex, false, this.macros);
    return span;
  }
  ignoreEvent() {
    return false;
  }
}

class BlockMathWidget extends WidgetType {
  constructor(
    readonly tex: string,
    readonly macros: Record<string, string>,
    readonly macroKey: string,
  ) {
    super();
  }
  eq(other: BlockMathWidget) {
    return other.tex === this.tex && other.macroKey === this.macroKey;
  }
  toDOM() {
    const div = document.createElement("div");
    div.className = "cm-tmd-display";
    div.innerHTML = renderTex(this.tex, true, this.macros);
    return div;
  }
  ignoreEvent() {
    return false;
  }
}

class TextWidget extends WidgetType {
  constructor(
    readonly text: string,
    readonly cls: string,
    readonly title = "",
  ) {
    super();
  }
  eq(other: TextWidget) {
    return other.text === this.text && other.cls === this.cls && other.title === this.title;
  }
  toDOM() {
    const span = document.createElement("span");
    span.className = this.cls;
    span.textContent = this.text;
    if (this.title) span.title = this.title;
    return span;
  }
  ignoreEvent() {
    return false;
  }
}

// ---------- decorations ----------

const focusEffect = StateEffect.define<boolean>();

function activeLineSet(state: EditorState, focused: boolean): Set<number> {
  const out = new Set<number>();
  if (!focused) return out;
  for (const r of state.selection.ranges) {
    const a = state.doc.lineAt(r.from).number;
    const b = state.doc.lineAt(r.to).number;
    for (let n = a; n <= b; n++) out.add(n);
  }
  return out;
}

function inCodeOrMath(state: EditorState, pos: number): boolean {
  for (let n: ReturnType<ReturnType<typeof syntaxTree>["resolveInner"]> | null = syntaxTree(state).resolveInner(pos, 1); n; n = n.parent) {
    if (/^(InlineCode|FencedCode|CodeBlock|CodeText|HTMLBlock|Comment|InlineMath|BlockMath|Frontmatter)/.test(n.name)) return true;
  }
  return false;
}

const REF_RE = /(^|[^\p{L}\p{N}_.\\])@([\p{L}\p{N}_][\p{L}\p{N}_:.\-/]*[\p{L}\p{N}_]|[\p{L}\p{N}_])/gu;

/** Line number (1-based) of 0-based line `n`, clamped into the document. */
function lineAt(doc: Text, n: number) {
  return doc.line(Math.min(Math.max(n + 1, 1), doc.lines));
}

interface LiveState {
  layout: TexmarkLayout;
  macroKey: string;
  decos: DecorationSet;
  focused: boolean;
}

function build(state: EditorState, layout: TexmarkLayout, macroKey: string, focused: boolean): DecorationSet {
  const active = activeLineSet(state, focused);
  const doc = state.doc;
  const decos: Range<Decoration>[] = [];
  const touches = (a: number, b: number) => {
    for (let n = a; n <= b; n++) if (active.has(n)) return true;
    return false;
  };

  // Display maths, as blocks, unless the cursor is in them.
  const mathLines = new Set<number>();
  for (const m of layout.maths) {
    if (m.to <= m.from || m.to > doc.lines) continue;
    const first = lineAt(doc, m.from);
    const last = lineAt(doc, m.to - 1);
    for (let n = first.number; n <= last.number; n++) mathLines.add(n);
    if (touches(first.number, last.number)) continue;
    decos.push(Decoration.replace({ widget: new BlockMathWidget(m.tex, layout.macros, macroKey), block: true }).range(first.from, last.to));
  }

  // Raw LaTeX environments stay source: no maths drawn in them.
  for (const r of layout.raws) for (let n = r.from + 1; n <= Math.min(r.to, doc.lines); n++) mathLines.add(n);

  // Headings: the section number before the text, `{#id}` and `{-}` hidden.
  for (const h of layout.headings) {
    if (h.line >= doc.lines) continue;
    const line = lineAt(doc, h.line);
    if (active.has(line.number)) continue;
    const mark = /^\s{0,3}#{1,6}\s+/.exec(line.text);
    if (mark && h.num) {
      const level = mark[0].trim().length;
      decos.push(Decoration.widget({ widget: new TextWidget(`${h.num} `, `md-h md-h${level} cm-tmd-secnum`), side: 1 }).range(line.from + mark[0].length));
    }
    const attrs = /\s*\{(#[^\s}]+|-|\.unnumbered)[^}]*\}\s*$/.exec(line.text);
    if (attrs) decos.push(Decoration.replace({}).range(line.from + attrs.index, line.to));
  }

  // Theorem fences: the heading in place of `::: theorem [Title] {#id}`, the closing `:::` hidden.
  for (const b of layout.blocks) {
    if (b.open >= doc.lines) continue;
    const open = lineAt(doc, b.open);
    const closeOk = b.close != null && b.close < doc.lines && /^\s*(:::+|\\end\{[^}]+\})\s*$/.test(lineAt(doc, b.close).text);
    const close = closeOk ? lineAt(doc, b.close!) : null;
    const lastInside = close ? close.number - 1 : doc.lines;
    for (let n = open.number; n <= (close ? close.number : lastInside); n++) {
      decos.push(Decoration.line({ class: `cm-tmd-thm-line cm-tmd-${b.style}` }).range(doc.line(n).from));
    }
    if (!active.has(open.number) && open.text.trim()) {
      const start = open.from + (open.text.length - open.text.trimStart().length);
      decos.push(Decoration.replace({ widget: new TextWidget(`${b.head}.`, "cm-tmd-head") }).range(start, open.to));
    }
    if (close && !active.has(close.number) && close.text.trim()) {
      decos.push(Decoration.replace({ widget: new TextWidget(b.style === "proof" ? "∎" : "", "cm-tmd-fence") }).range(close.from, close.to));
    }
  }

  // Inline maths.
  syntaxTree(state).iterate({
    enter: (ref) => {
      if (ref.name === "BlockMath") return false;
      if (ref.name !== "InlineMath") return undefined;
      const line = doc.lineAt(ref.from).number;
      if (active.has(line) || mathLines.has(line) || doc.lineAt(ref.to).number !== line) return false;
      const raw = state.sliceDoc(ref.from, ref.to);
      const tex = raw.startsWith("\\(") ? raw.slice(2, -2) : raw.slice(1, -1);
      decos.push(Decoration.replace({ widget: new InlineMathWidget(tex, layout.macros, macroKey) }).range(ref.from, ref.to));
      return false;
    },
  });

  // @refs to labels of the note.
  if (layout.labels.size) {
    for (let n = 1; n <= doc.lines; n++) {
      if (active.has(n) || mathLines.has(n)) continue;
      const line = doc.line(n);
      if (!line.text.includes("@")) continue;
      REF_RE.lastIndex = 0;
      let m: RegExpExecArray | null;
      while ((m = REF_RE.exec(line.text))) {
        const info = layout.labels.get(m[2]);
        if (!info) continue;
        const from = line.from + m.index + m[1].length;
        const to = from + 1 + m[2].length;
        if (inCodeOrMath(state, from)) continue;
        decos.push(Decoration.replace({ widget: new TextWidget(refText(info), "cm-tmd-ref", m[2]) }).range(from, to));
      }
    }
  }
  return Decoration.set(decos, true);
}

function macroKeyOf(macros: Record<string, string>): string {
  return JSON.stringify(macros);
}

/** Live Preview for TeXmark; `notePath` names the open note (sections are numbered in .tmd notes). */
export function texmarkLive(notePath: () => string): Extension {
  const field = StateField.define<LiveState>({
    create(state) {
      const layout = texmarkLayout(state.doc.toString(), notePath());
      const macroKey = macroKeyOf(layout.macros);
      return { layout, macroKey, focused: false, decos: build(state, layout, macroKey, false) };
    },
    update(value, tr) {
      const focus = tr.effects.find((e) => e.is(focusEffect));
      const focused = focus ? (focus.value as boolean) : value.focused;
      // Inline maths comes from the syntax tree, which CodeMirror parses in the background.
      const treeMoved = syntaxTree(tr.startState) !== syntaxTree(tr.state);
      if (!tr.docChanged && !tr.selection && focused === value.focused && !treeMoved) return value;
      let { layout, macroKey } = value;
      if (tr.docChanged) {
        layout = texmarkLayout(tr.state.doc.toString(), notePath());
        macroKey = macroKeyOf(layout.macros);
      }
      return { layout, macroKey, focused, decos: build(tr.state, layout, macroKey, focused) };
    },
    provide: (f) => EditorView.decorations.from(f, (v) => v.decos),
  });
  return [
    field,
    EditorView.focusChangeEffect.of((_state, focusing) => focusEffect.of(focusing)),
  ];
}
