//! `plugin-page://` protocol: the empty page that a renderer plugin's page is
//! drawn in (see app/src/lib/components/PluginFrame.svelte).
//!
//! A plugin's page can come with a script of the plugin's (TeXglass lays out
//! its diagrams with one), so it never runs in the app's own page: it runs in
//! an `<iframe sandbox="allow-scripts">` loaded from here. The sandbox gives
//! the frame an origin of its own, so it cannot reach the app's page, its
//! storage or Tauri's IPC (whose scripts and key Tauri puts in the main frame
//! only), and this page's Content-Security-Policy, sent as a header and as a
//! meta tag, lets it load nothing from the network: no fetch, no WebSocket,
//! no form, no frame, no script file, and images and fonts only from data:
//! and the notebook (vault://). The app's own CSP lets frames load only this
//! page (frame-src), and the navigation guard lets nothing else in.
//!
//! URLs are `plugin-page://localhost/` on Linux and macOS and
//! `http://plugin-page.localhost/` on Windows and Android.

use tauri::http::{Request, Response, StatusCode, header};
use tauri::{UriSchemeContext, Wry};

pub const SCHEME: &str = "plugin-page";

pub const CSP: &str = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; \
img-src data: blob: vault: http://vault.localhost; font-src data:; connect-src 'none'; frame-src 'none'; \
form-action 'none'; base-uri 'none'";

/// The page: it waits for the app to send the plugin's page (sanitized HTML,
/// stylesheet, script) and draws it. Clicks on links and the keys the app
/// listens for go back to the app.
pub fn page() -> String {
    format!(
        r#"<!doctype html>
<html>
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="{CSP}">
<meta name="referrer" content="no-referrer">
</head>
<body>
<script>
{SHELL}
</script>
</body>
</html>
"#
    )
}

const SHELL: &str = include_str!("plugin_page.js");

pub fn handle(_ctx: UriSchemeContext<'_, Wry>, req: Request<Vec<u8>>) -> Response<Vec<u8>> {
    // One page only: anything else (a plugin's script navigating the frame) gets nothing.
    if req.uri().path() != "/" {
        return Response::builder()
            .status(StatusCode::NOT_FOUND)
            .body(Vec::new())
            .unwrap();
    }
    Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, "text/html; charset=utf-8")
        .header(header::CONTENT_SECURITY_POLICY, CSP)
        .header(header::CACHE_CONTROL, "no-store")
        .header("X-Content-Type-Options", "nosniff")
        .body(page().into_bytes())
        .unwrap()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_page_loads_nothing_from_the_network() {
        for d in [
            "default-src 'none'",
            "connect-src 'none'",
            "frame-src 'none'",
            "form-action 'none'",
            "base-uri 'none'",
        ] {
            assert!(CSP.contains(d), "{d}");
        }
        for word in ["https:", "http:", "*", "'unsafe-eval'"] {
            // http://vault.localhost is the notebook's own images on Windows and Android.
            let rest = CSP.replace("http://vault.localhost", "");
            assert!(!rest.contains(word), "{word} in {CSP}");
        }
        assert!(page().contains(CSP));
        assert!(!SHELL.contains("</script"));
    }
}
