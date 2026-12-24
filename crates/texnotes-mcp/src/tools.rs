//! The tools: what an AI app may do with the notebook.

use std::collections::{BTreeMap, BTreeSet};

use cairn_core::path as vpath;
use cairn_core::texmark_out;
use cairn_core::{CoreError, EntryKind, Vault};
use serde_json::{Value, json};

use crate::scan::{self, Structure};
use crate::{Answer, Ask, Options};

/// What a tool gives back: text for the AI app, or an error it can read.
type Out = Result<String, String>;

/// Longest text of one result or bib entry in a list.
const SNIPPET: usize = 1200;

fn tool(name: &str, title: &str, description: &str, props: Value, required: &[&str], edits: bool) -> Value {
    json!({
        "name": name,
        "title": title,
        "description": description,
        "inputSchema": {"type": "object", "properties": props, "required": required, "additionalProperties": false},
        "annotations": {
            "title": title,
            "readOnlyHint": !edits,
            "destructiveHint": edits,
            "idempotentHint": !edits,
            "openWorldHint": false,
        },
    })
}

fn s(desc: &str) -> Value {
    json!({"type": "string", "description": desc})
}

fn n(desc: &str) -> Value {
    json!({"type": "integer", "minimum": 0, "description": desc})
}

const PATH: &str = "The note's path in the notebook, with forward slashes, such as \"Analysis/Heat flow.tmd\". A name without folder or extension is found like a [[wikilink]].";

