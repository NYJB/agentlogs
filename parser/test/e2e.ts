// End-to-end check: run the parser on every fixtures/**/*.jsonl and compare with its .expected.json
// (written by tools/make_fixture.py). Exact match required. Artifact: parser/e2e_result.json.
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, relative, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { parse, report } from "../src/index.ts";
import { expectedFor } from "../src/anon.ts";
import { sensitive } from "../src/secrets.ts";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..", "..");
const fixtures = join(root, "fixtures");

function walk(d: string): string[] {
  return readdirSync(d, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? walk(join(d, e.name)) : e.name.endsWith(".jsonl") ? [join(d, e.name)] : []);
}

// `node test/e2e.ts --stub <ccusage|tokscale> ...` stands in for that tool in the `compare` check below: it reads
// the log `compare` placed under CLAUDE_CONFIG_DIR / CODEX_HOME, runs the parser and prints the tool's JSON shape.
// STUB_SKEW=1 adds one output token, to check that a mismatch is caught; STUB_EMPTY=1 prints JSON without totals.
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
  if (process.env.STUB_EMPTY === "1") { console.log(tool === "ccusage" ? '{"totals":{}}' : '{"entries":[]}'); process.exit(0); }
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
// `usagebench compare` end to end with the stub tools: every fixture must match, and a skewed tool must fail.
const cli = join(here, "..", "src", "cli.ts");
const stub = (t: string) => `"${process.execPath}" "${join(here, "e2e.ts")}" --stub ${t}`;
// a `.original` + `.continued` pair is one compared case (both logs in one home, expected = their sum)
const nCompared = new Set(walk(fixtures).filter((f) => /[\\/](claude|codex)[\\/]/.test(f))
  .map((f) => f.replace(/\.(original|continued)\.jsonl$/, ".jsonl"))).size;
