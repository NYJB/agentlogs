// End-to-end check: run the parser on every fixtures/**/*.jsonl and compare with its .expected.json
// (written by tools/make_fixture.py). Exact match required. Artifact: parser/e2e_result.json.
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join, relative, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { parse, report } from "../src/index.ts";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..", "..");
const fixtures = join(root, "fixtures");

function walk(d: string): string[] {
  return readdirSync(d, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? walk(join(d, e.name)) : e.name.endsWith(".jsonl") ? [join(d, e.name)] : []);
}

const CHECK = ["naive", "dedup", "token_count_naive", "token_count_dedup"];

// Minimal JSON Schema check (type, required, properties, additionalProperties, enum, minimum):
// enough for docs/expected.schema.json without a validator dependency.
const schema = JSON.parse(readFileSync(join(root, "docs", "expected.schema.json"), "utf8"));
function validate(v: any, s: any, path: string, errs: string[]): void {
  const types = [s.type ?? []].flat();
  const t = Array.isArray(v) ? "array" : v === null ? "null" : Number.isInteger(v) ? "integer" : typeof v;
  if (types.length && !types.includes(t) && !(t === "integer" && types.includes("number"))) {
    errs.push(`${path}: type ${t}, schema wants ${types.join("|")}`); return;
  }
  if (s.enum && !s.enum.includes(v)) errs.push(`${path}: ${JSON.stringify(v)} not in enum`);
  if (s.minimum !== undefined && typeof v === "number" && v < s.minimum) errs.push(`${path}: below ${s.minimum}`);
  if (t !== "object") return;
  for (const k of s.required ?? []) if (!(k in v)) errs.push(`${path}: missing ${k}`);
  for (const [k, x] of Object.entries(v)) {
    const sub = s.properties?.[k] ?? s.additionalProperties;
    if (sub === false) errs.push(`${path}: unexpected key ${k}`);
    else if (sub && typeof sub === "object") validate(x, sub.$ref ? schema.$defs[sub.$ref.split("/").pop()] : sub, `${path}.${k}`, errs);
  }
}
const results: { fixture: string; ok: boolean; mismatches: string[] }[] = [];
for (const f of walk(fixtures).sort()) {
  const exp = JSON.parse(readFileSync(f.replace(/\.jsonl$/, ".expected.json"), "utf8"));
  const got = report(exp.agent, readFileSync(f, "utf8")) as Record<string, any>;
  const mismatches: string[] = [];
  validate(exp, schema, "expected", mismatches);
  const recs = parse(exp.agent, readFileSync(f, "utf8"));
  if ("is_sidechain" in exp && recs.some((r) => r.is_sidechain !== exp.is_sidechain))
    mismatches.push(`is_sidechain: expected ${exp.is_sidechain} on every record`);
  if ("parent_session" in exp && recs.some((r) => (r.parent_session_id !== null) !== exp.parent_session))
    mismatches.push(`parent_session_id: expected ${exp.parent_session ? "set" : "null"} on every record`);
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
