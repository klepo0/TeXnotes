//! The TeXmark structure of a note, read line by line: theorem-like blocks,
//! labels, references and citations. It follows the syntax the app's renderer
//! (app/src/lib/texmark/render.ts) and texmark.js read, closely enough to find
//! things; numbers ("Theorem 1.2") are left to the app, which draws them.

use std::sync::LazyLock;

use regex::Regex;
use serde::Serialize;

/// Theorem-like kinds, as the renderer knows them, with their printed names.
pub const KINDS: &[(&str, &str)] = &[
    ("theorem", "Theorem"),
    ("lemma", "Lemma"),
    ("proposition", "Proposition"),
    ("corollary", "Corollary"),
    ("conjecture", "Conjecture"),
    ("claim", "Claim"),
    ("hypothesis", "Hypothesis"),
    ("definition", "Definition"),
    ("assumption", "Assumption"),
    ("example", "Example"),
    ("exercise", "Exercise"),
    ("problem", "Problem"),
    ("question", "Question"),
    ("notation", "Notation"),
    ("remark", "Remark"),
    ("note", "Note"),
];

const ALIASES: &[(&str, &str)] = &[
    ("thm", "theorem"),
    ("lem", "lemma"),
    ("prop", "proposition"),
    ("cor", "corollary"),
    ("conj", "conjecture"),
    ("defn", "definition"),
    ("def", "definition"),
    ("rem", "remark"),
    ("ex", "example"),
    ("assum", "assumption"),
    ("hyp", "hypothesis"),
    ("nota", "notation"),
];

/// Kind of a block name: `thm` → theorem, `theorem*` → theorem; `None` for
/// anything else.
pub fn kind_of(name: &str) -> Option<&'static str> {
    let base = name.strip_suffix('*').unwrap_or(name);
    let base = ALIASES.iter().find(|(a, _)| *a == base).map(|(_, k)| *k).unwrap_or(base);
    KINDS.iter().find(|(k, _)| *k == base).map(|(k, _)| *k)
}

/// Printed name of a kind ("Theorem").
pub fn kind_name(kind: &str) -> &'static str {
    KINDS.iter().find(|(k, _)| *k == kind).map(|(_, n)| *n).unwrap_or("Result")
}

/// A theorem-like block.
#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct Result {
    pub kind: String,
    pub title: Option<String>,
    pub label: Option<String>,
    /// 1-based line of the opening.
    pub line: usize,
    /// 1-based line of the closing (the last line when it is never closed).
    pub end_line: usize,
    /// The block's text, without its opening and closing lines.
    pub text: String,
}

/// What a label names.
#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct Label {
    pub key: String,
    pub line: usize,
    /// "theorem", "section", "equation", "figure", … or "other".
    pub of: String,
    /// The line it is on.
    pub context: String,
}

/// A reference (`@thm:x`, `\cref{…}`) or a citation (`[@key]`, `\cite{…}`).
#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct Mention {
    pub key: String,
    pub line: usize,
    pub context: String,
}

#[derive(Debug, Default, Clone, Serialize, PartialEq)]
pub struct Structure {
    pub results: Vec<Result>,
    pub labels: Vec<Label>,
    pub refs: Vec<Mention>,
    pub cites: Vec<Mention>,
}

