# Writing in TeXmark

Notes in TeXnotes are written in [TeXmark](https://github.com/klepo0/texmark): Markdown that is secretly LaTeX. A `.tmd` note is the body of a LaTeX document with no preamble, where Markdown shortcuts stand in for the boilerplate and every LaTeX command still works. The full format is in TeXmark's [SPEC.md](https://github.com/klepo0/texmark/blob/main/SPEC.md); this page says what the app shows and does with it.

New notes are `.tmd` files. Markdown notes (`.md`) open, link and sync as before, and their maths and theorem blocks are drawn too; only `.tmd` notes number their sections and show a title block. `[[Note]]` finds `Note.tmd` and `Note.md` alike. Today's note (Daily notes) opens an existing `.md` note of that date instead of making a `.tmd` one.

## Maths

| You write | You see |
| --- | --- |
| `$x^2$`, `\(x^2\)` | inline maths |
| `$$ … $$`, `\[ … \]` | displayed maths |
| `$$ … $$ {#eq:x}` | displayed and numbered, (1), (2), … |
| `\begin{equation}`, `align`, `gather`, `multline`, `alignat`, `flalign` | numbered rows, as LaTeX numbers them; `\nonumber` or `\notag` skips a row, `*` versions are not numbered |

`$` starts maths only when the next character is not a space and a matching `$` follows, so "costs $5 and $6" stays text. KaTeX draws the formulas; a formula it cannot read is shown in red with KaTeX's message when you rest the pointer on it.

Definitions in the note work in every formula of the note: `\newcommand`, `\renewcommand`, `\providecommand`, `\def` and `\DeclareMathOperator`. Their lines are hidden in the reading view. A default for an optional argument (`\newcommand{\x}[2][0]{…}`) is always used, since KaTeX has no optional arguments.

In Live Preview, formulas are drawn on every line without the cursor; the line with the cursor shows the TeX.

## Theorems and proofs

```
::: theorem [Convergence] {#thm:main}
If $M$ is compact, then $u(t) \to \bar u$.
:::

::: proof
Multiply @eq:heat by $u - \bar u$ and integrate.
:::
```

shows **Theorem 1.1 (Convergence).** *If M is compact, …* and *Proof.* … ∎. The known kinds are theorem, lemma, proposition, corollary, conjecture, claim, hypothesis (in italics), definition, assumption, example, exercise, problem, question, notation, remark and note, with the short names thm, lem, prop, cor, conj, def, defn, rem, ex, assum, hyp and nota. They share one counter within each section (`numbering: global` in the frontmatter counts through the note). `::: theorem*` is unnumbered. Blocks nest. `\begin{theorem}[Title]` … `\end{theorem}` works the same way, and so does Pandoc's `::: {#thm:x .theorem}`.

In Live Preview, the opening fence shows as the heading ("Theorem 1.1 (Convergence).") and the block has a line down its side.

## Sections, labels and references

In `.tmd` notes, `#`, `##` and `###` headings are numbered 1, 1.1, 1.1.1. `# Title {#sec:x}` labels a heading, and `{-}` or `{.unnumbered}` leaves it unnumbered.

| You write | You see |
| --- | --- |
| `@thm:main`, `\cref{thm:main}` | Theorem 1.1, a link to it |
| `@eq:heat` | Equation (1) |
| `\ref{eq:heat}`, `\eqref{eq:heat}` | 1, (1) |
| `[@lem:a; @thm:b]` | Lemma 1.2; Theorem 1.3 |
| `[@evans2010, Ch. 7]`, `\cite[p. 3]{knuth}` | [evans2010, Ch. 7], the citation key |
| `text^[note]`, `\footnote{note}` | a footnote, listed at the end of the note |

`@word` without a colon is a reference only when `word` is a label of the note, so `@bob` and e-mail addresses stay text. A reference to a label the note does not have shows `??` in red.

## Autocomplete

The editor suggests LaTeX as you type, in `.tmd` and `.md` notes alike (not inside code). Pick a suggestion with Enter or a click; Esc closes the list, and Ctrl+Space opens it again.

| You type | It suggests |
| --- | --- |
| `\` and letters | LaTeX commands (`\alpha`, `\frac`, `\mathbb`, …), with the note's own macros first; the box beside the list shows how KaTeX draws the command |
| `\begin{` | environments: `align`, `equation`, `pmatrix`, `cases`, the theorem kinds, `proof`, … |
| `::: ` at the start of a line | the theorem kinds and `proof` |
| `@`, or a key in `\ref{`, `\eqref{`, `\cref{` | the note's labels, with what the reference shows ("Theorem 1.2") |
| `[@`, or a key in `\cite{`, `\citep{`, … | the keys of the note's `.bib` files, with first author, year and title; inside `[...]` the note's labels too |

A command with arguments is written with its braces, and Tab moves to the next brace and then past the last one: `\frac` gives `\frac{}{}`. An environment comes with its `\end`: at the start of a line `\begin{align}` and `\end{align}` go on lines of their own with the cursor between them, and inside a formula (`$x = \begin{pmatrix} … \end{pmatrix}$`) they stay on the line. A theorem kind after `:::` adds the closing `:::`.

The `.bib` files are those the frontmatter names (`bib: refs.bib`, or a list under `bibliography:`) or that `\bibliography{…}` or `\addbibresource{…}` name, found next to the note; when the note names none, every `.bib` file in the note's folder. An edit to a `.bib` file shows in the list after a few seconds.

## Other LaTeX in prose

`\emph`, `\textit`, `\textbf`, `\texttt`, `\textsc`, `\underline`, `\url`, `\href`, `\\` (a line break), `~`, `--`, `---` and ` ``quotes'' ` are shown as they print. In `.tmd` notes, `%` starts a comment that runs to the end of the line (except right after a digit, as in `50%`); in `.md` notes it is ordinary text, as in Cairn. Lines such as `\usepackage{…}` and `\begin{center}` are hidden in the reading view. Environments the app cannot draw, such as `tikzpicture` and `tabular`, are shown as their source in a box marked "shown in the PDF".

Links, tags and wikilinks inside maths or comments are not links: the backlinks, the graph and search's tag list leave them out.

## A paper's frontmatter

A `.tmd` note whose frontmatter has a `title`, `author` or `abstract` shows them as a title block in the reading view, as the PDF puts them at the top. The other keys (`class`, `packages`, `bib`, `macros`, …) are read by Export and Build PDF; SPEC.md lists them.

## Export to LaTeX and Build PDF

- **Export to LaTeX** (command palette) writes the note as a complete LaTeX document, `Note.tex`, next to `Note.tmd`. Its first line says it was made from `Note.tmd`. A later export replaces it only if TeXnotes, on this computer, wrote it from this same note and nobody has changed it since. Any other `Note.tex` (your own, one exported from `Note.md`, or an export you edited) is left alone: TeXnotes writes `Note.tmd.tex` instead, and if that is taken too, it asks you to move or rename one.
- **Build PDF with LaTeX** (Ctrl+Shift+B, desktop only) builds `Note.pdf` next to the note and opens it. As with Export, it replaces only a PDF it built from this note and that is unchanged since, and otherwise writes `Note.tmd.pdf`. It runs `latexmk` from your own LaTeX (TeX Live or MiKTeX), in the app's cache folder, so the notebook gets only the PDF. Figures and `.bib` files are found next to the note. It never reads a `latexmkrc` file (they can run programs, and a notebook from someone else could carry one). When LaTeX fails, the error and the lines after it are shown.

Both use texmark.js, the converter of the TeXmark VS Code extension, so a note gives the same LaTeX in both. The settings folder of a notebook is still called `.cairn`, as in Cairn.
