// usagebench reference parser. Zero runtime dependencies; runs on Node >= 23.6 (native type stripping).
// Normalized records follow docs/schema_draft.md (schema "usagebench/0").

export type Agent = "claude" | "codex" | "agy";
export type NormalizedAgent = "claude_code" | "codex" | "gemini_antigravity";

export interface Tokens {
  input: number | null;
  output: number | null;
  cache_write: number | null;
  cache_read: number | null;
  reasoning: number | null;
}

export interface UsageRecord {
  schema: "usagebench/0";
  agent: NormalizedAgent;
  agent_version: string | null;
  session_id: string | null;
  message_id: string | null;
  parent_id: string | null;
  parent_session_id: string | null;
  is_sidechain: boolean;
  timestamp: string | null;
  model: string | null;
  tokens: Tokens;
  source_file: string;
  source_line: number;
  raw_type: string;
  // Codex token_count only: false when total_token_usage did not change (a re-emitted copy).
  total_changed?: boolean;
  // Claude only: all four top-level counters are 0 while usage.cache_creation or usage.iterations[0] still holds
  // the real numbers (compaction copies, anthropics/claude-code#95555).
  zeroed_copy?: boolean;
}

export interface Totals {
  input: number;
  output: number;
  cache_write: number;
  cache_read: number;
  reasoning: number;
}

export interface ParseOptions {
  sourceFile?: string;
  // agy logs carry no session id; pass the conversation id (e.g. the brain/<id> folder name).
  sessionId?: string;
}

export interface UsageOptions {
  dedup?: boolean;
  // Codex only: "record" (token_usage_record, default) or "token_count" (event_msg fallback path).
  source?: "record" | "token_count";
}

const FIELDS = ["input", "output", "cache_write", "cache_read", "reasoning"] as const;

const AGENT_NAMES: Record<string, Agent> = {
  claude: "claude", claude_code: "claude", codex: "codex", agy: "agy", gemini_antigravity: "agy",
};
const NORMALIZED: Record<Agent, NormalizedAgent> = { claude: "claude_code", codex: "codex", agy: "gemini_antigravity" };

// A Claude usage row whose four top-level counters are all 0 bills nothing: a real response always has input or
// cache tokens. Such rows are copies (anthropics/claude-code#95555); dedup ignores them so they cannot replace
// the original row of the same message.
export const zeroedTop = (t: Tokens): boolean => !t.input && !t.output && !t.cache_write && !t.cache_read;

export function agentName(name: string): Agent {
  const a = AGENT_NAMES[name];
  if (!a) throw new Error(`unknown agent "${name}" (use claude, codex or agy)`);
  return a;
}

const num = (v: unknown): number | null => (typeof v === "number" ? v : null);
const str = (v: unknown): string | null => (typeof v === "string" ? v : null);
const obj = (v: unknown): Record<string, any> | null =>
  v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, any>) : null;

