//! Text merging and conflict copy names, as Cairn's sync engine had them.

use std::collections::HashMap;

use cairn_core::path as vpath;

/// A side with more edits than this is not merged (the diff would take too
/// long), so the two versions are kept apart.
const MERGE_MAX_EDITS: usize = 20_000;

/// Longest conflict copy name in bytes: below the file system limit by
/// room for the counter `Vault::unique_path` adds when the name is taken
/// (" 2") and for the temp file `StdFs::write` names after the target
/// (".<name>.cairn-tmp-<pid>", up to 19 bytes more), so that every device
/// can write the copy.
const CONFLICT_NAME_MAX: usize = vpath::NAME_MAX - 32;
/// Longest device name part of a conflict copy name, in bytes.
const CONFLICT_DEVICE_MAX: usize = 64;
/// Longest extension a conflict copy keeps, in bytes. Longer text after the
/// last dot, as in "Mr. <a long title>", is part of the name.
const CONFLICT_EXT_MAX: usize = 32;

/// Base name and extension of a conflict copy of `path`:
/// "<stem> (conflict <stamp> <device>)". The device name is cleaned of
/// characters that some file systems or links refuse, and the stem is
/// shortened (on a char boundary) to keep the name within
/// [`CONFLICT_NAME_MAX`]. The tag is at most 92 bytes and the extension 33
/// with its dot, so at least 98 bytes are left for the stem.
pub(crate) fn conflict_name(path: &str, stamp: &str, device: &str) -> (String, String) {
    let name = vpath::file_name(path);
    let ext = if vpath::extension(path).is_some() { name.rsplit('.').next().unwrap() } else { "" };
    let (stem, ext) = if ext.len() > CONFLICT_EXT_MAX { (name, "") } else { (vpath::stem(path), ext) };
    let device = vpath::sanitize_name_part(device);
    let device = vpath::truncate(device.trim(), CONFLICT_DEVICE_MAX).trim_end();
    let tag = if device.is_empty() { format!(" (conflict {stamp})") } else { format!(" (conflict {stamp} {device})") };
    let dot_ext = if ext.is_empty() { 0 } else { ext.len() + 1 };
    let room = CONFLICT_NAME_MAX.saturating_sub(tag.len() + dot_ext);
    (format!("{}{tag}", vpath::truncate(stem, room)), ext.to_string())
}

/// Whether a file is text that sync merges line by line.
pub(crate) fn is_mergeable(path: &str) -> bool {
    vpath::is_markdown(path) || matches!(vpath::extension(path).as_deref(), Some("txt" | "tex" | "bib" | "sty" | "cls"))
}

/// Three-way merge of two versions of a note; None for a conflict, or for
/// a side with too many edits to diff quickly (`MERGE_MAX_EDITS`).
pub fn merge_text(base: &str, ours: &str, theirs: &str) -> Option<String> {
    if theirs == base {
        return Some(ours.to_string());
    }
    if ours == base {
        return Some(theirs.to_string());
    }
    if edits_at_least(base, ours) > MERGE_MAX_EDITS || edits_at_least(base, theirs) > MERGE_MAX_EDITS {
        return None;
    }
    diffy::merge(base, ours, theirs).ok()
}

/// At least how many lines a diff from `base` to `side` adds or removes,
/// as far as the cost of the diff goes: lines between the common start and
/// end that one has more often than the other. Lines only added or only
/// removed there cost next to nothing, so they count as none. (A reordering
/// is not counted.)
fn edits_at_least(base: &str, side: &str) -> usize {
    let a: Vec<&str> = base.split_inclusive('\n').collect();
    let b: Vec<&str> = side.split_inclusive('\n').collect();
    let start = a.iter().zip(&b).take_while(|(x, y)| x == y).count();
    let end = a[start..].iter().rev().zip(b[start..].iter().rev()).take_while(|(x, y)| x == y).count();
    let (a, b) = (&a[start..a.len() - end], &b[start..b.len() - end]);
    if a.is_empty() || b.is_empty() {
        return 0;
    }
    let mut count: HashMap<&str, isize> = HashMap::new();
    for l in a {
        *count.entry(l).or_default() += 1;
    }
    for l in b {
        *count.entry(l).or_default() -= 1;
    }
    count.values().map(|c| c.unsigned_abs()).sum()
}

