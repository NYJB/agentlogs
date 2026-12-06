// `usagebench doctor`: how much would a naive tracker overcount on this machine's own logs?
// Read-only, offline. Prints counts and ratios only: no log content, no paths below the log root.
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { logFiles, logRoots, parseLenient, progress, readText, type LogAgent, type LogFile } from "./logs.ts";
import { usage, zeroedTop, type Totals, type UsageRecord } from "./index.ts";

const F = ["input", "output", "cache_write", "cache_read", "reasoning"] as const;
const zero = (): Totals => ({ input: 0, output: 0, cache_write: 0, cache_read: 0, reasoning: 0 });
const add = (a: Totals, b: Totals) => { for (const k of F) a[k] += b[k]; };
const ratio = (a: number, b: number) => (b ? `${(a / b).toFixed(2)}x` : "n/a");
const pct = (a: number, b: number) => (b ? `${((100 * a) / b).toFixed(1)}%` : "n/a");
const tilde = (p: string) => { const h = homedir().replaceAll("\\", "/"), q = p.replaceAll("\\", "/"); return q.startsWith(h) ? "~" + q.slice(h.length) : q; };
const fmt = (n: number) => n.toLocaleString("en-US");

interface AgentScan { files: number; skipped: number; bad: number; naive: Totals; dedup: Totals; extra: Record<string, number>; tc?: { naive: Totals; dedup: Totals }; effort?: Map<string, string> }

function scanAgent(agent: LogAgent, files: LogFile[], tick: () => void): AgentScan {
  const s: AgentScan = { files: 0, skipped: 0, bad: 0, naive: zero(), dedup: zero(), extra: {} };
  const claudeLast = new Map<string, UsageRecord>();
  let usageLines = 0, repeated = 0, zeroedCopies = 0, compactedSessions = 0, tcEvents = 0, tcReemit = 0, sessions = 0;
  let sideRows = 0, sideFiles = 0;
  const serverToolMsgs = new Set<string>();
  const effortByMsg = new Map<string, string>();
  const compactUuids = new Set<string>();
  let droppedTokens = 0;
  const tc = { naive: zero(), dedup: zero() };
  for (const f of files) {
    tick();
    const text = readText(f);
    if (text === null) { s.skipped++; continue; }
    s.files++;
    const { records, bad } = parseLenient(agent, text);
    s.bad += bad;
    if (agent === "claude") {
      // compact JSON as Claude Code writes it; inside a string these would be escaped (\"), so text never matches
      const side = text.split('"isSidechain":true').length - 1;
      sideRows += side;
      if (side || f.rel.includes("/subagents/")) sideFiles++;
      if (text.includes('"type":"server_tool_use"') || text.includes('"type":"web_search_tool_result"'))
        for (const l of text.split("\n")) {
          if (!/"type":"(?:server_tool_use|web_search_tool_result)"/.test(l)) continue;
          try {
            const o = JSON.parse(l), c = o?.message?.content;
            if (o?.type === "assistant" && Array.isArray(c) && c.some((b) => b?.type === "server_tool_use" || b?.type === "web_search_tool_result"))
              serverToolMsgs.add(String(o.message.id ?? o.uuid));
          } catch { /* counted as invalid elsewhere */ }
        }
      // per-turn effort: top-level `effort` on assistant rows; compact_boundary rows carry compactMetadata.preTokens/postTokens
      if (text.includes('"effort"') || text.includes('"compact_boundary"')) {
        for (const l of text.split(/\r?\n/)) {
          if (!/"effort"\s*:|"subtype"\s*:\s*"compact_boundary"/.test(l)) continue;
          try {
            const o = JSON.parse(l);
            if (o?.type === "assistant" && typeof o.effort === "string") effortByMsg.set(String(o.message?.id ?? o.uuid), o.effort);
            if (o?.subtype === "compact_boundary") {
              // a continued session file repeats earlier rows, so count each boundary uuid once
              const id = String(o.uuid ?? l);
              if (!compactUuids.has(id)) {
                compactUuids.add(id);
                const m = o.compactMetadata;
                if (typeof m?.preTokens === "number" && typeof m?.postTokens === "number") droppedTokens += m.preTokens - m.postTokens;
              }
            }
          } catch { /* counted as invalid elsewhere */ }
        }
      }
      for (const r of records) {
        const k = JSON.stringify([r.session_id, r.message_id]);
        usageLines++;
        if (claudeLast.has(k)) repeated++;
        if (r.zeroed_copy) zeroedCopies++;
        if (!zeroedTop(r.tokens)) claudeLast.set(k, r);
        for (const x of F) s.naive[x] += r.tokens[x] ?? 0;
      }
    } else {
      if (records.length || text.includes('"session_meta"')) sessions++;
      if (records.some((r) => r.raw_type.startsWith("compacted"))) compactedSessions++;
      const t = records.filter((r) => r.raw_type === "event_msg/token_count");
      tcEvents += t.length;
      tcReemit += t.filter((r) => !r.total_changed).length;
      add(s.naive, usage("codex", records, { dedup: false }));
      add(s.dedup, usage("codex", records, { dedup: true }));
      add(tc.naive, usage("codex", records, { dedup: false, source: "token_count" }));
      add(tc.dedup, usage("codex", records, { dedup: true, source: "token_count" }));
    }
  }
  if (agent === "claude") {
    for (const r of claudeLast.values()) for (const x of F) s.dedup[x] += r.tokens[x] ?? 0;
    s.extra = { usageLines, repeated, zeroedCopies, sideRows, sideFiles, serverToolMsgs: serverToolMsgs.size, compactions: compactUuids.size, droppedTokens };
    s.effort = effortByMsg;
  } else {
    s.extra = { sessions, compactedSessions, tcEvents, tcReemit };
    s.tc = tc;
  }
  return s;
}

