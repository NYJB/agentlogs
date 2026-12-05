#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { basename } from "node:path";
import { report, usage, zeroedTop, type Totals } from "./index.ts";
import { compare } from "./compare.ts";
import { doctor } from "./doctor.ts";
import { audit } from "./audit.ts";
import { repro } from "./repro.ts";
import { diff } from "./diff.ts";
import { logFiles, parseLenient, readText, type LogAgent } from "./logs.ts";

const HELP = `usagebench: token-usage QA for AI coding agent logs (Claude Code, Codex, antigravity-cli)
No network code; read-only (only \`audit --fix --yes\` writes, and keeps a backup).
Log directories are found automatically (~/.claude/projects, ~/.codex/sessions; CLAUDE_CONFIG_DIR / CODEX_HOME override).

usage:
  usagebench --version | -v                 package version
  usagebench doctor                         how much a naive tracker would overcount on your logs
  usagebench audit [--fix [--yes]]          plaintext secrets in your logs (masked; --fix redacts, dry run without --yes)
  usagebench audit --latest [--quiet]       same, only the most recently modified session file (for a Stop hook;
                                           --quiet: silent when clean, one stderr line per secret type otherwise)
  usagebench repro [--latest|--session <id>] [--agent claude|codex] [--tracker <name>] [--out <dir>] [--max-kb 50]
                                           anonymized minimal repro + expected.json + issue.md
  usagebench diff [--days 7]                installed trackers vs usagebench on a temp copy of your recent logs
  usagebench compare [--ccusage <cmd>] [--tokscale <cmd>] [--splitrail <bin>]
                                           trackers vs the bundled fixtures (scorecard)
  usagebench <claude|codex> [file.jsonl]    naive and deduplicated totals (all local logs when no file is given)
  usagebench agy <transcript.jsonl>         same for an antigravity-cli transcript

compare, diff and repro --tracker run the trackers you have (ccusage, tokscale, splitrail); they may go online.`;

const [cmd, ...rest] = process.argv.slice(2);
const commands: Record<string, (a: string[]) => number> = { compare, doctor: () => doctor(), audit, repro, diff };
// `--version` / `-v` anywhere: the package version (package.json sits one level above both src/ and dist/).
if ([cmd, ...rest].some((a) => a === "--version" || a === "-v")) {
  console.log(JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version); process.exit(0);
}
if (!cmd || cmd === "--help" || cmd === "-h" || cmd === "help") { console.log(HELP); process.exit(cmd ? 0 : 2); }
// `<cmd> --help` / `-h` prints help before any command code runs (no log scan, no file access).
if (rest.includes("--help") || rest.includes("-h")) { console.log(HELP); process.exit(0); }
if (commands[cmd]) process.exit(commands[cmd](rest));

const file = rest[0];
try {
  if (file) {
    console.log(JSON.stringify(report(cmd, readFileSync(file, "utf8"), { sourceFile: basename(file) }), null, 1));
  } else if (cmd === "claude" || cmd === "codex") {
    // All local logs of this agent; per file for Codex, (sessionId, message.id) across files for Claude.
    // Claude: running naive sum + last non-zeroed tokens per key (same result as usage(), without keeping every record)
    const agent = cmd as LogAgent, last = new Map<string, Totals>();
    const cNaive: Totals = { input: 0, output: 0, cache_write: 0, cache_read: 0, reasoning: 0 };
    const sum = (ts: Totals[]) => ts.reduce((a, t) => { for (const k of Object.keys(a) as (keyof Totals)[]) a[k] += t[k]; return a; },
      { input: 0, output: 0, cache_write: 0, cache_read: 0, reasoning: 0 } as Totals);
    const naive: Totals[] = [], dedup: Totals[] = [], tcn: Totals[] = [], tcd: Totals[] = [];
    let files = 0;
    for (const f of logFiles(agent)) {
      const text = readText(f);
      if (text === null) continue;
      files++;
      const { records } = parseLenient(agent, text);
      if (agent === "claude") for (const r of records) {
        for (const k of Object.keys(cNaive) as (keyof Totals)[]) cNaive[k] += r.tokens[k] ?? 0;
        if (!zeroedTop(r.tokens)) last.set(JSON.stringify([r.session_id, r.message_id]), { ...r.tokens } as Totals);
      }
      else {
        naive.push(usage(agent, records, { dedup: false })); dedup.push(usage(agent, records));
        tcn.push(usage(agent, records, { dedup: false, source: "token_count" }));
        tcd.push(usage(agent, records, { source: "token_count" }));
      }
    }
    const res: Record<string, unknown> = { agent, files };
    if (agent === "claude") Object.assign(res, { naive: cNaive, dedup: sum([...last.values()]) });
    else Object.assign(res, { naive: sum(naive), dedup: sum(dedup), token_count_naive: sum(tcn), token_count_dedup: sum(tcd) });
    console.log(JSON.stringify(res, null, 1));
  } else {
    console.error(cmd === "agy" ? "usagebench agy needs a transcript file" : `unknown command "${cmd}"\n\n${HELP}`);
    process.exit(2);
  }
} catch (e) {
  console.error(String((e as Error).message ?? e));
  process.exit(1);
}