// Same key-order-insensitive equality Python uses for dicts.
function stable(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stable).join(",")}]`;
  const o = obj(v);
  if (o) return `{${Object.keys(o).sort().map((k) => `${JSON.stringify(k)}:${stable(o[k])}`).join(",")}}`;
  return JSON.stringify(v ?? null);
}

function codexTokens(u: Record<string, any>): Tokens {
  // tokens.input is the raw input_tokens; whether it includes cached_input_tokens is an open question.
  return {
    input: num(u.input_tokens), output: num(u.output_tokens), cache_write: num(u.cache_write_input_tokens),
    cache_read: num(u.cached_input_tokens), reasoning: num(u.reasoning_output_tokens),
  };
}

export function parse(agentIn: string, jsonlText: string, opts: ParseOptions = {}): UsageRecord[] {
  const agent = agentName(agentIn);
  const out: UsageRecord[] = [];
  const base = (line: number, raw_type: string, tokens: Tokens) => ({
    schema: "usagebench/0" as const, agent: NORMALIZED[agent], agent_version: null as string | null,
    session_id: null as string | null, message_id: null as string | null, parent_id: null as string | null,
    parent_session_id: null as string | null, is_sidechain: false, timestamp: null as string | null,
    model: null as string | null, tokens, source_file: opts.sourceFile ?? "", source_line: line, raw_type,
  });
  // Codex state carried forward through the file.
  let version: string | null = null, session: string | null = null, parentSession: string | null = null;
  let sidechain = false, model: string | null = null, prevTotal: string | null = null, metaSeen = false;

  const lines = jsonlText.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    if (!lines[i].trim()) continue;
    const o = obj(JSON.parse(lines[i]));
    if (!o) continue;
    const line = i + 1;

    if (agent === "claude") {
      const m = o.type === "assistant" ? obj(o.message) : null;
      const u = m ? obj(m.usage) : null;
      if (!m || !u) continue;
      const tokens: Tokens = {
        input: num(u.input_tokens), output: num(u.output_tokens), cache_write: num(u.cache_creation_input_tokens),
        cache_read: num(u.cache_read_input_tokens), reasoning: num(obj(u.output_tokens_details)?.thinking_tokens),
      };
      const nonzero = (v: unknown) => Object.values(obj(v) ?? {}).some((x) => typeof x === "number" && x > 0);
      const rec: UsageRecord = {
        ...base(line, "assistant", tokens),
        agent_version: str(o.version), session_id: str(o.sessionId), message_id: str(m.id),
        parent_id: str(o.parentUuid), is_sidechain: o.isSidechain === true, timestamp: str(o.timestamp),
        model: str(m.model),
      };
      if (zeroedTop(tokens) && (nonzero(u.cache_creation) || nonzero(Array.isArray(u.iterations) ? u.iterations[0] : null)))
        rec.zeroed_copy = true;
      out.push(rec);
    } else if (agent === "codex") {
      const p = obj(o.payload) ?? {};
      if (o.type === "session_meta") {
        // A forked session repeats the parent's session_meta after its own; only the first describes this file.
        if (metaSeen) continue;
        metaSeen = true;
        version = str(p.cli_version) ?? version;
        session = str(p.id) ?? str(p.session_id) ?? session;
        parentSession = str(p.parent_thread_id) ?? str(p.forked_from_id);
        sidechain = obj(p.source)?.subagent !== undefined;
        continue;
      }
      if (o.type === "turn_context") { model = str(p.model) ?? model; continue; }
      const common = (raw: string, tokens: Tokens, rec: Record<string, any>) => ({
        ...base(line, raw, tokens), agent_version: version,
        session_id: str(rec.thread_id) ?? str(rec.session_id) ?? session, message_id: str(rec.response_id),
        parent_id: str(rec.turn_id), parent_session_id: parentSession, is_sidechain: sidechain,
        timestamp: str(o.timestamp), model,
      });
      if (o.type === "token_usage_record" && obj(p.usage)) {
        out.push(common("token_usage_record", codexTokens(p.usage), p));
      } else if (o.type === "compacted") {
        const r = obj(p.latest_token_usage_record);
        // Copy of an earlier record: emitted so naive totals can be reproduced; usage() skips it when deduping.
        if (r && obj(r.usage)) out.push(common("compacted/latest_token_usage_record", codexTokens(r.usage), r));
      } else if (p.type === "token_count" && obj(p.info)) {
        const last = obj(p.info.last_token_usage);
        if (!last) continue;
        const total = stable(p.info.total_token_usage);
        out.push({ ...common("event_msg/token_count", codexTokens(last), p), total_changed: total !== prevTotal });
        prevTotal = total;
      }
    } else {
      if (typeof o.input_tokens !== "number") continue;
      const sid = opts.sessionId ?? null;
      out.push({
        ...base(line, str(o.type) ?? "", {
          input: num(o.input_tokens), output: num(o.output_tokens), cache_write: null,
          cache_read: num(o.cache_read_tokens), reasoning: null,
        }),
        session_id: sid, message_id: `${sid ?? "unknown"}:${o.step_index}`, timestamp: str(o.created_at),
        model: str(o.model),
      });
    }
  }
  return out;
}

function sum(records: UsageRecord[]): Totals {
  const t: Totals = { input: 0, output: 0, cache_write: 0, cache_read: 0, reasoning: 0 };
  for (const r of records) for (const k of FIELDS) t[k] += r.tokens[k] ?? 0;
  return t;
}

export function usage(agentIn: string, records: UsageRecord[], opts: UsageOptions = {}): Totals {
  const agent = agentName(agentIn);
  const dedup = opts.dedup ?? true;
  if (agent === "codex") {
    if (opts.source === "token_count") {
      const tc = records.filter((r) => r.raw_type === "event_msg/token_count");
      return sum(dedup ? tc.filter((r) => r.total_changed) : tc);
    }
    const recs = records.filter((r) => r.raw_type !== "event_msg/token_count");
    if (!dedup) return sum(recs); // naive: also counts compacted copies
    const last = new Map<string, UsageRecord>();
    for (const r of recs) if (r.raw_type === "token_usage_record") last.set(String(r.message_id), r);
    return sum([...last.values()]);
  }
  if (agent === "claude") {
    if (!dedup) return sum(records);
    const last = new Map<string, UsageRecord>();
    for (const r of records) if (!zeroedTop(r.tokens)) last.set(JSON.stringify([r.session_id, r.message_id]), r);
    return sum([...last.values()]);
  }
  // agy: PLANNER_RESPONSE tokens are per call; other records with token fields (CHECKPOINT) are summaries.
  return sum(dedup ? records.filter((r) => r.raw_type === "PLANNER_RESPONSE") : records);
}

export function report(agentIn: string, jsonlText: string, opts: ParseOptions = {}) {
  const agent = agentName(agentIn);
  const recs = parse(agent, jsonlText, opts);
  const res: Record<string, unknown> = {
    agent, naive: usage(agent, recs, { dedup: false }), dedup: usage(agent, recs, { dedup: true }),
  };
  if (agent === "codex") {
    res.token_count_naive = usage(agent, recs, { dedup: false, source: "token_count" });
    res.token_count_dedup = usage(agent, recs, { dedup: true, source: "token_count" });
  }
  return res;
}
