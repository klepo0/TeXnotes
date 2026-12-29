import { mount } from "svelte";
import "./app.css";
import "katex/dist/katex.min.css";
import "./markdown.css";
import "./texmark.css";
import "./latex.css";
import App from "./App.svelte";

const app = mount(App, { target: document.getElementById("app")! });

export default app;