static FENCE_ATTR: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^:::+\s*\{([^}]*)\}\s*$").unwrap());
static FENCE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^:::+\s*([A-Za-z]+\*?)\s*(?:\[(.*)\])?\s*(?:\{([^}]*)\})?\s*$").unwrap());
static BEGIN: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^\\begin\{([A-Za-z]+\*?)\}\s*(?:\[(.*?)\])?\s*(?:\\label\{([^}]+)\})?\s*$").unwrap());
static ANY_BEGIN: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\\begin\{([A-Za-z]+)\*?\}").unwrap());
static CLASS: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?:^|\s)\.([A-Za-z]+\*?)").unwrap());
static ID: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?:^|\s)#([^\s}]+)").unwrap());
/// `\label{key}`, or `#key` in an attribute block such as `{#key}` or
/// `{.theorem #key}`.
static LABEL: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"\\label\s*\{([^}]+)\}|\{(?:[.#][^\s{}]+\s+|[\w-]+=[^\s{}]*\s+)*#([^\s{}]+)(?:\s+[^{}]*)?\}").unwrap()
});
static LONE_LABEL: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^\s*\\label\s*\{([^}]+)\}\s*$").unwrap());
static REF_CMD: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"\\(?:[cC]ref|ref|eqref|autoref|pageref|[cC]refrange|labelcref|nameref)\*?\s*\{([^}]*)\}").unwrap()
});
static CITE_CMD: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"\\(?:[Cc]ite[a-z]*|[Pp]arencite|[Tt]extcite|[Aa]utocite|[Ff]ootcite|nocite)\*?\s*(?:\[[^\]]*\]\s*){0,2}\{([^}]*)\}")
        .unwrap()
});
static BRACKET: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\[([^\[\]\n]*@[^\[\]\n]*)\]").unwrap());
static BRACKET_ITEM: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^\s*(.*?)\s*-?@([A-Za-z0-9_](?:[\w:.\-/+]*\w)?)\s*(?:,\s*(.*?))?\s*$").unwrap()
});
static BARE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(^|[^\w@])@([A-Za-z](?:[\w:.\-]*\w)?)").unwrap());
static CODE_SPAN: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"`+[^`]*`+").unwrap());

struct Opening {
    name: String,
    title: Option<String>,
    label: Option<String>,
    fence: bool,
}

/// `::: theorem [Title] {#id}`, `::: {#id .theorem}` or
/// `\begin{theorem}[Title]\label{id}` (as render.ts parseOpening).
fn opening(text: &str) -> Option<Opening> {
    let nonempty = |s: Option<regex::Match>| s.map(|m| m.as_str().trim().to_string()).filter(|s| !s.is_empty());
    if let Some(c) = FENCE_ATTR.captures(text) {
        let body = &c[1];
        let cls = CLASS.captures(body)?;
        let id = ID.captures(body).map(|m| m[1].to_string());
        return Some(Opening { name: cls[1].to_string(), title: None, label: id, fence: true });
    }
    if let Some(c) = FENCE.captures(text) {
        let id = c.get(3).and_then(|m| ID.captures(m.as_str())).map(|m| m[1].to_string());
        return Some(Opening { name: c[1].to_string(), title: nonempty(c.get(2)), label: id, fence: true });
    }
    if let Some(c) = BEGIN.captures(text)
        && (kind_of(&c[1]).is_some() || &c[1] == "proof")
    {
        return Some(Opening {
            name: c[1].to_string(),
            title: nonempty(c.get(2)),
            label: c.get(3).map(|m| m.as_str().to_string()),
            fence: false,
        });
    }
    None
}

/// `line` without a TeXmark `%` comment (an unescaped `%` to the end). A
/// `%` right after a digit is text ("50%"), as in the app's renderer.
fn strip_comment(line: &str) -> &str {
    let b = line.as_bytes();
    let mut i = 0;
    while i < b.len() {
        match b[i] {
            b'\\' => i += 2,
            b'%' if i > 0 && b[i - 1].is_ascii_digit() => i += 1,
            b'%' => return &line[..i],
            _ => i += 1,
        }
    }
    line
}

fn is_fence(t: &str) -> bool {
    let t = t.trim_start();
    t.starts_with("```") || t.starts_with("~~~")
}

/// The lines of `content` that hold TeXmark: front matter and fenced code
/// are blank, `%` comments are cut in `.tmd` notes (`texmark`), inline code
/// spans are blanked. Keeps one entry per source line.
fn text_lines(content: &str, texmark: bool) -> Vec<String> {
    let body_start = cairn_core::parse::split_frontmatter(content).map(|(_, b)| b).unwrap_or(0);
    let mut out = Vec::new();
    let mut offset = 0;
    let mut in_code = false;
    for raw in content.split('\n') {
        let start = offset;
        offset += raw.len() + 1;
        let line = raw.strip_suffix('\r').unwrap_or(raw);
        if start < body_start {
            out.push(String::new());
            continue;
        }
        if is_fence(line) {
            in_code = !in_code;
            out.push(String::new());
            continue;
        }
        if in_code {
            out.push(String::new());
            continue;
        }
        let line = if texmark { strip_comment(line) } else { line };
        out.push(CODE_SPAN.replace_all(line, "").into_owned());
    }
    out
}