/// The tools, with those that change files only when `edits` is on.
pub fn list(edits: bool) -> Vec<Value> {
    let mut v = vec![
        tool(
            "notebook_overview",
            "Notebook overview",
            "The notebook: its folder, how many notes it has, its top folders, tags and .bib files, and whether this server may change files.",
            json!({}),
            &[],
            false,
        ),
        tool(
            "list_notes",
            "List notes",
            "The notes (.tmd and .md) in the notebook or one of its folders, by path, with their titles and when they last changed.",
            json!({"folder": s("A folder of the notebook; leave out for all notes."), "offset": n("Skip this many notes (for paging)."), "limit": n("At most this many notes (default 200).")}),
            &[],
            false,
        ),
        tool(
            "search_notes",
            "Search notes",
            "Full-text search of the notebook, as the app's search: words match anywhere, \"quoted phrases\" match exactly, -word excludes, tag:x and path:x filter. Returns the best notes with the matching lines.",
            json!({"query": s("What to search for."), "limit": n("At most this many notes (default 20).")}),
            &["query"],
            false,
        ),
        tool(
            "read_note",
            "Read a note",
            "The text of a note, with its content hash (needed to replace it) and its line count. Long notes can be read in parts with start_line and max_lines.",
            json!({"path": s(PATH), "start_line": n("First line to return, from 1 (default 1)."), "max_lines": n("At most this many lines (default 2000).")}),
            &["path"],
            false,
        ),
        tool(
            "note_links",
            "Links of a note",
            "A note's headings, the notes and files it links to (wikilinks, Markdown links, embeds), and the notes that link to it, with their lines.",
            json!({"path": s(PATH)}),
            &["path"],
            false,
        ),
        tool(
            "find_results",
            "Find theorems and definitions",
            "Theorem-like blocks (theorem, lemma, proposition, corollary, definition, remark, example, …) across the notebook or in one note, with their titles, labels, lines and text. Filter by kind, by note, or by words in the title, label or text.",
            json!({"query": s("Words to look for in the title, label or text."), "kind": s("Only this kind, such as theorem, lemma or definition."), "path": s("Only in this note."), "limit": n("At most this many (default 50).")}),
            &[],
            false,
        ),
        tool(
            "find_label",
            "Find a label",
            "Where a label (thm:main, eq:heat, sec:intro, …) is defined, what it names (with the block's text for a theorem), and every place that refers to it with @key, \\ref, \\cref or \\eqref.",
            json!({"key": s("The label, without @ or \\label.")}),
            &["key"],
            false,
        ),
        tool(
            "find_citations",
            "Find citations",
            "Citations ([@key], \\cite{key}). With key: the entry in the notebook's .bib files and every note that cites it. With path: the keys that note cites and whether each is in a .bib file. With neither: every cited key in the notebook with how often it is cited.",
            json!({"key": s("A citation key."), "path": s(PATH)}),
            &[],
            false,
        ),
        tool(
            "note_to_latex",
            "Note as LaTeX",
            "The note as a complete LaTeX document, made by texmark.js exactly as the app's Export to LaTeX does. Writes nothing.",
            json!({"path": s(PATH)}),
            &["path"],
            false,
        ),
    ];
    if edits {
        v.extend([
            tool(
                "create_note",
                "Create a note",
                "Creates a new note (.tmd for TeXmark, .md for plain Markdown) with this text. Missing folders are made. Never replaces an existing note. The person is asked first.",
                json!({"path": s("Path of the new note, ending in .tmd or .md."), "content": s("The note's text.")}),
                &["path", "content"],
                true,
            ),
            tool(
                "edit_note",
                "Edit a note",
                "Replaces one passage of a note: old_text must appear exactly once (add surrounding lines to make it unique). expected_hash (from read_note) is required, so a note changed since it was read is never edited. The person is asked first.",
                json!({"path": s(PATH), "old_text": s("The exact text to replace."), "new_text": s("What to put in its place (may be empty)."), "expected_hash": s("The hash read_note gave.")}),
                &["path", "old_text", "new_text", "expected_hash"],
                true,
            ),
            tool(
                "replace_note",
                "Replace a note",
                "Replaces the whole text of an existing note. expected_hash (from read_note) is required, so a note changed since it was read is never overwritten. The person is asked first.",
                json!({"path": s(PATH), "content": s("The note's new text."), "expected_hash": s("The hash read_note gave.")}),
                &["path", "content", "expected_hash"],
                true,
            ),
            tool(
                "export_latex",
                "Export to LaTeX",
                "Export to LaTeX, as the app's command: writes the note's .tex next to it, replacing only an earlier export of the same note. The person is asked first.",
                json!({"path": s(PATH)}),
                &["path"],
                true,
            ),
            tool(
                "build_pdf",
                "Build PDF",
                "Build PDF with LaTeX, as the app's command: runs latexmk from this computer's TeX Live or MiKTeX and puts the PDF next to the note, or returns LaTeX's errors. The person is asked first.",
                json!({"path": s(PATH)}),
                &["path"],
                true,
            ),
        ]);
    }
    v
}

/// What the client is told about the notebook and TeXmark.
pub fn instructions(opts: &Options, edits: bool) -> String {
    let edits = if edits {
        "You may create and edit notes; the person is asked before each change. Read a note first: edits need the hash read_note gives."
    } else if opts.allow_edits {
        "This server is read-only here: changes are asked of the person first, and this AI app cannot show the server's question (MCP elicitation). The person can start the server with --allow-edits-without-asking instead."
    } else {
        "This server is read-only: the person did not allow changes (they would start it with --allow-edits)."
    };
    format!(
        "TeXnotes notebook at {}. Notes are .tmd files in TeXmark (Markdown that is secretly LaTeX) and plain .md files. \
In TeXmark: $…$ and $$…$$ are maths; `::: theorem [Title] {{#thm:key}}` … `:::` (or \\begin{{theorem}}) is a theorem, likewise lemma, \
definition, remark, example and the others; `# Heading {{#sec:key}}` labels a section and `$$ … $$ {{#eq:key}}` an equation; @thm:key, \\cref, \\ref and \\eqref refer; \
[@key, p. 3] and \\cite{{key}} cite .bib entries; ^[…] is a footnote; % starts a comment; any LaTeX command works and \\newcommand in a note applies to its formulas. \
[[Note]] links notes. Paths are relative to the notebook with forward slashes. {edits}",
        opts.root.display()
    )
}

