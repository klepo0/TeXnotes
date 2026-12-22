// Copies texmark.js from a checkout of klepo0/texmark into the app as an ES
// module: node scripts/vendor-texmark.mjs ../../texmark
import { readFileSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join } from "node:path";

const repo = process.argv[2];
if (!repo) {
  console.error("Usage: node scripts/vendor-texmark.mjs <path to a klepo0/texmark checkout>");
  process.exit(1);
}
const src = readFileSync(join(repo, "texmark.js"), "utf8");
let commit = "unknown";
try {
  commit = execFileSync("git", ["-C", repo, "rev-parse", "--short", "HEAD"], { encoding: "utf8" }).trim();
} catch {}
const out = [
  `// Copied from klepo0/texmark (texmark.js, commit ${commit}) by scripts/vendor-texmark.mjs.`,
  "// Do not edit here: change texmark.js in that repository and copy it again.",
  "const module = { exports: {} };",
  src.trimEnd(),
  "",
  "export default module.exports;",
  "",
].join("\n");
writeFileSync(new URL("../src/lib/texmark/vendor/texmark.mjs", import.meta.url), out);
console.log(`Copied texmark.js ${commit}`);
