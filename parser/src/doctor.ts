// `agentlogs doctor`: how much would a naive tracker overcount on this machine's own logs?
// Read-only, offline. Prints counts and ratios only: no log content, no paths below the log root.
import { homedir } from "node:os";
import { logFiles, logRoots, parseLenient, progress, readText, type LogAgent, type LogFile } from "./logs.ts";
import { usage, type Totals, type UsageRecord } from "./index.ts";

const F = ["input", "output", "cache_write", "cache_read", "reasoning"] as const;
const zero = (): Totals => ({ input: 0, output: 0, cache_write: 0, cache_read: 0, reasoning: 0 });
const add = (a: Totals, b: Totals) => { for (const k of F) a[k] += b[k]; };
const ratio = (a: number, b: number) => (b ? `${(a / b).toFixed(2)}x` : "n/a");
const pct = (a: number, b: number) => (b ? `${((100 * a) / b).toFixed(1)}%` : "n/a");
const tilde = (p: string) => { const h = homedir().replaceAll("\\", "/"), q = p.replaceAll("\\", "/"); return q.startsWith(h) ? "~" + q.slice(h.length) : q; };
const fmt = (n: number) => n.toLocaleString("en-US");

// Tool output size per tool name, to show what fills the context. Estimated from the raw line length of each
// tool_result / function_call_output line (no full JSON parse: those lines are most of a log's bytes).
class ToolSizes {
  names = new Map<string, string>();
  chars = new Map<string, number>();
  line(agent: LogAgent, l: string) {
    if (agent === "claude") {
      if (l.includes('"tool_use"') && l.includes('"usage"')) {
        try {
          for (const c of JSON.parse(l)?.message?.content ?? [])
            if (c?.type === "tool_use" && typeof c.id === "string") this.names.set(c.id, String(c.name ?? "?"));
        } catch { /* invalid line */ }
        return;
      }
      const m = l.includes('"tool_result"') ? /"tool_use_id":\s*"([^"]+)"/.exec(l) : null;
      if (m) this.add(m[1], l.length);
    } else if (l.includes('"response_item"')) {
      if (/"type":\s*"(?:function_call|custom_tool_call)"/.test(l)) {
        const name = /"name":\s*"([^"]+)"/.exec(l), id = /"call_id":\s*"([^"]+)"/.exec(l);
        if (name && id) this.names.set(id[1], name[1]);
        return;
      }
      const m = /"type":\s*"(?:function_call_output|custom_tool_call_output)"/.test(l) ? /"call_id":\s*"([^"]+)"/.exec(l) : null;
      if (m) this.add(m[1], l.length);
    }
  }
  add(id: string, size: number) {
    const name = this.names.get(id) ?? "(unknown tool)";
    this.chars.set(name, (this.chars.get(name) ?? 0) + size);
  }
}

interface AgentScan { files: number; skipped: number; bad: number; naive: Totals; dedup: Totals; extra: Record<string, number>; tc?: { naive: Totals; dedup: Totals } }

function scanAgent(agent: LogAgent, files: LogFile[], tools: ToolSizes, tick: () => void): AgentScan {
  const s: AgentScan = { files: 0, skipped: 0, bad: 0, naive: zero(), dedup: zero(), extra: {} };
  const claudeLast = new Map<string, UsageRecord>();
  let usageLines = 0, repeated = 0, compactedSessions = 0, tcEvents = 0, tcReemit = 0, sessions = 0;
  const tc = { naive: zero(), dedup: zero() };
  for (const f of files) {
    tick();
    const text = readText(f);
    if (text === null) { s.skipped++; continue; }
    s.files++;
    for (const l of text.split("\n")) if (l.length > 40) tools.line(agent, l);
    const { records, bad } = parseLenient(agent, text);
    s.bad += bad;
    if (agent === "claude") {
      for (const r of records) {
        const k = JSON.stringify([r.session_id, r.message_id]);
        usageLines++;
        if (claudeLast.has(k)) repeated++;
        claudeLast.set(k, r);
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
    s.extra = { usageLines, repeated };
  } else {
    s.extra = { sessions, compactedSessions, tcEvents, tcReemit };
    s.tc = tc;
  }
  return s;
}

export function doctor(): number {
  const out: string[] = ["agentlogs doctor: read-only, offline; counts and ratios only"];
  const tools = new ToolSizes();
  const all = { claude: logFiles("claude"), codex: logFiles("codex") };
  const total = all.claude.length + all.codex.length;
  const prog = progress(total);
  let n = 0;
  const verdict: string[] = [];
  for (const agent of ["claude", "codex"] as LogAgent[]) {
    const roots = logRoots(agent);
    const label = agent === "claude" ? "Claude Code" : "Codex";
    if (!roots.length) { out.push(`\n${label}: no log directory found`); continue; }
    const s = scanAgent(agent, all[agent], tools, () => prog.tick(++n));
    out.push(`\n${label}: ${roots.map(tilde).join(", ")}`);
    out.push(`  files scanned: ${fmt(s.files)}` + (s.skipped ? `, skipped (unreadable or > size cap): ${s.skipped}` : "")
      + (s.bad ? `, invalid JSON lines ignored: ${fmt(s.bad)}` : ""));
    if (agent === "claude") {
      const { usageLines, repeated } = s.extra;
      out.push(`  usage lines: ${fmt(usageLines)}; repeating an earlier (sessionId, message.id): ${fmt(repeated)} (${pct(repeated, usageLines)})`);
      out.push(`  naive vs dedup: output ${fmt(s.naive.output)} vs ${fmt(s.dedup.output)} (${ratio(s.naive.output, s.dedup.output)}), `
        + `cache_read ${fmt(s.naive.cache_read)} vs ${fmt(s.dedup.cache_read)} (${ratio(s.naive.cache_read, s.dedup.cache_read)})`);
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
  const totalChars = [...tools.chars.values()].reduce((a, b) => a + b, 0);
  if (totalChars) {
    out.push(`\nTop tools by tool output size (share of all tool output; tokens estimated as chars/4):`);
    [...tools.chars.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3).forEach(([name, c], i) => {
      const mcp = name.startsWith("mcp__") ? " (MCP)" : "";
      out.push(`  ${i + 1}. ${name}${mcp}: ${pct(c, totalChars)}, ~${fmt(Math.round(c / 4))} tokens (estimated)`);
    });
  }
  out.push("", verdict.length ? `A tracker that sums every usage line would overstate ${verdict.join(" and ")}.`
    : "No usage lines found.");
  console.log(out.join("\n"));
  return 0;
}