fn arg<'a>(args: &'a Value, key: &str) -> Option<&'a str> {
    args.get(key).and_then(Value::as_str)
}

fn req<'a>(args: &'a Value, key: &str) -> Result<&'a str, String> {
    arg(args, key).ok_or_else(|| format!("missing argument \"{key}\""))
}

fn num(args: &Value, key: &str, default: usize) -> usize {
    args.get(key).and_then(Value::as_u64).map(|n| n as usize).unwrap_or(default)
}

fn pretty(v: &Value) -> String {
    serde_json::to_string_pretty(v).unwrap_or_default()
}

fn cut(s: &str, max: usize) -> String {
    if s.len() <= max {
        return s.to_string();
    }
    let mut end = max;
    while !s.is_char_boundary(end) {
        end -= 1;
    }
    format!("{}…", &s[..end])
}

fn err(e: CoreError) -> String {
    match e {
        CoreError::NotFound(p) => format!("not found: {p}"),
        CoreError::Conflict(p) => format!("{p} changed since it was read: read it again, then retry"),
        e => e.to_string(),
    }
}

/// The file `path` is really in the notebook: no symlink on the way leads
/// out of it, into a hidden folder, or from a note to something else. The
/// app follows the links people make; the server gives an AI app only what
/// is in the notebook.
fn inside(v: &Vault, path: &str) -> bool {
    v.check_in_vault(path).is_ok()
}

/// The note a tool's `path` names: an exact note path, or a name resolved
/// like a wikilink.
fn note_path(v: &Vault, p: &str) -> Result<String, String> {
    let p = p.trim().trim_start_matches("./").trim_start_matches('/');
    if let Ok(norm) = vpath::normalize(p) {
        if vpath::is_hidden(&norm) {
            return Err(format!("not found: {p}"));
        }
        if vpath::is_markdown(&norm) && v.index().note(&norm).is_some() {
            return if inside(v, &norm) { Ok(norm) } else { Err(format!("{norm} leads outside the notebook")) };
        }
    }
    let target = p.strip_suffix(".tmd").or_else(|| p.strip_suffix(".md")).unwrap_or(p);
    match v.resolve(target, "") {
        Some(r) if vpath::is_markdown(&r) && inside(v, &r) => Ok(r),
        _ => Err(format!("no note \"{p}\" in the notebook: list_notes or search_notes finds the path")),
    }
}

/// Every note's path and text, in path order.
fn notes(v: &Vault) -> Vec<(String, String)> {
    let idx = v.index();
    let mut out: Vec<(String, String)> = idx
        .entries()
        .filter(|e| e.kind == EntryKind::File && vpath::is_markdown(&e.path))
        .filter_map(|e| idx.note(&e.path).map(|r| (e.path.clone(), r.content.clone())))
        .collect();
    drop(idx);
    out.retain(|(p, _)| inside(v, p));
    out.sort();
    out
}

fn structure(path: &str, content: &str) -> Structure {
    scan::scan(content, vpath::is_texmark(path))
}

/// The `.bib` files of the notebook with their entries.
fn bibs(v: &Vault) -> Vec<(String, Vec<scan::BibEntry>)> {
    let paths: Vec<String> = v
        .entries()
        .into_iter()
        .filter(|e| e.kind == EntryKind::File && vpath::extension(&e.path).as_deref() == Some("bib") && !vpath::is_hidden(&e.path))
        .map(|e| e.path)
        .filter(|p| inside(v, p))
        .collect();
    paths
        .into_iter()
        .filter_map(|p| {
            let bytes = v.read_file(&p).ok()?;
            Some((p, scan::bib_entries(&String::from_utf8_lossy(&bytes))))
        })
        .collect()
}

