import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = path.resolve(__dirname, "..");
const SCANNED_DIRS = ["app", "components", "lib"];
const EXTENSIONS = new Set([".ts", ".tsx", ".css", ".js", ".jsx", ".mjs"]);
// globals.css is the single place allowed to mention radius: it forces every radius to 0.
const ALLOWED = new Set([path.join("app", "globals.css")]);

function listFiles(dir: string): string[] {
  const abs = path.join(ROOT, dir);
  let entries: string[];
  try {
    entries = readdirSync(abs);
  } catch {
    return [];
  }
  return entries.flatMap((name) => {
    const rel = path.join(dir, name);
    if (statSync(path.join(ROOT, rel)).isDirectory()) return listFiles(rel);
    return EXTENSIONS.has(path.extname(name)) ? [rel] : [];
  });
}

describe("design rules", () => {
  it("never uses rounded corners", () => {
    const offenders: string[] = [];
    for (const file of SCANNED_DIRS.flatMap(listFiles)) {
      if (ALLOWED.has(file)) continue;
      const lines = readFileSync(path.join(ROOT, file), "utf8").split("\n");
      lines.forEach((line, i) => {
        if (/\brounded(-[\w[\]./]+)?\b|border-?radius/i.test(line)) {
          offenders.push(`${file}:${i + 1}: ${line.trim()}`);
        }
      });
    }
    expect(offenders).toEqual([]);
  });
});