for (const [skew, empty] of [["0", "0"], ["1", "0"], ["0", "1"]]) {
  const r = spawnSync(process.execPath, [cli, "compare", "--ccusage", stub("ccusage"), "--tokscale", stub("tokscale")],
    { encoding: "utf8", windowsHide: true, env: { ...process.env, STUB_SKEW: skew, STUB_EMPTY: empty } });
  const card = r.stdout.slice(r.stdout.indexOf("scorecard"));
  const want = skew === "0" && empty === "0" ? { status: 0, line: `: ${nCompared}/${nCompared}` } : { status: 1, line: `: 0/${nCompared}` };
  const ok = r.status === want.status && card.split("\n").filter((l) => l.endsWith(want.line)).length === 2
    && (empty === "0" || r.stdout.includes("no totals reported"));
  const name = `compare (stub tools, ${empty === "1" ? "empty totals" : "skew " + skew})`;
  results.push({ fixture: name, ok, mismatches: ok ? [] : [`exit ${r.status}, ${card || r.stderr}`] });
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${ok ? "" : "\n  exit " + r.status + "\n  " + (card || r.stderr)}`);
}

// Local-log commands against a temp home holding the fixtures (doctor, audit, audit --fix, repro, totals).
const check = (name: string, ok: boolean, detail: string) => {
  results.push({ fixture: name, ok, mismatches: ok ? [] : [detail] });
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${ok ? "" : "\n  " + detail}`);
};
const home = mkdtempSync(join(tmpdir(), "usagebench_e2e_"));
try {
  const proj = join(home, ".claude", "projects", "p"), sess = join(home, ".codex", "sessions", "2026", "01", "01");
  mkdirSync(proj, { recursive: true }); mkdirSync(sess, { recursive: true });
  const claudeFx = walk(join(fixtures, "claude")), codexFx = walk(join(fixtures, "codex"));
  // anonymized fixtures reuse fake session ids; make them distinct so totals across files simply add up
  claudeFx.forEach((f, i) => writeFileSync(join(proj, basename(f)),
    readFileSync(f, "utf8").replace(/"sessionId":\s*"/g, `$&f${i}-`)));
  // the same compact_boundary uuid in a second (continued) file must count once
  const cb = claudeFx.flatMap((f) => readFileSync(f, "utf8").split(/\r?\n/)).find((l) => l.includes('"compact_boundary"'));
  if (cb) writeFileSync(join(proj, "continued_dup.jsonl"), cb + "\n");
  codexFx.forEach((f, i) => copyFileSync(f, join(sess, `rollout-${i}.jsonl`)));
  const env = { ...process.env, HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: "", CODEX_HOME: "" };
  delete env.CLAUDE_CONFIG_DIR; delete env.CODEX_HOME;
  const cli2 = (...a: string[]) => spawnSync(process.execPath, [cli, ...a], { encoding: "utf8", windowsHide: true, env, cwd: home });

  // expected numbers straight from the .expected.json files (Claude session ids differ per fixture, so dedup adds up)
  const exp = (f: string) => JSON.parse(readFileSync(f.replace(/\.jsonl$/, ".expected.json"), "utf8"));
  const cN = claudeFx.reduce((s, f) => s + exp(f).naive.output, 0), cD = claudeFx.reduce((s, f) => s + exp(f).dedup.output, 0);
  const xN = codexFx.reduce((s, f) => s + exp(f).token_count_naive.output, 0), xD = codexFx.reduce((s, f) => s + exp(f).token_count_dedup.output, 0);
  // `<cmd> --help` / `-h`: help text, exit 0, under 1 s, and the command itself never runs (no writes).
  for (const c of ["doctor", "audit", "repro", "diff", "compare", "claude", "codex", "agy"]) for (const flag of ["--help", "-h"]) {
    const extra = c === "audit" ? ["--fix", "--yes"] : c === "repro" ? ["--out", "rp_help"] : [];
    const t0 = Date.now(), h = cli2(c, ...extra, flag), ms = Date.now() - t0;
    check(`${c} ${flag} prints help`, h.status === 0 && h.stdout.startsWith("usagebench:") && ms < 1000
      && !existsSync(join(home, "rp_help")), `exit ${h.status}, ${ms} ms\n${h.stdout.slice(0, 200)}${h.stderr}`);
  }
  const ver = JSON.parse(readFileSync(join(here, "..", "package.json"), "utf8")).version;
  for (const a of [["--version"], ["-v"], ["doctor", "--version"], ["audit", "-v"]]) {
    const v = cli2(...a);
    check(`${a.join(" ")} prints ${ver}`, v.status === 0 && v.stdout.trim() === ver, `exit ${v.status}
${v.stdout}${v.stderr}`);
  }
  const d = cli2("doctor");
  const verdict = `overstate Claude Code output by ${(cN / cD).toFixed(2)}x and Codex output by ${(xN / xD).toFixed(2)}x`;
  check("doctor (temp home)", d.status === 0 && d.stdout.includes(verdict) && d.stdout.includes(`files scanned: ${claudeFx.length + (cb ? 1 : 0)}`)
    && d.stdout.includes("usage.iterations[0] non-zero: 2 (see anthropics/claude-code#95555)")
    && /effort per turn .*: high 0\.0%, medium 100\.0%, low 0\.0%/.test(d.stdout) && /compactions: 1 \(unique boundary uuids\); tokens dropped .*: 222,162/.test(d.stdout)
    && !d.stdout.includes(proj) && !/WARNING|NOTE/.test(d.stdout), `exit ${d.status}; want "${verdict}"\n${d.stdout}${d.stderr}`);
  // transcript retention: settings.json is only read; 0 -> WARNING, unset + files 25+ days old -> NOTE with the count
  const settings = join(home, ".claude", "settings.json"), aged = join(proj, basename(claudeFx[0]));
  writeFileSync(settings, JSON.stringify({ cleanupPeriodDays: 0 }));
  const d0 = cli2("doctor");
  rmSync(settings);
  const t0 = new Date(Date.now() - 26 * 86400_000);
  utimesSync(aged, t0, t0);
  const d1 = cli2("doctor");
  writeFileSync(settings, JSON.stringify({ cleanupPeriodDays: 3650 }));
  const d2 = cli2("doctor");
  rmSync(settings);
  check("doctor cleanupPeriodDays warning/note", /WARNING: settings.json sets cleanupPeriodDays to 0/.test(d0.stdout)
    && /NOTE: cleanupPeriodDays is not set \(default 30\): 1 transcript file/.test(d1.stdout) && !/WARNING|NOTE/.test(d2.stdout),
    `${d0.stdout}\n${d1.stdout}\n${d2.stdout}`);

  const tot = cli2("claude");
  const tj = tot.status === 0 ? JSON.parse(tot.stdout) : {};
  check("claude totals over auto-detected logs", tj.dedup?.output === cD && tj.naive?.output === cN, `got ${tot.stdout}${tot.stderr}`);

  const r = cli2("repro", "--agent", "codex", "--out", "rp");
  const rep = r.status === 0 ? readFileSync(join(home, "rp", "repro.jsonl"), "utf8") : "";
  const rexp = r.status === 0 ? JSON.parse(readFileSync(join(home, "rp", "expected.json"), "utf8")) : {};
  const rgot = rep ? report("codex", rep) as Record<string, any> : {};
  const rerr: string[] = [];
  validate(rexp, schema, "expected", rerr);
  check("repro (codex, anonymized, expected matches parser)", r.status === 0 && !sensitive(rep).length && !rerr.length
    && JSON.stringify(rgot.token_count_dedup) === JSON.stringify(rexp.token_count_dedup)
    && Buffer.byteLength(rep) <= 50 * 1024 + 2048 && existsSync(join(home, "rp", "issue.md")), `exit ${r.status} ${r.stderr} ${rerr}`);

  // diff: trackers (stub) run on a copy of the logs; the zeroed claude-code#95555 copies must not add reasoning
  const df = cli2("diff", "--days", "0", "--ccusage", stub("ccusage"));
  check("diff (stub tracker) matches on both agents", df.status === 0
    && df.stdout.split("\n").filter((l) => l.trim() === "ccusage: match").length === 2, `exit ${df.status}\n${df.stdout}${df.stderr}`);
  // bad numbers: message on stderr, exit 2, nothing written
  for (const a of [["diff", "--days", "abc"], ["diff", "--days", "-1"], ["repro", "--max-kb", "0"], ["repro", "--max-kb", "-5"], ["repro", "--max-kb", "x"]]) {
    const b = cli2(...a, "--out", "rp_bad");
    check(`${a.join(" ")} rejected`, b.status === 2 && /must be a number/.test(b.stderr) && !existsSync(join(home, "rp_bad")),
      `exit ${b.status}\n${b.stdout}${b.stderr}`);
  }

  // planted secrets: found, masked, then redacted in place by --fix --yes (file aged past the 10-minute guard)
  const fake = "sk-ant-api03-" + "Zq7".repeat(12), dbPw = 'Tr0ub\\4"dor9Kx';
  const sf = join(proj, "secret.jsonl");
  writeFileSync(sf, [JSON.stringify({ type: "user", message: { content: `key ${fake}` } }),
    JSON.stringify({ type: "user", message: { content: "abandon ".repeat(11) + "about" } }),
    JSON.stringify({ type: "user", message: { content: "AKIAIOSFODNN7EXAMPLE" } }),
    // DB password with a quote and a backslash: in the JSONL line they are the escapes \" and \\
    JSON.stringify({ type: "user", message: { content: `postgres://app:${dbPw}@db.internal:5432/app` } })].join("\n") + "\n");
  const a1 = cli2("audit");
  check("audit finds planted secrets, masked", a1.status === 1
    && /findings: 3 \(anthropic_key 1, bip39_seed_phrase 1, db_url_password 1\)/.test(a1.stdout)
    && !a1.stdout.includes(fake) && a1.stdout.includes("secret.jsonl:1"), `exit ${a1.status}\n${a1.stdout}`);
  const a2 = cli2("audit", "--fix");
  check("audit --fix without --yes writes nothing", readFileSync(sf, "utf8").includes(fake) && !existsSync(sf + ".usagebench.bak"), a2.stdout);
  // --latest --quiet (Stop hook): only the newest file (secret.jsonl), stdout empty, one masked stderr line per type, no path
  const tq = Date.now(), q1 = cli2("audit", "--latest", "--quiet"), qms = Date.now() - tq;
  check("audit --latest --quiet: newest file, one line per type, masked", q1.status === 1 && q1.stdout === ""
    && q1.stderr.trim().split("\n").length === 3 && /^usagebench audit: 1 anthropic_key in the latest claude session log/m.test(q1.stderr)
    && !q1.stderr.includes(fake) && !q1.stderr.includes("secret.jsonl") && qms < 5000, `exit ${q1.status}, ${qms} ms\n${q1.stdout}${q1.stderr}`);
  const lf = cli2("audit", "--latest", "--fix", "--yes");
  check("audit --latest --fix refused, nothing written", lf.status === 2 && readFileSync(sf, "utf8").includes(fake)
    && !existsSync(sf + ".usagebench.bak"), `exit ${lf.status}\n${lf.stdout}${lf.stderr}`);
  const old = new Date(Date.now() - 3600_000);
  utimesSync(sf, old, old);
  cli2("audit", "--fix", "--yes");
  const a3 = cli2("audit");
  const fixedText = readFileSync(sf, "utf8");
  check("audit --fix --yes redacts, keeps JSON valid and a backup", a3.status === 0 && !fixedText.includes(fake)
    && fixedText.trim().split("\n").every((l) => { try { JSON.parse(l); return true; } catch { return false; } })
    && readFileSync(sf + ".usagebench.bak", "utf8").includes(fake) && !fixedText.includes("Tr0ub")
    && fixedText.includes("[REDACTED:db_url_password]@db.internal"), `exit ${a3.status}\n${a3.stdout}\n${fixedText}`);
  const q2 = cli2("audit", "--latest", "--quiet");
  check("audit --latest --quiet silent when the newest file is clean", q2.status === 0 && q2.stdout === "" && q2.stderr === "",
    `exit ${q2.status}\n${q2.stdout}${q2.stderr}`);
} finally {
  rmSync(home, { recursive: true, force: true });
}

// unique_messages leaves out zeroed copies (claude-code#95555), as make_fixture.py does
for (const f of walk(join(fixtures, "claude")).filter((f) => f.includes("compaction-zeroed-usage"))) {
  const want = JSON.parse(readFileSync(f.replace(/\.jsonl$/, ".expected.json"), "utf8")).unique_messages;
  const got = expectedFor("claude", readFileSync(f, "utf8")).unique_messages;
  check(`anon expectedFor unique_messages ${basename(f)}`, got === want, `expected ${want}, got ${got}`);
}

// doctor counts sidechain rows/files and assistant messages with server tool blocks (a quoted mention in user text is not one)
const sc = mkdtempSync(join(tmpdir(), "usagebench_sc_"));
try {
  const sp = join(sc, ".claude", "projects", "p"), sub = join(sp, "s1", "subagents");
  mkdirSync(sub, { recursive: true });
  const u = { input_tokens: 1, output_tokens: 1, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 };
  const row = (o: object) => JSON.stringify({ sessionId: "s1", ...o });
  writeFileSync(join(sub, "agent-a.jsonl"), [row({ type: "assistant", isSidechain: true, message: { id: "m_a", usage: u, content: [] } }),
    row({ type: "user", isSidechain: true, message: { content: "hi" } })].join("\n") + "\n");
  writeFileSync(join(sub, "agent-b.jsonl"), row({ type: "user", isSidechain: false, message: { content: "x" } }) + "\n");
  writeFileSync(join(sp, "s1.jsonl"), [
    row({ type: "user", isSidechain: false, message: { content: '{"type":"server_tool_use"} "isSidechain":true' } }),
    row({ type: "assistant", isSidechain: false, message: { id: "m_w", usage: u, content: [{ type: "server_tool_use", name: "web_search", id: "t", input: {} }] } }),
    row({ type: "assistant", isSidechain: false, message: { id: "m_w", usage: u, content: [{ type: "web_search_tool_result", tool_use_id: "t", content: [] }] } }),
  ].join("\n") + "\n");
  const senv: NodeJS.ProcessEnv = { ...process.env, HOME: sc, USERPROFILE: sc };
  delete senv.CLAUDE_CONFIG_DIR; delete senv.CODEX_HOME;
  const sd = spawnSync(process.execPath, [cli, "doctor"], { encoding: "utf8", windowsHide: true, env: senv, cwd: sc });
  check("doctor sidechain and server tool counts", sd.status === 0
    && sd.stdout.includes("sidechain (subagent) rows: 2; files with isSidechain rows or under subagents/: 2")
    && sd.stdout.includes("(server_tool_use / web_search_tool_result): 1; on the Claude API web searches are billed per search"),
    `exit ${sd.status}\n${sd.stdout}${sd.stderr}`);
} finally {
  rmSync(sc, { recursive: true, force: true });
}

// audit --fix on a big log dir under a small heap: files are handled one at a time and streamed, never all in memory
const big = mkdtempSync(join(tmpdir(), "usagebench_big_"));
try {
  const bp = join(big, ".claude", "projects", "p");
  mkdirSync(bp, { recursive: true });
  const filler = JSON.stringify({ type: "user", message: { content: "lorem 1 ".repeat(250) } }) + "\n";
  const chunk = filler.repeat(Math.ceil((8 << 20) / filler.length));
  const bigKey = "sk-ant-api03-" + "Wb4".repeat(12);
  const nBig = 5, perFile = 3;  // 5 files x 24 MB, heap capped at 64 MB
  for (let i = 0; i < nBig; i++) {
    const bf = join(bp, `big${i}.jsonl`);
    writeFileSync(bf, JSON.stringify({ type: "user", message: { content: `key ${bigKey}` } }) + "\n");
    for (let j = 0; j < perFile; j++) writeFileSync(bf, chunk, { flag: "a" });
    const old = new Date(Date.now() - 3600_000);
    utimesSync(bf, old, old);
  }
  const benv: NodeJS.ProcessEnv = { ...process.env, HOME: big, USERPROFILE: big };
  delete benv.CLAUDE_CONFIG_DIR; delete benv.CODEX_HOME;
  const bx = spawnSync(process.execPath, ["--max-old-space-size=64", cli, "audit", "--fix", "--yes"],
    { encoding: "utf8", windowsHide: true, env: benv, cwd: big, maxBuffer: 16 << 20 });
  const clean = [...Array(nBig).keys()].every((i) => !readFileSync(join(bp, `big${i}.jsonl`), "utf8").includes(bigKey)
    && existsSync(join(bp, `big${i}.jsonl.usagebench.bak`)));
  check(`audit --fix --yes, ${nBig} x 24 MB files, 64 MB heap`, bx.status === 1
    && bx.stdout.includes(`redacted files: ${nBig}, failed or skipped: 0`) && clean,
    `exit ${bx.status}\n${bx.stdout.slice(-400)}${bx.stderr.slice(-400)}`);
} finally {
  rmSync(big, { recursive: true, force: true });
}

// The published package has no network code: no http/https/net/dns/tls imports and no fetch in dist/.
const dist = join(here, "..", "dist");
const netHits = existsSync(dist) ? readdirSync(dist).filter((f) => f.endsWith(".js")).filter((f) =>
  /from\s+["'](?:node:)?(?:https?|http2|net|dns|tls|dgram|undici)["']|require\(["'](?:node:)?(?:https?|http2|net|dns|tls|dgram)["']\)|\bfetch\s*\(|WebSocket|XMLHttpRequest/
    .test(readFileSync(join(dist, f), "utf8"))) : ["dist/ missing: run npm run build"];
check("dist has no network code", netHits.length === 0, netHits.join(", "));

const failed = results.filter((r) => !r.ok).length;
writeFileSync(join(here, "..", "e2e_result.json"),
  JSON.stringify({ fixtures: results.length, failed, results }, null, 1) + "\n");
console.log(`${results.length} checks, ${failed} failed`);
process.exit(failed || results.length === 0 ? 1 : 0);
