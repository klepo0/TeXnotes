import { mount } from "svelte";
import "./app.css";
import "katex/dist/katex.min.css";
import "./markdown.css";
import "./texmark.css";
import "./latex.css";
import App from "./App.svelte";

// The web version (vite build --mode web): service worker and storage.
if (import.meta.env.VITE_TEXNOTES_WEB === "1") void import("./web/register");

const app = mount(App, { target: document.getElementById("app")! });

export default app;
