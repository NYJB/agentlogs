// TypeScript port of tools/make_fixture.py: the same anonymization rules and the same expected-totals file,
// so `usagebench repro` output can go straight into fixtures/. Keep both in step.
import { sensitive } from "./secrets.ts";
import { parse, report, zeroedTop } from "./index.ts";

const ENUM_KEYS = new Set(["type", "subtype", "role", "stop_reason", "model", "requestedModel", "advisorModel",
  "version", "cli_version", "source", "originator", "model_provider", "service_tier", "userType", "level", "status",
  "plan_type", "speed", "inference_geo", "reasoning_effort", "effort", "approval_policy"]);
const ENUM_OK = /^[A-Za-z0-9][A-Za-z0-9_.\-+]{0,39}$/;
// model ids also come as Bedrock "us.anthropic.claude-opus-4-6-v1:0" and Vertex "claude-opus-4-6@20260514";
// no dot after "@", so an e-mail address is still redacted
const MODEL_KEYS = new Set(["model", "requestedModel", "advisorModel"]);
const MODEL_OK = /^(?=.{1,64}$)[A-Za-z0-9][A-Za-z0-9_.\-+:]*(@[A-Za-z0-9_\-]+)?$/;
const KEY_OK = /^[A-Za-z_][A-Za-z0-9_\-]{0,40}$/;
const ID_KEY = /(id|ids|uuid)$/i;
const UUID = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const PREFIX_ID = /^([a-z]{2,8}_)[A-Za-z0-9]{10,}$/;
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;
const BASE = Date.UTC(2026, 0, 1);
const RED = "<redacted>";

export class Refused extends Error {}

function guard(field: string, s: string): string {
  const hits = sensitive(s);
  if (hits.length) throw new Refused(`${field}: ${hits.join(",")}`);  // field and check name only, never the value
  return s;
}

export class Anon {
  ids = new Map<string, string>();
  shift: number | null = null;

  fakeId(s: string, field = "id"): string {
    if (!this.ids.has(s)) {
      guard(field, s);
      const m = PREFIX_ID.exec(s);
      this.ids.set(s, `${m ? m[1] : "id_"}fake${String(this.ids.size + 1).padStart(6, "0")}`);
    }
    return this.ids.get(s)!;
  }

  time(s: string): string {
    const t = Date.parse(s);
    if (Number.isNaN(t)) return RED;
    if (this.shift === null) this.shift = BASE - t;
    const iso = new Date(t + this.shift).toISOString();  // always .sss
    return s.includes(".") ? iso : iso.replace(/\.\d{3}Z$/, "Z");
  }

  val(v: unknown, key = ""): unknown {
    if (Array.isArray(v)) return v.map((x) => this.val(x, key));
    if (v !== null && typeof v === "object") {
      const out: Record<string, unknown> = {};
      let n = 0;
      for (const [k, x] of Object.entries(v)) {
        let nk: string;
        if (UUID.test(k) || PREFIX_ID.test(k)) nk = this.fakeId(k, "<id key>");
        else if (!KEY_OK.test(k) || k.startsWith("mcp__")) nk = `<k${++n}>`;
        else nk = guard("<key>", k);
        out[nk] = this.val(x, k);
      }
      return out;
    }
    if (typeof v !== "string" || v === "") return v;
    if (ISO.test(v)) return this.time(v);
    if (ID_KEY.test(key) || UUID.test(v) || PREFIX_ID.test(v)) return this.fakeId(v, key);
    if (ENUM_KEYS.has(key) && (MODEL_KEYS.has(key) ? MODEL_OK : ENUM_OK).test(v)) return guard(key, v);
    return RED;
  }
}

// Anonymize parsed lines; throws Refused if anything sensitive would survive.
export function anonymize(lines: unknown[]): string[] {
  const a = new Anon();
  const out = lines.map((o) => JSON.stringify(a.val(o)));
  guard("<output>", out.join("\n"));
  return out;
}

// Same content as `make_fixture.py --expected` (key order aside).
export function expectedFor(agent: "claude" | "codex", text: string): Record<string, unknown> {
  const recs = parse(agent, text);
  const r = report(agent, text) as Record<string, any>;
  const res: Record<string, unknown> = { agent };
  if (agent === "claude") {
    // zeroed copies (claude-code#95555) bill nothing and are not counted as messages (as in make_fixture.py)
    const keys = new Set(recs.filter((x) => !zeroedTop(x.tokens)).map((x) => JSON.stringify([x.session_id, x.message_id])));
    Object.assign(res, { usage_lines: recs.length, unique_messages: keys.size, rule: "claude_last_per_message_id",
      is_sidechain: recs.length > 0 && recs.every((x) => x.is_sidechain) });
  } else {
    const meta = text.split(/\r?\n/).filter((l) => l.trim()).map((l) => JSON.parse(l))
      .find((o) => o.type === "session_meta")?.payload ?? {};
    const tur = recs.filter((x) => x.raw_type === "token_usage_record");
    Object.assign(res, {
      is_sidechain: meta.source !== null && typeof meta.source === "object" && "subagent" in meta.source,
      parent_session: Boolean(meta.parent_thread_id || meta.forked_from_id),
      usage_lines: tur.length, unique_messages: new Set(tur.map((x) => x.message_id)).size,
      compacted_copies: recs.filter((x) => x.raw_type.startsWith("compacted")).length,
      rule: "codex_record_by_response_id",
      token_count_events: recs.filter((x) => x.raw_type === "event_msg/token_count").length,
      token_count_naive: r.token_count_naive, token_count_dedup: r.token_count_dedup,
    });
  }
  res.naive = r.naive;
  res.dedup = r.dedup;
  return res;
}