fn title_of(v: &Vault, path: &str) -> Option<String> {
    let info = v.note_info(path)?;
    if let Some(t) = info.frontmatter.as_ref().and_then(|f| f.get("title")).and_then(Value::as_str) {
        return Some(t.to_string());
    }
    info.headings.first().map(|h| h.text.clone())
}

/// Runs the tool `name`. The outer error is the connection failing.
pub fn call(v: &Vault, opts: &Options, edits: bool, ask: &mut dyn Ask, name: &str, args: &Value) -> std::io::Result<Out> {
    // Pick up what changed on disk since the last call (the app, sync, an editor).
    if let Err(e) = v.rescan() {
        return Ok(Err(format!("cannot read the notebook: {e}")));
    }
    let read_only = matches!(
        name,
        "notebook_overview" | "list_notes" | "search_notes" | "read_note" | "note_links" | "find_results" | "find_label" | "find_citations" | "note_to_latex"
    );
    if read_only {
        return Ok(read(v, opts, name, args));
    }
    if !matches!(name, "create_note" | "edit_note" | "replace_note" | "export_latex" | "build_pdf") {
        return Ok(Err(format!("unknown tool \"{name}\"")));
    }
    if !opts.allow_edits {
        return Ok(Err("This server is read-only: the person did not allow changes. They can allow them by adding --allow-edits to the server's command.".into()));
    }
    if !edits {
        return Ok(Err(NO_ASKING.into()));
    }
    // Work out the change, ask, then make it.
    let plan = match plan_change(v, name, args) {
        Ok(p) => p,
        Err(e) => return Ok(Err(e)),
    };
    match ask.ask(&plan.question)? {
        Answer::No => return Ok(Err("The person said no: nothing was changed.".into())),
        Answer::Cancelled => return Ok(Err("The call was cancelled: nothing was changed.".into())),
        Answer::Yes => {}
        // Only a person's own --allow-edits-without-asking stands for a yes.
        Answer::CannotAsk if opts.edits_without_asking => {}
        Answer::CannotAsk => return Ok(Err(NO_ASKING.into())),
    }
    Ok(apply(v, opts, plan))
}

const NO_ASKING: &str = "Nothing was changed: this AI app cannot show the server's question (MCP elicitation), and the person allowed changes only when asked. They can start the server with --allow-edits-without-asking to let this app's own tool approval decide.";

