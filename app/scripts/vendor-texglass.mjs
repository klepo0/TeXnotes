// Copies the LaTeX-to-HTML converter of TeXglass into the app as an ES
// module: node scripts/vendor-texglass.mjs ../../TeXglass
//
// Only the version at MIT_COMMIT is copied. It is the last commit of
// klepo0/TeXglass under the MIT License: from the next one (#37) TeXglass is
// PolyForm Noncommercial, which TeXnotes (MIT) cannot include. The script
// checks the licence at that commit before it copies anything.
import { writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";

const MIT_COMMIT = "296a191";
const repo = process.argv[2];
if (!repo) {
  console.error("Usage: node scripts/vendor-texglass.mjs <path to a klepo0/TeXglass checkout>");
  process.exit(1);
}
const show = (file) => execFileSync("git", ["-C", repo, "show", `${MIT_COMMIT}:${file}`], { encoding: "utf8" });
const license = show("LICENSE");
if (!license.startsWith("MIT License")) {
  console.error(`TeXglass ${MIT_COMMIT} is not under the MIT License: not copied.`);
  process.exit(1);
}
const src = show("src/texglass.js");
const out = [
  `// Copied from klepo0/TeXglass (src/texglass.js, commit ${MIT_COMMIT}, MIT License) by scripts/vendor-texglass.mjs.`,
  "// Later TeXglass versions are PolyForm Noncommercial, not MIT: never copy them here.",
  "//",
  ...license.trimEnd().split("\n").map((l) => (l ? `// ${l}` : "//")),
  "const module = { exports: {} };",
  src.trimEnd(),
  "",
  "export default module.exports;",
  "",
].join("\n");
writeFileSync(new URL("../src/lib/latex/vendor/texglass.mjs", import.meta.url), out);
console.log(`Copied TeXglass converter ${MIT_COMMIT}`);