// Claude Code deletes transcripts older than cleanupPeriodDays (default 30, by file mtime, silently) and rejects 0
// (code.claude.com/docs/en/settings-reference#cleanupperioddays). settings.json is only read.
function retention(files: LogFile[]): string[] {
  const dirs = process.env.CLAUDE_CONFIG_DIR?.split(",").map((d) => d.trim()).filter(Boolean);
  const vals = (dirs?.length ? dirs : [join(homedir(), ".claude")]).map((d) => join(d, "settings.json")).filter((p) => existsSync(p))
    .map((p) => { try { return JSON.parse(readFileSync(p, "utf8"))?.cleanupPeriodDays; } catch { return undefined; } });
  if (vals.includes(0))
    return ["  WARNING: settings.json sets cleanupPeriodDays to 0. Current Claude Code rejects 0 (minimum 1); "
      + "older versions stopped writing transcripts at all with it (anthropics/claude-code#23710)."];
  if (vals.some((v) => v !== undefined)) return [];
  const old = files.filter((f) => Date.now() - f.mtimeMs >= 25 * 86400_000).length;
  return old ? [`  NOTE: cleanupPeriodDays is not set (default 30): ${fmt(old)} transcript file(s) last modified 25+ days ago; `
    + "Claude Code deletes them without a message once they pass 30 days (anthropics/claude-code#62250). "
    + "Set a larger cleanupPeriodDays in settings.json to keep them."] : [];
}