fn read(v: &Vault, opts: &Options, name: &str, args: &Value) -> Out {
    match name {
        "notebook_overview" => {
            let mut entries = v.entries();
            entries.retain(|e| inside(v, &e.path));
            let notes = entries.iter().filter(|e| e.kind == EntryKind::File && vpath::is_markdown(&e.path)).count();
            let tmd = entries.iter().filter(|e| e.kind == EntryKind::File && vpath::is_texmark(&e.path)).count();
            let folders: Vec<&str> =
                entries.iter().filter(|e| e.kind == EntryKind::Dir && !e.path.contains('/')).map(|e| e.path.as_str()).collect();
            // Tags of the notes really in the notebook only, most used first.
            let mut counts: BTreeMap<String, usize> = BTreeMap::new();
            for e in entries.iter().filter(|e| e.kind == EntryKind::File && vpath::is_markdown(&e.path)) {
                for t in v.note_info(&e.path).map(|i| i.tags).unwrap_or_default() {
                    *counts.entry(t).or_default() += 1;
                }
            }
            let mut counts: Vec<(String, usize)> = counts.into_iter().collect();
            counts.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(&b.0)));
            let tags: Vec<Value> = counts.into_iter().take(50).map(|(tag, n)| json!({"tag": tag, "notes": n})).collect();
            let bibs: Vec<String> = bibs(v).into_iter().map(|(p, e)| format!("{p} ({} entries)", e.len())).collect();
            Ok(pretty(&json!({
                "folder": opts.root.display().to_string(),
                "notes": notes,
                "texmarkNotes": tmd,
                "topFolders": folders,
                "tags": tags,
                "bibFiles": bibs,
                "changesAllowed": opts.allow_edits,
            })))
        }
        "list_notes" => {
            let folder = arg(args, "folder").map(|f| f.trim_matches('/').to_string()).filter(|f| !f.is_empty());
            let (offset, limit) = (num(args, "offset", 0), num(args, "limit", 200).max(1));
            let mut all: Vec<_> = v
                .entries()
                .into_iter()
                .filter(|e| e.kind == EntryKind::File && vpath::is_markdown(&e.path))
                .filter(|e| folder.as_deref().is_none_or(|f| vpath::is_inside(&e.path, f)))
                .filter(|e| inside(v, &e.path))
                .collect();
            all.sort_by(|a, b| a.path.cmp(&b.path));
            let total = all.len();
            let page: Vec<Value> = all
                .into_iter()
                .skip(offset)
                .take(limit)
                .map(|e| json!({"path": e.path, "title": title_of(v, &e.path), "modified": e.mtime, "bytes": e.size}))
                .collect();
            Ok(pretty(&json!({"total": total, "offset": offset, "notes": page})))
        }
        "search_notes" => {
            let q = req(args, "query")?;
            let limit = num(args, "limit", 20).max(1);
            let hits = v.search(q, limit.saturating_mul(4).max(100));
            let out: Vec<Value> = hits
                .into_iter()
                .filter(|h| inside(v, &h.path))
                .take(limit)
                .map(|h| {
                    let lines: Vec<Value> = h
                        .snippets
                        .iter()
                        .map(|s| json!({"line": s.line + 1, "text": s.segments.iter().map(|x| x.text.as_str()).collect::<String>()}))
                        .collect();
                    json!({"path": h.path, "title": title_of(v, &h.path), "matches": lines})
                })
                .collect();
            if out.is_empty() {
                return Ok(format!("No notes match {q:?}."));
            }
            Ok(pretty(&json!(out)))
        }
        "read_note" => {
            let path = note_path(v, req(args, "path")?)?;
            let note = v.read_note(&path).map_err(err)?;
            let lines: Vec<&str> = note.content.split('\n').collect();
            let start = num(args, "start_line", 1).max(1);
            let max = num(args, "max_lines", 2000).max(1);
            let end = (start - 1 + max).min(lines.len());
            let text = if start > lines.len() { String::new() } else { lines[start - 1..end].join("\n") };
            let more = if end < lines.len() { format!("\n(more: lines {}–{} not shown; read on with start_line {})", end + 1, lines.len(), end + 1) } else { String::new() };
            Ok(format!(
                "path: {path}\nhash: {}\nlines: {}{}\n---\n{text}{more}",
                note.hash,
                lines.len(),
                if start > 1 || end < lines.len() { format!(" (showing {start}–{end})") } else { String::new() }
            ))
        }
        "note_links" => {
            let path = note_path(v, req(args, "path")?)?;
            let headings: Vec<Value> = v
                .note_info(&path)
                .map(|i| i.headings.into_iter().map(|h| json!({"level": h.level, "text": h.text, "line": h.line + 1})).collect())
                .unwrap_or_default();
            let out: Vec<Value> = v
                .outgoing(&path)
                .into_iter()
                .map(|l| {
                    let note = l.resolved.filter(|r| inside(v, r));
                    json!({"target": l.target, "note": note, "line": l.line + 1, "embed": l.embed})
                })
                .collect();
            let back: Vec<Value> = v
                .backlinks(&path)
                .into_iter()
                .filter(|b| inside(v, &b.source))
                .map(|b| json!({"from": b.source, "lines": b.items.into_iter().map(|i| json!({"line": i.line + 1, "text": i.context})).collect::<Vec<_>>()}))
                .collect();
            Ok(pretty(&json!({"path": path, "headings": headings, "linksTo": out, "linkedFrom": back})))
        }
        "find_results" => {
            let only = match arg(args, "path") {
                Some(p) => Some(note_path(v, p)?),
                None => None,
            };
            let kind = match arg(args, "kind").map(str::trim).filter(|k| !k.is_empty()) {
                Some(k) => Some(scan::kind_of(&k.to_lowercase()).ok_or_else(|| format!("unknown kind \"{k}\""))?),
                None => None,
            };
            let words: Vec<String> = arg(args, "query").unwrap_or("").split_whitespace().map(cairn_core::search::fold).collect();
            let limit = num(args, "limit", 50).max(1);
            let mut found = Vec::new();
            let mut total = 0;
            for (path, content) in notes(v) {
                if only.as_ref().is_some_and(|o| o != &path) {
                    continue;
                }
                for r in structure(&path, &content).results {
                    if kind.is_some_and(|k| k != r.kind) {
                        continue;
                    }
                    let hay = cairn_core::search::fold(&format!("{} {} {}", r.title.as_deref().unwrap_or(""), r.label.as_deref().unwrap_or(""), r.text));
                    if !words.iter().all(|w| hay.contains(w.as_str())) {
                        continue;
                    }
                    total += 1;
                    if found.len() < limit {
                        found.push(json!({
                            "path": path,
                            "kind": scan::kind_name(&r.kind),
                            "title": r.title,
                            "label": r.label,
                            "lines": format!("{}–{}", r.line, r.end_line),
                            "text": cut(&r.text, SNIPPET),
                        }));
                    }
                }
            }
            if found.is_empty() {
                return Ok("No theorem-like blocks match.".into());
            }
            Ok(pretty(&json!({"total": total, "results": found})))
        }
        "find_label" => {
            let key = req(args, "key")?.trim().trim_start_matches('@');
            let mut defs = Vec::new();
            let mut uses = Vec::new();
            for (path, content) in notes(v) {
                let st = structure(&path, &content);
                for l in st.labels.iter().filter(|l| l.key == key) {
                    let block = st.results.iter().find(|r| r.label.as_deref() == Some(key));
                    defs.push(json!({
                        "path": path,
                        "line": l.line,
                        "names": l.of,
                        "context": l.context,
                        "title": block.and_then(|b| b.title.clone()),
                        "text": block.map(|b| cut(&b.text, SNIPPET)),
                    }));
                }
                for m in st.refs.iter().filter(|m| m.key == key) {
                    uses.push(json!({"path": path, "line": m.line, "context": m.context}));
                }
            }
            if defs.is_empty() && uses.is_empty() {
                return Ok(format!("No label \"{key}\" and no references to it."));
            }
            Ok(pretty(&json!({"key": key, "definedAt": defs, "referencedAt": uses})))
        }
        "find_citations" => {
            let bibs = bibs(v);
            let in_bib = |k: &str| bibs.iter().find_map(|(p, es)| es.iter().find(|e| e.key == k).map(|e| (p.clone(), e.clone())));
            if let Some(key) = arg(args, "key").map(|k| k.trim().trim_start_matches('@')) {
                let mut cited = Vec::new();
                for (path, content) in notes(v) {
                    for m in structure(&path, &content).cites.into_iter().filter(|m| m.key == key) {
                        cited.push(json!({"path": path, "line": m.line, "context": m.context}));
                    }
                }
                let entry = in_bib(key).map(|(p, e)| json!({"file": p, "line": e.line, "type": e.kind, "entry": cut(&e.text, SNIPPET * 2)}));
                if entry.is_none() && cited.is_empty() {
                    return Ok(format!("\"{key}\" is in no .bib file of the notebook and no note cites it."));
                }
                return Ok(pretty(&json!({"key": key, "bib": entry, "citedAt": cited})));
            }
            if let Some(p) = arg(args, "path") {
                let path = note_path(v, p)?;
                let content = v.read_note(&path).map_err(err)?.content;
                let mut keys: BTreeMap<String, Vec<usize>> = BTreeMap::new();
                for m in structure(&path, &content).cites {
                    keys.entry(m.key).or_default().push(m.line);
                }
                let out: Vec<Value> = keys
                    .into_iter()
                    .map(|(k, lines)| json!({"key": k, "lines": lines, "inBib": in_bib(&k).map(|(p, _)| p)}))
                    .collect();
                return Ok(pretty(&json!({"path": path, "citations": out})));
            }
            let mut keys: BTreeMap<String, (usize, BTreeSet<String>)> = BTreeMap::new();
            for (path, content) in notes(v) {
                for m in structure(&path, &content).cites {
                    let e = keys.entry(m.key).or_default();
                    e.0 += 1;
                    e.1.insert(path.clone());
                }
            }
            let out: Vec<Value> = keys
                .into_iter()
                .take(500)
                .map(|(k, (count, ps))| json!({"key": k, "times": count, "notes": ps, "inBib": in_bib(&k).is_some()}))
                .collect();
            if out.is_empty() {
                return Ok("No note cites anything.".into());
            }
            Ok(pretty(&json!(out)))
        }
        "note_to_latex" => {
            let path = note_path(v, req(args, "path")?)?;
            let content = v.read_note(&path).map_err(err)?.content;
            crate::latex::to_latex(&content)
        }
        _ => Err(format!("unknown tool \"{name}\"")),
    }
}

