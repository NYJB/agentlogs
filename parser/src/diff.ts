// `usagebench diff [--days 7] [--ccusage <cmd>] [--tokscale <cmd>] [--splitrail <bin>]`
// Runs the installed trackers on a temporary copy of your own recent logs and compares their totals with usagebench's.
// Your log directories are only read; trackers see the copy (HOME, CLAUDE_CONFIG_DIR, CODEX_HOME point to it).
import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { logFiles, parseLenient, readText, MAX_FILE_BYTES, LOG_AGENTS, type LogAgent } from "./logs.ts";
import { usage, zeroedTop, type Totals, type UsageRecord } from "./index.ts";
import { delta, expectedInToolTerms, homeEnv, installedTrackers } from "./compare.ts";

const F = ["input", "output", "cache_write", "cache_read", "reasoning"] as const;

export function diff(args: string[]): number {
  const opt = (k: string) => (args.includes(k) ? args[args.indexOf(k) + 1] : undefined);
  const days = Number(opt("--days") ?? 7);
  if (!Number.isFinite(days) || days < 0) { console.error("--days must be a number >= 0 (0 = any time)"); return 2; }
  const since = days > 0 ? Date.now() - days * 86400_000 : 0;
  const tools = installedTrackers(args);
  if (!Object.keys(tools).length) {
    console.log("no tracker found on PATH (ccusage, tokscale, splitrail); pass one with --ccusage <cmd>, --tokscale <cmd> or --splitrail <bin>");
    return 2;
  }
  console.log(`usagebench diff: logs modified in the last ${days > 0 ? days + " days" : "any time"}, copied to a temp dir; `
    + `trackers: ${Object.values(tools).map((t) => t.ver).join(", ")}`);
  const tmp = mkdtempSync(join(tmpdir(), "usagebench_diff_"));
  let bad = 0;
  try {
    for (const agent of LOG_AGENTS) {
      const files = logFiles(agent).filter((f) => f.mtimeMs >= since && f.size <= MAX_FILE_BYTES);
      if (!files.length) continue;
      const home = join(tmp, agent, "home");
      const base = agent === "claude" ? join(home, ".claude", "projects") : join(home, ".codex", "sessions");
      const last = new Map<string, UsageRecord>();
      const ours: Totals = { input: 0, output: 0, cache_write: 0, cache_read: 0, reasoning: 0 };
      let bytes = 0, used = 0;
      for (const f of files) {
        const text = readText(f);
        if (text === null) continue;
        const dst = join(base, f.rel);
        mkdirSync(dirname(dst), { recursive: true });
        copyFileSync(f.path, dst);
        bytes += f.size; used++;
        const { records } = parseLenient(agent, text);
        if (agent === "claude") { for (const r of records) if (!zeroedTop(r.tokens)) last.set(JSON.stringify([r.session_id, r.message_id]), r); }
        else {
          const t = usage("codex", records, { dedup: true, source: "token_count" });
          for (const k of F) ours[k] += t[k];
        }
      }
      if (agent === "claude") for (const r of last.values()) for (const k of F) ours[k] += r.tokens[k] ?? 0;
      const exp = expectedInToolTerms(agent, agent === "claude" ? { dedup: ours } : { token_count_dedup: ours });
      console.log(`\n${agent === "claude" ? "Claude Code" : "Codex"}: ${used} files, ${(bytes / 1048576).toFixed(1)} MB`);
      console.log(`  usagebench: ${F.map((k) => `${k} ${exp[k]}`).join(", ")}`);
      for (const [name, t] of Object.entries(tools)) {
        let r: string;
        try { r = delta(t.fn(agent, homeEnv(home)), exp); } catch (x) { r = `error: ${(x as Error).message.slice(0, 200)}`; }
        if (r !== "match") bad++;
        console.log(`  ${name}: ${r}${r.startsWith("diff") ? " (tracker minus usagebench)" : ""}`);
        if (r.startsWith("diff")) console.log(`    narrow it down: usagebench repro --latest --agent ${agent} --tracker ${name}`);
      }
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
  return bad ? 1 : 0;
}
