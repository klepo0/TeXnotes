//! A note as a LaTeX document, with the same texmark.js that the app's
//! Export to LaTeX uses (app/src/lib/texmark/vendor/texmark.mjs), run in an
//! embedded JavaScript engine (QuickJS), so the result is the app's.

use rquickjs::{Context, Function, Object, Runtime};

const TEXMARK: &str = include_str!("../../../app/src/lib/texmark/vendor/texmark.mjs");

/// texmark.js as a script: without the module's `export` line.
fn script() -> String {
    TEXMARK
        .lines()
        .filter(|l| !l.starts_with("export default"))
        .collect::<Vec<_>>()
        .join("\n")
        + "\nmodule.exports;"
}

/// The note `src` (TeXmark) as a complete LaTeX document.
pub fn to_latex(src: &str) -> Result<String, String> {
    let rt = Runtime::new().map_err(|e| e.to_string())?;
    // texmark.js is small; a runaway conversion stops here instead of
    // taking the computer's memory.
    rt.set_memory_limit(256 << 20);
    let cx = Context::full(&rt).map_err(|e| e.to_string())?;
    cx.with(|cx| {
        let tm: Object = cx.eval(script()).map_err(|e| format!("texmark.js: {e}"))?;
        let f: Function = tm.get("toLatex").map_err(|e| e.to_string())?;
        f.call::<_, String>((src,)).map_err(|e| {
            let msg = cx.catch().as_exception().and_then(|x| x.message()).unwrap_or_default();
            if msg.is_empty() { e.to_string() } else { msg }
        })
    })
}

#[cfg(test)]
mod tests {
    #[test]
    fn converts_like_the_app() {
        let tex = super::to_latex("---\ntitle: Notes\n---\n# Intro\n\n::: theorem [Main] {#thm:main}\n$x^2 \\ge 0$.\n:::\n\nBy @thm:main.\n").unwrap();
        assert!(tex.contains("\\documentclass"), "{tex}");
        assert!(tex.contains("\\begin{theorem}[Main]"), "{tex}");
        assert!(tex.contains("\\cref{thm:main}"), "{tex}");
        assert!(tex.contains("\\end{document}"));
    }
}
