"""Make an anonymized fixture from a real agent session log (JSONL).

Usage:
  make_fixture.py <claude|codex|agy> <input.jsonl> <output.jsonl> [--max-lines 200]
  make_fixture.py --expected <claude|codex|agy> <fixture.jsonl>   -> writes <fixture>.expected.json

Kept: keys, value types, record order, all numbers, bools/null, type enums, model and
version strings. Ids become consistent fake ids (same original -> same fake). ISO timestamps
are shifted so the first one is 2026-01-01T00:00:00Z. Every other string -> "<redacted>".
Allowlist: a string is kept only if its key is listed below AND the value looks like an enum.

Refuses (exit 3, writes nothing) if an id field, a kept key or a kept value holds a secret, a path or an
e-mail address (patterns: check_leaks.SENSITIVE), or if any of them survive into the output. Such a log
is not one the anonymizer understands, so it is safer to stop than to guess.
"""
import json, re, sys
from datetime import datetime, timezone
from pathlib import Path

from check_leaks import sensitive

ENUM_KEYS = {"type", "subtype", "role", "stop_reason", "model", "requestedModel", "advisorModel",
             "version", "cli_version", "source", "originator", "model_provider", "service_tier",
             "userType", "level", "status", "plan_type",
             # usage enums that cost readers deserialize strictly (ccusage WireSpeed fails on "<redacted>")
             "speed", "inference_geo", "reasoning_effort", "effort", "approval_policy"}