/// A change worked out, waiting for the person's yes.
struct Plan {
    question: String,
    change: Change,
}

enum Change {
    Create { path: String, content: String },
    Write { path: String, content: String, hash: String },
    /// The note's text and hash as the person was asked about them.
    Export { path: String, content: String, hash: String },
    Build { path: String, content: String, hash: String },
}

fn preview(s: &str) -> String {
    let one = s.trim();
    let one = if one.lines().count() > 8 { format!("{}\n…", one.lines().take(8).collect::<Vec<_>>().join("\n")) } else { one.to_string() };
    cut(&one, 600)
}

fn plan_change(v: &Vault, name: &str, args: &Value) -> Result<Plan, String> {
    match name {
        "create_note" => {
            let path = vpath::normalize(req(args, "path")?.trim().trim_start_matches('/')).map_err(err)?;
            if !vpath::is_markdown(&path) {
                return Err(format!("{path}: a note's name ends in .tmd (TeXmark) or .md"));
            }
            if vpath::is_hidden(&path) {
                return Err(format!("{path}: hidden files and folders are not notes"));
            }
            if v.index().entry(&path).is_some() {
                return Err(format!("{path} already exists: edit_note or replace_note changes it"));
            }
            if !inside(v, &path) {
                return Err(format!("{path} leads outside the notebook"));
            }
            let content = req(args, "content")?.to_string();
            Ok(Plan {
                question: format!("Let the AI app create the note \"{path}\" in your notebook?\n\n{}", preview(&content)),
                change: Change::Create { path, content },
            })
        }
        "edit_note" => {
            let path = note_path(v, req(args, "path")?)?;
            let note = v.read_note(&path).map_err(err)?;
            if req(args, "expected_hash")? != note.hash {
                return Err(format!("{path} changed since it was read: read it again, then retry"));
            }
            let old = req(args, "old_text")?;
            let new = req(args, "new_text")?;
            if old.is_empty() {
                return Err("old_text is empty: give the exact text to replace".into());
            }
            // The note may have Windows line ends; the AI app's text has \n.
            let crlf = note.content.contains("\r\n");
            let (old_n, new_n) = if crlf && !old.contains("\r\n") { (old.replace('\n', "\r\n"), new.replace('\n', "\r\n")) } else { (old.to_string(), new.to_string()) };
            let count = note.content.matches(old_n.as_str()).count();
            if count == 0 {
                return Err(format!("old_text is not in {path}: read_note shows its text"));
            }
            if count > 1 {
                return Err(format!("old_text appears {count} times in {path}: add the lines around it so it appears once"));
            }
            let content = note.content.replacen(old_n.as_str(), &new_n, 1);
            Ok(Plan {
                question: format!("Let the AI app edit \"{path}\"?\n\nReplace:\n{}\n\nWith:\n{}", preview(old), preview(new)),
                change: Change::Write { path, content, hash: note.hash },
            })
        }
        "replace_note" => {
            let path = note_path(v, req(args, "path")?)?;
            let note = v.read_note(&path).map_err(err)?;
            let hash = req(args, "expected_hash")?;
            if hash != note.hash {
                return Err(format!("{path} changed since it was read: read it again, then retry"));
            }
            let content = req(args, "content")?.to_string();
            let (was, now) = (note.content.split('\n').count(), content.split('\n').count());
            Ok(Plan {
                question: format!("Let the AI app replace the whole text of \"{path}\" ({was} lines now, {now} after)?\n\n{}", preview(&content)),
                change: Change::Write { path, content, hash: note.hash },
            })
        }
        "export_latex" => {
            let path = note_path(v, req(args, "path")?)?;
            let note = v.read_note(&path).map_err(err)?;
            Ok(Plan {
                question: format!("Let the AI app export \"{path}\" to LaTeX? The .tex goes next to the note."),
                change: Change::Export { path, content: note.content, hash: note.hash },
            })
        }
        "build_pdf" => {
            let path = note_path(v, req(args, "path")?)?;
            let note = v.read_note(&path).map_err(err)?;
            Ok(Plan {
                question: format!("Let the AI app build the PDF of \"{path}\" with LaTeX on this computer? The PDF goes next to the note."),
                change: Change::Build { path, content: note.content, hash: note.hash },
            })
        }
        _ => Err(format!("unknown tool \"{name}\"")),
    }
}