export function doctor(): number {
  const out: string[] = ["usagebench doctor: read-only, offline; counts and ratios only"];
  const all = { claude: logFiles("claude"), codex: logFiles("codex") };
  const total = all.claude.length + all.codex.length;
  const prog = progress(total);
  let n = 0;
  const verdict: string[] = [];
  for (const agent of ["claude", "codex"] as LogAgent[]) {
    const roots = logRoots(agent);
    const label = agent === "claude" ? "Claude Code" : "Codex";
    if (!roots.length) { out.push(`\n${label}: no log directory found`); continue; }
    const s = scanAgent(agent, all[agent], () => prog.tick(++n));
    out.push(`\n${label}: ${roots.map(tilde).join(", ")}`);
    out.push(`  files scanned: ${fmt(s.files)}` + (s.skipped ? `, skipped (unreadable or > size cap): ${s.skipped}` : "")
      + (s.bad ? `, invalid JSON lines ignored: ${fmt(s.bad)}` : ""));
    if (agent === "claude") {
      const { usageLines, repeated } = s.extra;
      out.push(`  usage lines: ${fmt(usageLines)}; repeating an earlier (sessionId, message.id): ${fmt(repeated)} (${pct(repeated, usageLines)})`);
      out.push(`  naive vs dedup: output ${fmt(s.naive.output)} vs ${fmt(s.dedup.output)} (${ratio(s.naive.output, s.dedup.output)}), `
        + `cache_read ${fmt(s.naive.cache_read)} vs ${fmt(s.dedup.cache_read)} (${ratio(s.naive.cache_read, s.dedup.cache_read)})`);
      out.push(`  rows with all 4 top-level usage counters 0 but usage.cache_creation or usage.iterations[0] non-zero: `
        + `${fmt(s.extra.zeroedCopies)} (see anthropics/claude-code#95555)`);
      out.push(`  sidechain (subagent) rows: ${fmt(s.extra.sideRows)}; files with isSidechain rows or under subagents/: ${fmt(s.extra.sideFiles)}`);
      out.push(`  assistant messages with server tool blocks (server_tool_use / web_search_tool_result): ${fmt(s.extra.serverToolMsgs)}`
        + (s.extra.serverToolMsgs ? "; on the Claude API web searches are billed per search, outside the token fields (usage.server_tool_use.web_search_requests)" : ""));
      const eff = [...s.effort!.values()], n = (e: string) => eff.filter((x) => x === e).length;
      out.push(`  effort per turn (assistant rows with an effort field: ${fmt(eff.length)}): high ${pct(n("high"), eff.length)}, medium ${pct(n("medium"), eff.length)}, low ${pct(n("low"), eff.length)}`);
      out.push(`  compactions: ${fmt(s.extra.compactions)} (unique boundary uuids); tokens dropped (preTokens - postTokens, summed): `
        + (s.extra.compactions ? fmt(s.extra.droppedTokens) : "n/a"));
      out.push(...retention(all.claude));
      if (s.dedup.output) verdict.push(`Claude Code output by ${ratio(s.naive.output, s.dedup.output)}`);
    } else {
      const { sessions, compactedSessions, tcEvents, tcReemit } = s.extra;
      out.push(`  sessions: ${fmt(sessions)}; with compacted records: ${fmt(compactedSessions)}`);
      out.push(`  token_count events: ${fmt(tcEvents)}; re-emitted with unchanged total: ${fmt(tcReemit)} (${pct(tcReemit, tcEvents)})`);
      out.push(`  token_count naive vs dedup: output ${fmt(s.tc!.naive.output)} vs ${fmt(s.tc!.dedup.output)} (${ratio(s.tc!.naive.output, s.tc!.dedup.output)}), `
        + `input ${fmt(s.tc!.naive.input)} vs ${fmt(s.tc!.dedup.input)} (${ratio(s.tc!.naive.input, s.tc!.dedup.input)})`);
      if (s.dedup.output || s.naive.output)
        out.push(`  token_usage_record naive vs dedup: output ${fmt(s.naive.output)} vs ${fmt(s.dedup.output)} (${ratio(s.naive.output, s.dedup.output)})`);
      if (s.tc!.dedup.output) verdict.push(`Codex output by ${ratio(s.tc!.naive.output, s.tc!.dedup.output)}`);
    }
  }
  prog.done();
  out.push("", verdict.length ? `A tracker that sums every usage line would overstate ${verdict.join(" and ")}.`
    : "No usage lines found.");
  console.log(out.join("\n"));
  return 0;
}