ENUM_OK = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_.\-+]{0,39}$")
# model ids also come as Bedrock "us.anthropic.claude-opus-4-6-v1:0" and Vertex "claude-opus-4-6@20260514";
# no dot after "@", so an e-mail address is still redacted
MODEL_KEYS = {"model", "requestedModel", "advisorModel"}
MODEL_OK = re.compile(r"^(?=.{1,64}$)[A-Za-z0-9][A-Za-z0-9_.\-+:]*(@[A-Za-z0-9_\-]+)?$")
KEY_OK = re.compile(r"^[A-Za-z_][A-Za-z0-9_\-]{0,40}$")
ID_KEY = re.compile(r"(id|ids|uuid)$", re.I)
UUID = re.compile(r"^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$")
PREFIX_ID = re.compile(r"^([a-z]{2,8}_)[A-Za-z0-9]{10,}$")
ISO = re.compile(r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$")
BASE = datetime(2026, 1, 1, tzinfo=timezone.utc)
RED = "<redacted>"


class Refused(Exception):
    """A secret, path or e-mail sits in a field that is kept or turned into a fake id."""


def guard(field, s):
    hits = sensitive(s)
    if hits:  # report the field and the check name, never the value
        raise Refused(f"{field}: {','.join(hits)}")
    return s


class Anon:
    def __init__(self):
        self.ids = {}
        self.shift = None

    def fake_id(self, s, field="id"):
        if s not in self.ids:
            guard(field, s)
            m = PREFIX_ID.match(s)
            self.ids[s] = f"{m.group(1) if m else 'id_'}fake{len(self.ids) + 1:06d}"
        return self.ids[s]

    def time(self, s):
        t = datetime.fromisoformat(s.replace("Z", "+00:00"))
        if self.shift is None:
            self.shift = BASE - t
        t = (t + self.shift).astimezone(timezone.utc)
        out = t.isoformat(timespec="milliseconds" if "." in s else "seconds")
        return out.replace("+00:00", "Z")

    def val(self, v, key=""):
        if isinstance(v, dict):
            out, n = {}, 0
            for k, x in v.items():
                if UUID.match(k) or PREFIX_ID.match(k):  # dicts keyed by id (e.g. tool_use id)
                    nk = self.fake_id(k, "<id key>")
                elif not KEY_OK.match(k) or k.startswith("mcp__"):  # keys can be paths/user text/MCP server names
                    n += 1; nk = f"<k{n}>"
                else:
                    nk = guard("<key>", k)
                out[nk] = self.val(x, k)
            return out
        if isinstance(v, list):
            return [self.val(x, key) for x in v]
        if not isinstance(v, str):
            # Numbers are counts, sizes, ordinals, epochs and token usage: not personal data, so all are kept.
            return v
        if v == "":
            return v
        if ISO.match(v):
            try: return self.time(v)
            except ValueError: return RED
        if ID_KEY.search(key) or UUID.match(v) or PREFIX_ID.match(v):
            return self.fake_id(v, key)
        if key in ENUM_KEYS and (MODEL_OK if key in MODEL_KEYS else ENUM_OK).match(v):
            return guard(key, v)
        return RED


def make(agent, src, dst, max_lines=200):
    a = Anon(); out = []
    with open(src, encoding="utf-8", errors="replace") as f:
        for i, line in enumerate(f):
            if i >= max_lines: break
            line = line.strip()
            if not line: continue
            out.append(json.dumps(a.val(json.loads(line)), ensure_ascii=False))
    guard("<output>", "\n".join(out))  # belt and braces: nothing sensitive may reach the file
    Path(dst).parent.mkdir(parents=True, exist_ok=True)
    Path(dst).write_text("\n".join(out) + "\n", encoding="utf-8")
    return len(out)


FIELDS = ("input", "output", "cache_write", "cache_read", "reasoning")


def _add(acc, u):
    for k in FIELDS:
        acc[k] += u.get(k) or 0


def expected(agent, path):
    recs = [json.loads(l) for l in Path(path).read_text(encoding="utf-8").splitlines() if l.strip()]
    naive = dict.fromkeys(FIELDS, 0); dedup = dict.fromkeys(FIELDS, 0); res = {"agent": agent}
    if Path(path).name.startswith("synthetic_"):
        res["synthetic"] = True  # hand-written: the case was not found in real logs
    if agent == "claude":
        last = {}; n = 0; side = set()
        for o in recs:
            m = o.get("message") if o.get("type") == "assistant" else None
            u = m.get("usage") if isinstance(m, dict) else None
            if not isinstance(u, dict): continue
            t = {"input": u.get("input_tokens"), "output": u.get("output_tokens"),
                 "cache_write": u.get("cache_creation_input_tokens"), "cache_read": u.get("cache_read_input_tokens"),
                 "reasoning": (u.get("output_tokens_details") or {}).get("thinking_tokens")}
            _add(naive, t); n += 1; side.add(o.get("isSidechain") is True)
            if not any(t[k] for k in ("input", "output", "cache_write", "cache_read")):
                continue  # zeroed copy (claude-code#95555): bills nothing, must not replace the original
            last[(o.get("sessionId"), m.get("id"))] = t  # rule 1: last line per message.id
        for t in last.values(): _add(dedup, t)
        res.update(usage_lines=n, unique_messages=len(last), rule="claude_last_per_message_id",
                   is_sidechain=side == {True})
    elif agent == "agy":
        # antigravity-cli transcript: flat step records. PLANNER_RESPONSE carries per-call tokens
        # (measured: not cumulative, no repeated lines). CHECKPOINT records also carry token fields
        # (summary records): a naive sum counts them, dedup keeps PLANNER_RESPONSE only.
        # No cache_write and no reasoning counts exist in this log.
        n = 0; nck = 0
        for o in recs:
            if not isinstance(o.get("input_tokens"), int): continue
            t = {"input": o.get("input_tokens"), "output": o.get("output_tokens"),
                 "cache_read": o.get("cache_read_tokens")}
            _add(naive, t)
            if o.get("type") == "PLANNER_RESPONSE": _add(dedup, t); n += 1
            else: nck += 1
        res.update(usage_lines=n, unique_messages=n, other_token_records=nck, rule="agy_planner_response")
    else:
        def conv(u):
            return {"input": u.get("input_tokens"), "output": u.get("output_tokens"),
                    "cache_write": u.get("cache_write_input_tokens"), "cache_read": u.get("cached_input_tokens"),
                    "reasoning": u.get("reasoning_output_tokens")}
        seen = {}; n = 0; ncomp = 0
        # Forked sessions repeat the parent's session_meta after their own: only the first one describes this file.
        meta = next((o["payload"] for o in recs if o.get("type") == "session_meta"), {})
        res.update(is_sidechain=isinstance(meta.get("source"), dict) and "subagent" in meta["source"],
                   parent_session=bool(meta.get("parent_thread_id") or meta.get("forked_from_id")))
        tc_naive = dict.fromkeys(FIELDS, 0); tc_dedup = dict.fromkeys(FIELDS, 0); prev = None; ntc = 0
        for o in recs:
            p = o.get("payload") if isinstance(o.get("payload"), dict) else {}
            if o.get("type") == "token_usage_record" and isinstance(p.get("usage"), dict):
                t = conv(p["usage"]); _add(naive, t); n += 1
                seen[p.get("response_id")] = t  # rule 4: dedup by response_id
            elif o.get("type") == "compacted":
                r = p.get("latest_token_usage_record")
                if isinstance(r, dict) and isinstance(r.get("usage"), dict):
                    _add(naive, conv(r["usage"])); ncomp += 1  # naive mistake: counts the copy too
            elif p.get("type") == "token_count" and isinstance(p.get("info"), dict):
                tot, lst = p["info"].get("total_token_usage"), p["info"].get("last_token_usage")
                if isinstance(lst, dict):
                    _add(tc_naive, conv(lst)); ntc += 1
                    if tot != prev: _add(tc_dedup, conv(lst))  # rule 3: only when total changed
                    prev = tot
        for t in seen.values(): _add(dedup, t)
        res.update(usage_lines=n, unique_messages=len(seen), compacted_copies=ncomp,
                   rule="codex_record_by_response_id",
                   token_count_events=ntc, token_count_naive=tc_naive, token_count_dedup=tc_dedup)
    res["naive"] = naive; res["dedup"] = dedup
    out = Path(str(path).removesuffix(".jsonl") + ".expected.json")
    out.write_text(json.dumps(res, ensure_ascii=False, indent=1) + "\n", encoding="utf-8")
    return res


if __name__ == "__main__":
    args = sys.argv[1:]
    if args and args[0] == "--expected":
        r = expected(args[1], args[2])
        print("naive output", r["naive"]["output"], "dedup output", r["dedup"]["output"])
    else:
        ml = 200
        if "--max-lines" in args:
            i = args.index("--max-lines"); ml = int(args[i + 1]); del args[i:i + 2]
        agent, src, dst = args
        if agent not in ("claude", "codex", "agy"): sys.exit("agent must be claude, codex or agy")
        try:
            print("lines", make(agent, src, dst, ml))
        except Refused as e:
            print(f"REFUSED {e}", file=sys.stderr); sys.exit(3)