fn split_keys(s: &str) -> impl Iterator<Item = String> + '_ {
    s.split(',').map(str::trim).filter(|k| !k.is_empty()).map(str::to_string)
}

/// The structure of a note. `texmark` for a `.tmd` note.
pub fn scan(content: &str, texmark: bool) -> Structure {
    let lines = text_lines(content, texmark);
    let raw: Vec<&str> = content.split('\n').map(|l| l.strip_suffix('\r').unwrap_or(l)).collect();
    let mut s = Structure::default();

    // Theorem-like blocks, with their extent.
    let mut open_blocks: Vec<(usize, Opening)> = Vec::new();
    let mut kind_at: Vec<Option<String>> = vec![None; lines.len()];
    for (i, l) in lines.iter().enumerate() {
        let t = l.trim();
        if let Some(o) = opening(t) {
            open_blocks.push((i, o));
            continue;
        }
        let closes = match open_blocks.last() {
            Some((_, o)) if o.fence => {
                if t.starts_with(":::") && t.trim_start_matches(':').trim().is_empty() {
                    true
                } else {
                    // Another fenced div (not a theorem) opens: track it too.
                    if t.starts_with(":::") {
                        open_blocks.push((i, Opening { name: String::new(), title: None, label: None, fence: true }));
                    }
                    false
                }
            }
            Some((_, o)) => t == format!("\\end{{{}}}", o.name),
            None => false,
        };
        if closes && let Some((start, o)) = open_blocks.pop() {
            finish(&mut s, &lines, &raw, &mut kind_at, start, i, o);
        }
    }
    while let Some((start, o)) = open_blocks.pop() {
        finish(&mut s, &lines, &raw, &mut kind_at, start, lines.len().saturating_sub(1), o);
    }
    s.results.sort_by_key(|r| r.line);

    // Labels, in order.
    let mut env_stack: Vec<String> = Vec::new();
    for (i, l) in lines.iter().enumerate() {
        for c in ANY_BEGIN.captures_iter(l) {
            env_stack.push(c[1].to_string());
        }
        let t = l.trim_start();
        for c in LABEL.captures_iter(l) {
            let key = c.get(1).or(c.get(2)).unwrap().as_str().trim().to_string();
            let of = if t.starts_with('#') {
                "section".to_string()
            } else if let Some(k) = &kind_at[i] {
                // A label on the block's own opening line, or alone on the next.
                k.clone()
            } else if let Some(e) = env_stack.last() {
                match e.as_str() {
                    "equation" | "align" | "gather" | "multline" | "flalign" | "alignat" | "eqnarray" => "equation".into(),
                    "figure" | "table" => e.clone(),
                    other => kind_of(other).unwrap_or("other").to_string(),
                }
            } else if l.contains("$$") || l.contains("\\]") {
                "equation".to_string()
            } else {
                "other".to_string()
            };
            s.labels.push(Label { key, line: i + 1, of, context: raw[i].trim().to_string() });
        }
        if l.contains("\\end{") {
            for _ in l.matches("\\end{") {
                env_stack.pop();
            }
        }
    }

    // References and citations.
    let own: std::collections::HashSet<&str> = s.labels.iter().map(|l| l.key.as_str()).collect();
    let is_ref = |k: &str| own.contains(k) || k.contains(':');
    let mut refs = Vec::new();
    let mut cites = Vec::new();
    for (i, l) in lines.iter().enumerate() {
        let ctx = || raw[i].trim().to_string();
        let mut push = |key: String, r: bool| {
            let m = Mention { key, line: i + 1, context: ctx() };
            if r { refs.push(m) } else { cites.push(m) }
        };
        for c in REF_CMD.captures_iter(l) {
            for k in split_keys(&c[1]) {
                push(k, true);
            }
        }
        for c in CITE_CMD.captures_iter(l) {
            for k in split_keys(&c[1]) {
                push(k, false);
            }
        }
        let mut rest = l.clone();
        for c in BRACKET.captures_iter(l) {
            let items: Vec<_> = c[1].split(';').map(|p| BRACKET_ITEM.captures(p)).collect();
            if items.iter().any(|p| p.as_ref().is_none_or(|p| p[1].contains('@'))) {
                continue;
            }
            for p in items.into_iter().flatten() {
                let k = p[2].to_string();
                let r = is_ref(&k);
                push(k, r);
            }
            rest = rest.replace(c.get(0).unwrap().as_str(), " ");
        }
        for c in BARE.captures_iter(&rest) {
            let k = c[2].to_string();
            if is_ref(&k) {
                push(k, true);
            }
        }
    }
    s.refs = refs;
    s.cites = cites;
    s
}

