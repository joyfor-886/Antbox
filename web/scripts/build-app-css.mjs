import fs from "node:fs";
import postcss from "postcss";

const files = [
  "prototype/glass.css",
  "prototype/themes.css",
  "prototype/refinements.css",
  "prototype/file-views3.css",
  "prototype/file-grid.css",
  "prototype/print.css",
];

function prefixOne(raw) {
  let s = raw.trim();
  if (!s) return s;
  if (s === ":root" || s === "html" || s === "body") return ".ab-scope";
  s = s.replace(/^html(?=\[|\.|:|\s|$)/, ".ab-scope");
  s = s.replace(/^body(?=\[|\.|:|\s|$)/, ".ab-scope");
  s = s.replace(/^:root(?=\[|\.|:|\s|$)/, ".ab-scope");
  if (!s.startsWith(".ab-scope")) s = `.ab-scope ${s}`;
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
const output = `/* Generated from web/prototype; do not hand-edit. */\n@layer app {\n${root.toString()}\n}\n`;
fs.writeFileSync("src/styles/app.css", output);
console.log("wrote src/styles/app.css", output.length);