/// Refuses when the note is no longer the revision the person was asked about.
fn unchanged(v: &Vault, path: &str, hash: &str) -> Result<(), String> {
    v.rescan().map_err(err)?;
    if v.read_note(path).map_err(err)?.hash != hash {
        return Err(format!("{path} changed while you were asked, so nothing was made: try again"));
    }
    Ok(())
}

fn apply(v: &Vault, opts: &Options, plan: Plan) -> Out {
    let ledger = opts.data_dir.join(texmark_out::LEDGER_FILE);
    match plan.change {
        Change::Create { path, content } => {
            if !inside(v, &path) {
                return Err(format!("{path} leads outside the notebook"));
            }
            let r = v.create_note(&path, &content).map_err(err)?;
            Ok(format!("Created {path}.\nhash: {}", r.hash))
        }
        Change::Write { path, content, hash } => {
            if !inside(v, &path) {
                return Err(format!("{path} leads outside the notebook"));
            }
            let r = v.write_note(&path, &content, Some(&hash)).map_err(err)?;
            Ok(format!("Saved {path}.\nhash: {}", r.hash))
        }
        Change::Export { path, content, hash } => {
            unchanged(v, &path, &hash)?;
            let latex = crate::latex::to_latex(&content)?;
            let (to, _) = texmark_out::export_latex(v, &ledger, &path, &latex).map_err(err)?;
            Ok(format!("Exported {path} to {to}."))
        }
        Change::Build { path, content, hash } => {
            unchanged(v, &path, &hash)?;
            let latex = crate::latex::to_latex(&content)?;
            let built = texmark_out::build_pdf(v, &opts.cache_dir, &path, &latex).map_err(err)?;
            let Some(pdf) = built.pdf else {
                return Err(format!("LaTeX could not build {path}. The end of its log:\n{}", built.log));
            };
            // LaTeX takes a while: the PDF must still be of the note as it is.
            unchanged(v, &path, &hash)?;
            let (to, _) = texmark_out::write_output(v, &ledger, &path, "pdf", &pdf).map_err(err)?;
            Ok(format!("Built {to}."))
        }
    }
}