#[allow(clippy::too_many_arguments)]
fn finish(
    s: &mut Structure,
    lines: &[String],
    raw: &[&str],
    kind_at: &mut [Option<String>],
    start: usize,
    end: usize,
    o: Opening,
) {
    let Some(kind) = kind_of(&o.name) else { return };
    let mut label = o.label;
    // `\label{…}` alone on the first line inside the block.
    if label.is_none()
        && let Some(next) = lines.get(start + 1)
        && let Some(c) = LONE_LABEL.captures(next)
    {
        label = Some(c[1].to_string());
        kind_at[start + 1] = Some(kind.to_string());
    }
    kind_at[start] = Some(kind.to_string());
    let body_end = if end > start { end } else { start + 1 };
    let text = raw.get(start + 1..body_end.min(raw.len())).unwrap_or(&[]).join("\n").trim().to_string();
    s.results.push(Result { kind: kind.to_string(), title: o.title, label, line: start + 1, end_line: end + 1, text });
}

/// One entry of a `.bib` file.
#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct BibEntry {
    pub key: String,
    pub kind: String,
    pub line: usize,
    pub text: String,
}

static BIB_START: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"@([A-Za-z]+)\s*[{(]\s*([^,\s]+)\s*,").unwrap());

/// The entries of a `.bib` file (not @string, @preamble or @comment).
pub fn bib_entries(bib: &str) -> Vec<BibEntry> {
    let mut out = Vec::new();
    for c in BIB_START.captures_iter(bib) {
        let kind = c[1].to_lowercase();
        if matches!(kind.as_str(), "string" | "preamble" | "comment") {
            continue;
        }
        let m = c.get(0).unwrap();
        // To the delimiter that closes the entry: the one it opened with,
        // outside braces. Parentheses in a `{…}` entry, such as $[0,1)$ in a
        // title, are text.
        let open_at = m.start() + bib[m.start()..].find(['{', '(']).unwrap_or(0);
        let paren = bib[open_at..].starts_with('(');
        let mut braces = 0i32;
        let mut end = bib.len();
        for (j, ch) in bib[open_at + 1..].char_indices() {
            match ch {
                '{' => braces += 1,
                '}' if !paren && braces == 0 => {
                    end = open_at + 1 + j + 1;
                    break;
                }
                '}' => braces -= 1,
                ')' if paren && braces == 0 => {
                    end = open_at + 1 + j + 1;
                    break;
                }
                _ => {}
            }
        }
        let line = bib[..m.start()].matches('\n').count() + 1;
        out.push(BibEntry { key: c[2].to_string(), kind, line, text: bib[m.start()..end].to_string() });
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    const NOTE: &str = "---\ntitle: Heat flow\n---\n\n# Setting {#sec:setting}\n\nLet $u$ solve the heat equation.\n\n::: theorem [Smoothing] {#thm:smooth}\nIf $u_0 \\in L^2$ then $u(t)$ is smooth.\n:::\n\n\\begin{lemma}[Energy]\n\\label{lem:energy}\nThe energy decreases, see [@evans, p. 3] and \\cite[Ch. 2]{taylor,lieb}.\n\\end{lemma}\n\n::: {#def:flow .definition}\nA *flow* is a map.\n:::\n\n$$ \\partial_t u = \\Delta u $$ {#eq:heat}\n\nBy @thm:smooth and \\eqref{eq:heat}, write to a@b.com. % see @thm:hidden\n\n```\n@thm:code \\cite{code}\n```\n";

    #[test]
    fn finds_results_labels_refs_and_cites() {
        let s = scan(NOTE, true);
        let kinds: Vec<_> = s.results.iter().map(|r| (r.kind.as_str(), r.title.as_deref(), r.label.as_deref(), r.line)).collect();
        assert_eq!(
            kinds,
            vec![
                ("theorem", Some("Smoothing"), Some("thm:smooth"), 9),
                ("lemma", Some("Energy"), Some("lem:energy"), 13),
                ("definition", None, Some("def:flow"), 18),
            ]
        );
        assert_eq!(s.results[0].text, "If $u_0 \\in L^2$ then $u(t)$ is smooth.");
        assert_eq!(s.results[0].end_line, 11);
        let labels: Vec<_> = s.labels.iter().map(|l| (l.key.as_str(), l.of.as_str())).collect();
        assert_eq!(
            labels,
            vec![
                ("sec:setting", "section"),
                ("thm:smooth", "theorem"),
                ("lem:energy", "lemma"),
                ("def:flow", "definition"),
                ("eq:heat", "equation"),
            ]
        );
        let refs: Vec<_> = s.refs.iter().map(|m| m.key.as_str()).collect();
        assert_eq!(refs, vec!["eq:heat", "thm:smooth"]);
        let cites: Vec<_> = s.cites.iter().map(|m| (m.key.as_str(), m.line)).collect();
        assert_eq!(cites, vec![("taylor", 15), ("lieb", 15), ("evans", 15)]);
    }

    #[test]
    fn percent_is_text_in_markdown_notes() {
        assert_eq!(scan("ok % @thm:a\n", false).refs.len(), 1);
        assert!(scan("ok % @thm:a\n", true).refs.is_empty());
        assert_eq!(scan("100\\% of @thm:a\n", true).refs.len(), 1);
        // A % after a digit is text in .tmd notes too, as the app draws it.
        let s = scan("50% of cases follow @thm:main and [@evans]. % not @thm:b\n", true);
        assert_eq!(s.refs.iter().map(|m| m.key.as_str()).collect::<Vec<_>>(), vec!["thm:main"]);
        assert_eq!(s.cites.len(), 1);
    }

    #[test]
    fn labels_anywhere_in_attribute_blocks() {
        let s = scan("::: {.theorem #main}\nA.\n:::\n\n# Intro {.unnumbered #sec:intro}\n\nBy @main.\n", true);
        assert_eq!(s.results[0].label.as_deref(), Some("main"));
        let labels: Vec<_> = s.labels.iter().map(|l| (l.key.as_str(), l.of.as_str())).collect();
        assert_eq!(labels, vec![("main", "theorem"), ("sec:intro", "section")]);
        assert_eq!(s.refs.iter().map(|m| m.key.as_str()).collect::<Vec<_>>(), vec!["main"]);
        // Braces in maths are not attribute blocks.
        assert!(scan("$\\{x : x > 0\\}$ and ${#}$\n", true).labels.is_empty());
    }

    #[test]
    fn kinds_and_aliases() {
        assert_eq!(kind_of("thm"), Some("theorem"));
        assert_eq!(kind_of("lemma*"), Some("lemma"));
        assert_eq!(kind_of("proof"), None);
        assert_eq!(kind_name("lemma"), "Lemma");
    }

    #[test]
    fn nested_blocks_close_in_order() {
        let s = scan("::: theorem\nA\n::: remark\nB\n:::\nC\n:::\n", true);
        assert_eq!(s.results.len(), 2);
        assert_eq!((s.results[0].line, s.results[0].end_line), (1, 7));
        assert_eq!((s.results[1].line, s.results[1].end_line), (3, 5));
    }

    #[test]
    fn bib_entries_to_their_closing_brace() {
        let bib = "@string{x = \"y\"}\n@book{evans,\n  title = {Partial {D}ifferential Equations},\n  year = 2010\n}\n@article{lieb, title={A}}\n";
        let e = bib_entries(bib);
        assert_eq!(e.iter().map(|e| (e.key.as_str(), e.line)).collect::<Vec<_>>(), vec![("evans", 2), ("lieb", 6)]);
        assert!(e[0].text.ends_with("2010\n}"));
        // Intervals in fields don't end the entry, either way round.
        let e = bib_entries("@article{a, title={On $[0,1)$}, year={2026}}\n@article{b, title={On $(0,1]$}, year={2025}}\n@misc(c, note={x})\n");
        assert_eq!(e[0].text, "@article{a, title={On $[0,1)$}, year={2026}}");
        assert_eq!(e[1].text, "@article{b, title={On $(0,1]$}, year={2025}}");
        assert_eq!(e[2].text, "@misc(c, note={x})");
    }
}
