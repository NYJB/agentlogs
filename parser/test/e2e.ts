// End-to-end check: run the parser on every fixtures/**/*.jsonl and compare with its .expected.json
// (written by tools/make_fixture.py). Exact match required. Artifact: parser/e2e_result.json.
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join, relative, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { report } from "../src/index.ts";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..", "..");
const fixtures = join(root, "fixtures");

function walk(d: string): string[] {
  return readdirSync(d, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? walk(join(d, e.name)) : e.name.endsWith(".jsonl") ? [join(d, e.name)] : []);
}

const CHECK = ["naive", "dedup", "token_count_naive", "token_count_dedup"];
const results: { fixture: string; ok: boolean; mismatches: string[] }[] = [];
for (const f of walk(fixtures).sort()) {
  const exp = JSON.parse(readFileSync(f.replace(/\.jsonl$/, ".expected.json"), "utf8"));
  const got = report(exp.agent, readFileSync(f, "utf8")) as Record<string, any>;
  const mismatches: string[] = [];
  for (const k of CHECK) {
    if (!(k in exp)) continue;
    for (const [field, v] of Object.entries(exp[k])) {
      if (got[k]?.[field] !== v) mismatches.push(`${k}.${field}: expected ${v}, got ${got[k]?.[field]}`);
    }
  }
  const rel = relative(fixtures, f).replaceAll("\\", "/");
  results.push({ fixture: rel, ok: mismatches.length === 0, mismatches });
  console.log(`${mismatches.length ? "FAIL" : "PASS"} ${rel}${mismatches.length ? "\n  " + mismatches.join("\n  ") : ""}`);
}
const failed = results.filter((r) => !r.ok).length;
writeFileSync(join(here, "..", "e2e_result.json"),
  JSON.stringify({ fixtures: results.length, failed, results }, null, 1) + "\n");
console.log(`${results.length} fixtures, ${failed} failed`);
process.exit(failed || results.length === 0 ? 1 : 0);
