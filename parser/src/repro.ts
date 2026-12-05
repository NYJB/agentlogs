// `usagebench repro [--session <id>|--latest] [--agent claude|codex] [--tracker <name>] [--out <dir>] [--max-kb 50]`
// Turns one local session into a small anonymized repro (same rules as tools/make_fixture.py; exit 3 when a secret,
// path or e-mail would survive), with expected totals and a ready-to-paste issue text.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { logFiles, readText, LOG_AGENTS, type LogAgent, type LogFile } from "./logs.ts";
import { anonymize, expectedFor, Refused } from "./anon.ts";
import { delta, expectedInToolTerms, homeEnv, installedTrackers, place } from "./compare.ts";

// Lines that matter for usage totals; everything else (prompts, tool output) is dropped before anonymizing.
function relevant(agent: LogAgent, objs: any[]): any[] {
  if (agent === "claude") return objs.filter((o) => o?.type === "assistant" && o.message?.usage);
  let meta = false;
  return objs.filter((o) => {
    if (o?.type === "session_meta") { if (meta) return true; meta = true; return true; }
    if (o?.type === "turn_context" || o?.type === "token_usage_record") return true;
    if (o?.type === "compacted") { if (o.payload) delete o.payload.replacement_history; return true; }
    return o?.payload?.type === "token_count";
  });
}

// Keep a prefix of the relevant lines that fits in maxBytes, never splitting one Claude message's lines.
function trim(agent: LogAgent, lines: string[], objs: any[], maxBytes: number): number {
  let size = 0, cut = 0;
  for (let i = 0; i < lines.length; i++) {
    size += Buffer.byteLength(lines[i]) + 1;
    const sameMsg = agent === "claude" && i + 1 < objs.length && objs[i + 1].message?.id === objs[i].message?.id;
    if (size > maxBytes && cut > 0) break;
    if (!sameMsg) cut = i + 1;
  }
  return cut || lines.length;
}

export function repro(args: string[]): number {
  const opt = (k: string) => (args.includes(k) ? args[args.indexOf(k) + 1] : undefined);
  const want = opt("--agent") as LogAgent | undefined, sid = opt("--session"), tracker = opt("--tracker");
  const maxKb = Number(opt("--max-kb") ?? 50);
  if (!Number.isFinite(maxKb) || maxKb <= 0) { console.error("--max-kb must be a number > 0"); return 2; }
  const maxBytes = maxKb * 1024;
  if (want && !LOG_AGENTS.includes(want)) { console.error("--agent must be claude or codex"); return 2; }
  const cands: (LogFile & { agent: LogAgent })[] = (want ? [want] : LOG_AGENTS)
    .flatMap((a) => logFiles(a).map((f) => ({ ...f, agent: a })))
    .filter((f) => !sid || f.rel.includes(sid))
    .sort((a, b) => b.mtimeMs - a.mtimeMs);
  const f = cands[0];
  if (!f) { console.error(sid ? `no log file name contains "${sid}"` : "no agent logs found (see `usagebench doctor`)"); return 2; }
  const text = readText(f);
  if (text === null) { console.error("log file is unreadable or above the size cap"); return 2; }

  const objs: any[] = [];
  for (const l of text.split(/\r?\n/)) { if (l.trim()) try { objs.push(JSON.parse(l)); } catch { /* invalid line */ } }
  const rel = relevant(f.agent, objs);
  if (!rel.length) { console.error("the session has no usage lines"); return 2; }
  let lines: string[];
  try {
    lines = anonymize(rel);
  } catch (e) {
    if (e instanceof Refused) { console.error(`REFUSED ${e.message} (a secret, path or e-mail would survive; nothing written)`); return 3; }
    throw e;
  }
  const full = expectedFor(f.agent, lines.join("\n") + "\n") as any;
  const keep = trim(f.agent, lines, rel, maxBytes);
  const outText = lines.slice(0, keep).join("\n") + "\n";
  const exp = expectedFor(f.agent, outText) as any;
  const version = rel.map((o) => o.version ?? o.payload?.cli_version).find((v) => typeof v === "string") ?? "unknown";

  const dir = resolve(opt("--out") ?? `usagebench-repro-${f.agent}`);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "repro.jsonl"), outText, "utf8");
  writeFileSync(join(dir, "expected.json"), JSON.stringify(exp, null, 1) + "\n", "utf8");

  let trackerLine = "";
  if (tracker) {
    const t = installedTrackers(args, tracker)[tracker];
    if (!t) trackerLine = `${tracker}: not found on PATH (pass --${tracker} <command>)`;
    else {
      const home = join(mkdtempSync(join(tmpdir(), "usagebench_repro_")), "home");
      try {
        place(f.agent, join(dir, "repro.jsonl"), home);
        const e = expectedInToolTerms(f.agent, exp);
        let r: string;
        try { r = delta(t.fn(f.agent, homeEnv(home)), e); } catch (x) { r = `error: ${(x as Error).message}`; }
        trackerLine = `${t.ver.startsWith(tracker) ? t.ver : tracker + " " + t.ver}: ${r}`;
      } finally { rmSync(join(home, ".."), { recursive: true, force: true }); }
    }
  }
  const key = f.agent === "claude" ? "dedup" : "token_count_dedup";
  const row = (o: any) => ["input", "output", "cache_write", "cache_read", "reasoning"].map((k) => o?.[k] ?? 0).join(" / ");
  const issue = [
    `### Token totals differ on a ${f.agent === "claude" ? "Claude Code" : "Codex"} ${version} session`,
    "",
    `- Agent: ${f.agent === "claude" ? "Claude Code" : "Codex CLI"} ${version}`,
    tracker ? `- Tracker: ${trackerLine}` : "- Tracker: (name and version)",
    `- Repro: attached \`repro.jsonl\` (${lines.slice(0, keep).length} lines, anonymized with usagebench; usage lines only)`,
    "",
    `Expected totals (input / output / cache_write / cache_read / reasoning, from \`expected.json\` \`${key}\`):`,
    "",
    `    ${row(exp[key])}`,
    "",
    f.agent === "codex" ? "Codex `input` includes cached input; trackers that report uncached input should show input - cache_read.\n" : "",
    "Reported by the tracker: (paste here)",
    "",
    "Generated by `usagebench repro` (https://github.com/logwright/usagebench).",
  ].join("\n");
  writeFileSync(join(dir, "issue.md"), issue + "\n", "utf8");
  console.log(`wrote ${dir}: repro.jsonl (${Buffer.byteLength(outText)} bytes, ${keep}/${lines.length} usage lines), expected.json, issue.md`);
  if (keep < lines.length) console.log(`trimmed to fit --max-kb; full-session ${key} output was ${full[key]?.output}, repro has ${exp[key]?.output}`);
  if (trackerLine) console.log(trackerLine);
  return 0;
}
