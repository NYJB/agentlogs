// End-to-end check: run the parser on every fixtures/**/*.jsonl and compare with its .expected.json
// (written by tools/make_fixture.py). Exact match required. Artifact: parser/e2e_result.json.
import { spawnSync } from "node:child_process";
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

// `node test/e2e.ts --stub <ccusage|tokscale> ...` stands in for that tool in the `compare` check below: it reads
// the log `compare` placed under CLAUDE_CONFIG_DIR / CODEX_HOME, runs the parser and prints the tool's JSON shape.
// STUB_SKEW=1 adds one output token, to check that a mismatch is caught.
if (process.argv[2] === "--stub") {
  const tool = process.argv[3], rest = process.argv.slice(4);
  if (rest.includes("--version")) { console.log(`${tool}-stub`); process.exit(0); }
  const agent = rest.includes("codex") ? "codex" : "claude";
  const base = agent === "claude" ? process.env.CLAUDE_CONFIG_DIR! : process.env.CODEX_HOME!;
  const r = report(agent, walk(base).map((f) => readFileSync(f, "utf8")).join("")) as Record<string, any>;
  const t = { ...(agent === "claude" ? r.dedup : r.token_count_dedup) };
  if (agent === "codex") t.input -= t.cache_read;  // both tools report uncached input
  t.output += Number(process.env.STUB_SKEW ?? 0);
  console.log("notice line before the JSON");
  console.log(JSON.stringify(tool === "ccusage"
    ? { totals: { inputTokens: t.input, outputTokens: t.output, cacheCreationTokens: t.cache_write,
        cacheReadTokens: t.cache_read, reasoningOutputTokens: t.reasoning } }
    : { totalInput: t.input, totalOutput: t.output - (agent === "codex" ? t.reasoning : 0),
        totalCacheWrite: t.cache_write, totalCacheRead: t.cache_read, entries: [{ reasoning: t.reasoning }] }));
  process.exit(0);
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
// `agentlogs compare` end to end with the stub tools: every fixture must match, and a skewed tool must fail.
const cli = join(here, "..", "src", "cli.ts");
const stub = (t: string) => `"${process.execPath}" "${join(here, "e2e.ts")}" --stub ${t}`;
const nCompared = walk(fixtures).filter((f) => /[\\/](claude|codex)[\\/]/.test(f)).length;
for (const skew of ["0", "1"]) {
  const r = spawnSync(process.execPath, [cli, "compare", "--ccusage", stub("ccusage"), "--tokscale", stub("tokscale")],
    { encoding: "utf8", windowsHide: true, env: { ...process.env, STUB_SKEW: skew } });
  const card = r.stdout.slice(r.stdout.indexOf("scorecard"));
  const want = skew === "0" ? { status: 0, line: `: ${nCompared}/${nCompared}` } : { status: 1, line: `: 0/${nCompared}` };
  const ok = r.status === want.status && card.split("\n").filter((l) => l.endsWith(want.line)).length === 2;
  const name = `compare (stub tools, skew ${skew})`;
  results.push({ fixture: name, ok, mismatches: ok ? [] : [`exit ${r.status}, ${card || r.stderr}`] });
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${ok ? "" : "\n  exit " + r.status + "\n  " + (card || r.stderr)}`);
}

const failed = results.filter((r) => !r.ok).length;
writeFileSync(join(here, "..", "e2e_result.json"),
  JSON.stringify({ fixtures: results.length, failed, results }, null, 1) + "\n");
console.log(`${results.length} checks, ${failed} failed`);
process.exit(failed || results.length === 0 ? 1 : 0);
