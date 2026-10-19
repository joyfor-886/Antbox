import fs from "node:fs";
import postcss from "postcss";

const files = [
  "prototype-v17/glass17.css",
  "prototype-v17/themes.css",
  "prototype-v17/refinements.css",
  "prototype-v17/file-views3.css",
  "prototype-v17/file-grid.css",
  "prototype-v17/print.css",
];

function prefixOne(raw) {
  let s = raw.trim();
  if (!s) return s;
  if (s === ":root" || s === "html" || s === "body") return ".v17-scope";
  s = s.replace(/^html(?=\[|\.|:|\s|$)/, ".v17-scope");
  s = s.replace(/^body(?=\[|\.|:|\s|$)/, ".v17-scope");
  s = s.replace(/^:root(?=\[|\.|:|\s|$)/, ".v17-scope");
  if (!s.startsWith(".v17-scope")) s = `.v17-scope ${s}`;
  return s;
}

const root = postcss.root();
for (const file of files) {
  const css = fs.readFileSync(file, "utf8");
  const parsed = postcss.parse(css, { from: file });
  parsed.walkRules((rule) => {
    if (rule.parent && rule.parent.type === "atrule" && /keyframes$/.test(rule.parent.name || "")) return;
    rule.selector = rule.selector
      .split(",")
      .map((part) => prefixOne(part))
      .join(", ");
  });
  root.append(parsed.nodes);
}
const output = `/* Generated from web/prototype-v17; do not hand-edit. */\n@layer v17 {\n${root.toString()}\n}\n`;
fs.writeFileSync("src/styles/v17.css", output);
console.log("wrote src/styles/v17.css", output.length);
