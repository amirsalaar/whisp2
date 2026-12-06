import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

const SRC_DIR = new URL("../src", import.meta.url).pathname;

function walk(dir) {
  const out = [];
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    const stat = statSync(full);
    if (stat.isDirectory()) {
      out.push(...walk(full));
    } else {
      out.push(full);
    }
  }
  return out;
}

function stripCssComments(css) {
  return css.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, " "));
}

function lineAt(source, index) {
  return source.slice(0, index).split("\n").length;
}

const violations = [];

for (const file of walk(SRC_DIR)) {
  const rel = relative(new URL("..", import.meta.url).pathname, file);
  const raw = readFileSync(file, "utf8");

  if (file.endsWith(".css")) {
    const css = stripCssComments(raw);

    // 1. Disallow `transition: all`
    for (const match of css.matchAll(/\btransition\s*:[^;]*\ball\b/g)) {
      violations.push(
        `${rel}:${lineAt(css, match.index)} — Avoid "transition: all"; specify exact GPU-composited properties (DESIGN.md › Motion).`,
      );
    }

    // 2. Disallow layout-property transitions (`width` / `height`)
    for (const match of css.matchAll(
      /\btransition(?:-property)?\s*:[^;]*\b(width|height)\b/g,
    )) {
      violations.push(
        `${rel}:${lineAt(css, match.index)} — Avoid transitioning layout property "${match[1]}"; animate transform/opacity/clip-path instead (DESIGN.md › Motion).`,
      );
    }

    // 3. Cap backdrop-filter blur below 20px
    for (const match of css.matchAll(
      /backdrop-filter\s*:[^;]*blur\(\s*(\d+(?:\.\d+)?)px\s*\)/g,
    )) {
      const px = Number.parseFloat(match[1]);
      if (px >= 20) {
        violations.push(
          `${rel}:${lineAt(css, match.index)} — backdrop-filter blur(${px}px) must stay under 20px for WKWebView performance (DESIGN.md › Motion).`,
        );
      }
    }
  }

  if (file.endsWith(".tsx")) {
    // 4. Enforce @base-ui/react instead of hand-rolled ARIA widgets
    for (const match of raw.matchAll(
      /\brole\s*=\s*["'](listbox|radiogroup|switch|dialog)["']/g,
    )) {
      violations.push(
        `${rel}:${lineAt(raw, match.index)} — Hand-rolled role="${match[1]}" detected; use @base-ui/react primitives instead (DESIGN.md › Interaction).`,
      );
    }
  }
}

if (violations.length > 0) {
  console.error("UI design rule violations found:\n");
  for (const v of violations) console.error(`  ✗ ${v}`);
  console.error(`\n${violations.length} violation(s). See DESIGN.md.`);
  process.exit(1);
}

console.log("UI design rules passed (0 violations).");
