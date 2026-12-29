// The plugin page's own script (plugin_page.rs). The app sends
// { type: "page", html, css, script, theme } once; later { type: "theme" },
// and { type: "update", html } when the page was drawn again: the HTML is
// swapped, the scroll position kept, and a "pageupdate" event fired on
// document for the plugin's script. Runs before the plugin's script, which
// comes as a script element.
"use strict";
(() => {
  const app = window.parent;
  let shown = false;
  const send = (m) => app.postMessage(m, "*");
  // data-theme for the plugin's stylesheet; color-scheme for the scrollbar and form controls.
  const setTheme = (t) => {
    const theme = t === "dark" ? "dark" : "light";
    document.documentElement.dataset.theme = theme;
    document.documentElement.style.colorScheme = theme;
  };
  addEventListener("message", (e) => {
    if (e.source !== app) return;
    const m = e.data || {};
    if (m.type === "theme") setTheme(m.theme);
    if (m.type === "update" && shown) {
      const page = document.querySelector(".plugin-page");
      const y = scrollY;
      page.innerHTML = String(m.html || "");
      scrollTo(scrollX, y);
      document.dispatchEvent(new Event("pageupdate"));
    }
    if (m.type !== "page" || shown) return;
    shown = true;
    setTheme(m.theme);
    const style = document.createElement("style");
    style.textContent = String(m.css || "");
    document.head.append(style);
    const page = document.createElement("div");
    page.className = "plugin-page";
    page.innerHTML = String(m.html || "");
    document.body.prepend(page);
    if (m.script) {
      const s = document.createElement("script");
      s.textContent = String(m.script);
      document.body.append(s);
    }
    send({ type: "shown" });
  });
  // Links: a place on this page scrolls here; anything else is the app's to open (or not).
  document.addEventListener("click", (e) => {
    const a = e.target instanceof Element ? e.target.closest("a[href]") : null;
    if (!a) return;
    e.preventDefault();
    const href = a.getAttribute("href") || "";
    if (href.startsWith("#")) {
      const id = decodeURIComponent(href.slice(1));
      const el = id && document.getElementById(id);
      if (el) el.scrollIntoView({ block: "center" });
    } else send({ type: "open-url", href });
  });
  // The app's keys (quick switcher, palette, closing a tab) work while the page has the focus.
  addEventListener("keydown", (e) => {
    if (!(e.ctrlKey || e.metaKey || e.altKey || e.key === "Escape" || /^F\d+$/.test(e.key))) return;
    send({ type: "key", key: e.key, code: e.code, ctrlKey: e.ctrlKey, metaKey: e.metaKey, altKey: e.altKey, shiftKey: e.shiftKey });
  });
  send({ type: "ready" });
})();