/// "YYYY-MM-DD HHMM" in UTC, for conflict copy names.
pub(crate) fn stamp(secs: i64) -> String {
    let days = secs.div_euclid(86_400);
    let rem = secs.rem_euclid(86_400);
    // Howard Hinnant's days-to-civil algorithm.
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = if m <= 2 { y + 1 } else { y };
    format!("{y:04}-{m:02}-{d:02} {:02}{:02}", rem / 3600, (rem % 3600) / 60)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn large_rewrites_are_not_merged() {
        assert_eq!(edits_at_least("a\nb\nc\nd\n", "a\nx\ny\nd\n"), 4);
        assert_eq!(edits_at_least("a\nb\n", "a\nnew\nb\n"), 0);
        let lines = |n: usize, line: &dyn Fn(usize) -> String| (0..n).map(line).collect::<String>();
        let base = lines(20_000, &|i| format!("base line {i}\n"));
        let crlf = lines(20_000, &|i| format!("base line {i}\r\n"));
        let theirs = lines(20_000, &|i| format!("theirs line {i}\n"));
        assert_eq!(merge_text(&base, &crlf, &theirs), None);
        // one side unchanged: the other side, however much it changed
        assert_eq!(merge_text(&base, &crlf, &base).as_deref(), Some(crlf.as_str()));
        assert_eq!(merge_text(&base, &base, &theirs).as_deref(), Some(theirs.as_str()));
        // many lines added on one side, one edited on the other: quick to
        // diff, so merged
        let pasted = format!("{base}{}", lines(30_000, &|i| format!("pasted {i}\n")));
        let edited = base.replacen("base line 5\n", "edited\n", 1);
        assert_eq!(merge_text(&base, &pasted, &edited), Some(pasted.replacen("base line 5\n", "edited\n", 1)));
    }

    #[test]
    fn stamps() {
        assert_eq!(stamp(0), "1970-01-01 0000");
        assert_eq!(stamp(1_790_985_600 + 3_600 * 15 + 60 * 30), "2026-10-03 1530");
        assert_eq!(stamp(951_782_400), "2000-02-29 0000");
    }

    #[test]
    fn conflict_names() {
        let at = "2026-10-03 1530";
        let n = |path: &str, device: &str| conflict_name(path, at, device);
        assert_eq!(n("a/n.md", "phone"), ("n (conflict 2026-10-03 1530 phone)".into(), "md".into()));
        assert_eq!(n("Makefile", "phone").1, "");
        assert_eq!(n("x.tar.GZ", "phone"), ("x.tar (conflict 2026-10-03 1530 phone)".into(), "GZ".into()));
        // characters some file systems or links refuse are replaced
        assert_eq!(n("n.md", "Sam's Pixel? [old]").0, "n (conflict 2026-10-03 1530 Sam's Pixel- -old-)");
        assert_eq!(n("n.md", "  ").0, "n (conflict 2026-10-03 1530)");
        // long names are shortened on a char boundary (this note's name is
        // 228 bytes, its conflict copy would be 261 unshortened)
        let long = format!("{}.md", "日本語".repeat(25));
        for device in ["phone", &"d".repeat(300), &"機".repeat(100)] {
            let (base, ext) = n(&long, device);
            let name = format!("{base}.{ext}");
            assert!(name.len() <= CONFLICT_NAME_MAX, "{} bytes: {name}", name.len());
            assert!(base.starts_with("日本語日本語") && base.contains(" (conflict 2026-10-03 1530 "), "{base}");
            assert!(cairn_core::path::validate_name(&name).is_ok(), "{name}");
        }
        // long text after the last dot is not an extension: it is shortened
        // with the rest of the name
        let tail = format!("x.{}", "a".repeat(200));
        for path in [format!("Mr. {}", "a".repeat(215)), tail.clone(), format!("{tail}.md")] {
            for device in ["phone", &"d".repeat(300)] {
                let (base, ext) = n(&path, device);
                let name = if ext.is_empty() { base.clone() } else { format!("{base}.{ext}") };
                assert!(name.len() <= CONFLICT_NAME_MAX, "{} bytes: {name}", name.len());
                assert!(base.starts_with(&path[..2]), "{base}");
                assert!(cairn_core::path::validate_name(&name).is_ok(), "{name}");
            }
        }
        assert_eq!(n(&format!("x.{}", "a".repeat(32)), "phone").1, "a".repeat(32));
        assert_eq!(n(&format!("x.{}", "a".repeat(33)), "phone").1, "");
    }
}
