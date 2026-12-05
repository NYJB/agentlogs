"""Measure the STRUCTURE of local AI coding agent session logs.

Privacy: never emits string values from logs. Emits only key names (sanitized),
value types, short enum-like type values, counts, numeric-field names, and
version/model strings matching a strict pattern.
Output: JSON to argv[1] (default ../docs/_inspect_result.json) + short progress on stdout.
"""
import json, os, re, sys, time
from collections import Counter, defaultdict
from pathlib import Path

T0 = time.time()
LIMIT_S = 180
MAX_FILES = 30
MAX_LINES = 5000
HOME = Path(os.environ["USERPROFILE"])
OUT = Path(sys.argv[1]) if len(sys.argv) > 1 else Path(__file__).resolve().parent.parent / "docs" / "_inspect_result.json"

KEY_OK = re.compile(r"^[A-Za-z_][A-Za-z0-9_\-]{0,40}$")
ENUM_OK = re.compile(r"^[A-Za-z][A-Za-z0-9_.\-]{0,39}$")
VER_OK = re.compile(r"^[0-9A-Za-z][0-9A-Za-z.\-+_]{0,30}$")
TOKEN_RE = re.compile(r"token|usage|cache|reasoning|input|output|cost|limit", re.I)


def timed_out():
    return time.time() - T0 > LIMIT_S


def tname(v):
    if v is None: return "null"
    if isinstance(v, bool): return "bool"
    if isinstance(v, int): return "int"
    if isinstance(v, float): return "float"
    if isinstance(v, str): return "str"
    if isinstance(v, list): return "list"
    return "obj"


def safe_key(k):
    return k if KEY_OK.match(k) else "<k>"


def enum(v):
    return v if isinstance(v, str) and ENUM_OK.match(v) else ("<str>" if isinstance(v, str) else tname(v))


def walk(v, prefix, depth, out):
    """Collect path -> type into out (set of (path,type))."""
    if isinstance(v, dict):
        for k, x in v.items():
            p = f"{prefix}.{safe_key(k)}" if prefix else safe_key(k)
            out.add((p, tname(x)))
            if depth < 4: walk(x, p, depth + 1, out)
    elif isinstance(v, list):
        for x in v[:20]:
            p = prefix + "[]"
            out.add((p, tname(x)))
            if depth < 4 and isinstance(x, (dict, list)): walk(x, p, depth + 1, out)


def numeric_token_paths(v, prefix, out, depth=0):
    if depth > 6: return
    if isinstance(v, dict):
        for k, x in v.items():
            p = f"{prefix}.{safe_key(k)}" if prefix else safe_key(k)
            if isinstance(x, (int, float)) and not isinstance(x, bool) and TOKEN_RE.search(p):
                out.add(p)
            numeric_token_paths(x, p, out, depth + 1)


def get(d, path):
    for k in path.split("."):
        if not isinstance(d, dict): return None
        d = d.get(k)
    return d


class Agg:
    def __init__(self):
        self.files = 0; self.lines = 0; self.bad = 0
        self.types = Counter()
        self.paths = defaultdict(Counter)      # type -> Counter[(path,type)]
        self.token_paths = Counter()
        self.versions = Counter(); self.models = Counter()
        self.extra = defaultdict(Counter)

    def rec(self, rtype, obj):
        self.types[rtype] += 1
        s = set(); walk(obj, "", 1, s)
        for pt in s: self.paths[rtype][pt] += 1
        tp = set(); numeric_token_paths(obj, "", tp)
        for p in tp: self.token_paths[f"{rtype} :: {p}"] += 1

    def dump(self, top=70):
        return {
            "files": self.files, "lines": self.lines, "bad_lines": self.bad,
            "types": dict(self.types.most_common()),
            "paths": {t: [[p, ty, c, round(c / self.types[t], 3)] for (p, ty), c in cnt.most_common(top)]
                      for t, cnt in self.paths.items()},
            "token_paths": dict(self.token_paths.most_common(60)),
            "versions": dict(self.versions.most_common(15)), "models": dict(self.models.most_common(15)),
            "extra": {k: dict(v) for k, v in self.extra.items()},
        }


def recent(paths):
    return sorted(paths, key=lambda p: p.stat().st_mtime, reverse=True)[:MAX_FILES]


def lines_of(fp):
    with open(fp, encoding="utf-8", errors="replace") as f:
        for i, line in enumerate(f):
            if i >= MAX_LINES: break
            yield line


# ---------------- Claude Code ----------------
def claude():
    a = Agg(); root = HOME / ".claude" / "projects"
    if not root.exists(): return {"status": "not_found"}
    allf = list(root.rglob("*.jsonl"))
    files = recent(allf)
    a.extra["file_kind"]["total_jsonl_found"] = len(allf)
    for fp in files:
        if timed_out(): break
        a.files += 1
        a.extra["file_kind"]["subagent_dir" if "subagents" in fp.parts else "main"] += 1
        msg_rows = defaultdict(list)  # message.id -> list of usage dicts
        req_ids = Counter()
        sess = set()
        for line in lines_of(fp):
            a.lines += 1
            try: o = json.loads(line)
            except Exception: a.bad += 1; continue
            if not isinstance(o, dict): a.bad += 1; continue
            rt = enum(o.get("type"))
            a.rec(rt, o)
            v = o.get("version")
            if isinstance(v, str) and VER_OK.match(v): a.versions[v] += 1
            if o.get("sessionId"): sess.add(o["sessionId"])
            sc = o.get("isSidechain")
            a.extra["isSidechain"][str(sc)] += 1
            if o.get("agentId") is not None: a.extra["agentId_present"][rt] += 1
            if "parentUuid" in o: a.extra["parentUuid"]["null" if o["parentUuid"] is None else "set"] += 1
            m = o.get("message")
            if isinstance(m, dict):
                md = m.get("model")
                if isinstance(md, str) and VER_OK.match(md): a.models[md] += 1
                a.extra["message.role"][enum(m.get("role"))] += 1
                a.extra["message.stop_reason"][enum(m.get("stop_reason"))] += 1
                c = m.get("content")
                if isinstance(c, list):
                    for b in c:
                        if isinstance(b, dict): a.extra["content_block.type"][enum(b.get("type"))] += 1
                u = m.get("usage")
                if isinstance(u, dict) and m.get("id"):
                    msg_rows[m["id"]].append({k: u.get(k) for k in ("input_tokens", "output_tokens",
                        "cache_creation_input_tokens", "cache_read_input_tokens")})
                    if o.get("requestId"): req_ids[o["requestId"]] += 1
        a.extra["sessionIds_per_file"][str(min(len(sess), 5))] += 1
        # duplicate analysis
        d = a.extra["dup"]
        for mid, rows in msg_rows.items():
            d["msg_ids"] += 1; d["usage_rows"] += len(rows)
            if len(rows) > 1:
                d["msg_ids_repeated"] += 1; d["extra_rows"] += len(rows) - 1
                if all(r == rows[0] for r in rows): d["repeat_all_identical"] += 1
                else:
                    outs = [r["output_tokens"] or 0 for r in rows]
                    ins = [(r["input_tokens"], r["cache_read_input_tokens"], r["cache_creation_input_tokens"]) for r in rows]
                    if all(x == ins[0] for x in ins): d["repeat_input_same_output_differs"] += 1
                    else: d["repeat_input_differs"] += 1
                    if outs == sorted(outs): d["repeat_output_nondecreasing"] += 1
                    if max(outs) == outs[-1]: d["repeat_last_is_max_output"] += 1
                # tokens overcount if summing every row
                d["sum_all_output"] += sum(r["output_tokens"] or 0 for r in rows)
                d["sum_dedup_output_last"] += rows[-1]["output_tokens"] or 0
                d["sum_all_cache_read"] += sum(r["cache_read_input_tokens"] or 0 for r in rows)
                d["sum_dedup_cache_read"] += rows[-1]["cache_read_input_tokens"] or 0
            else:
                for k in ("sum_all_output", "sum_dedup_output_last"): d[k] += rows[0]["output_tokens"] or 0
                for k in ("sum_all_cache_read", "sum_dedup_cache_read"): d[k] += rows[0]["cache_read_input_tokens"] or 0
        for r, c in req_ids.items():
            d["request_ids"] += 1
            if c > 1: d["request_ids_repeated"] += 1
        print(f"[claude] {a.files}/{len(files)} files, {a.lines} lines, {time.time()-T0:.0f}s", flush=True)
    return a.dump()


# ---------------- Codex ----------------
def codex():
    a = Agg(); root = HOME / ".codex" / "sessions"
    if not root.exists(): return {"status": "not_found"}
    allf = list(root.rglob("rollout-*.jsonl"))
    files = recent(allf)
    a.extra["file_kind"]["total_rollout_found"] = len(allf)
    for fp in files:
        if timed_out(): break
        a.files += 1
        prev_total = None; d = a.extra["token_count"]
        for line in lines_of(fp):
            a.lines += 1
            try: o = json.loads(line)
            except Exception: a.bad += 1; continue
            if not isinstance(o, dict): a.bad += 1; continue
            p = o.get("payload") if isinstance(o.get("payload"), dict) else {}
            rt = enum(o.get("type")) + ("/" + enum(p.get("type")) if "type" in p else "")
            a.rec(rt, o)
            if o.get("type") == "session_meta":
                for k in ("cli_version", "originator", "source", "model_provider"):
                    v = p.get(k)
                    if isinstance(v, str) and VER_OK.match(v): a.extra["session_meta." + k][v] += 1
                    elif v is not None: a.extra["session_meta." + k][tname(v)] += 1
            if o.get("type") == "turn_context":
                md = p.get("model")
                if isinstance(md, str) and VER_OK.match(md): a.models[md] += 1
            if p.get("type") == "token_count":
                d["events"] += 1
                info = p.get("info")
                d["info_null" if info is None else "info_set"] += 1
                rl = p.get("rate_limits")
                d["rate_limits_absent" if "rate_limits" not in p else ("rate_limits_null" if rl is None else "rate_limits_set")] += 1
                if isinstance(info, dict):
                    tot, last = info.get("total_token_usage"), info.get("last_token_usage")
                    if isinstance(tot, dict) and isinstance(last, dict):
                        if prev_total is not None:
                            dt = {k: (tot.get(k) or 0) - (prev_total.get(k) or 0) for k in tot}
                            if all(v == 0 for v in dt.values()): d["total_unchanged_repeat"] += 1
                            elif all(dt.get(k, 0) == (last.get(k) or 0) for k in tot): d["delta_total_eq_last"] += 1
                            else: d["delta_total_ne_last"] += 1
                            if all(v >= 0 for v in dt.values()): d["total_monotonic"] += 1
                            else: d["total_decreased"] += 1
                        else:
                            d["first_in_file"] += 1
                            if tot == last: d["first_total_eq_last"] += 1
                        prev_total = tot
        print(f"[codex] {a.files}/{len(files)} files, {a.lines} lines, {time.time()-T0:.0f}s", flush=True)
    return a.dump()


# ---------------- Gemini / Antigravity ----------------
def gemini():
    root = HOME / ".gemini"
    if not root.exists(): return {"status": "not_found"}
    a = Agg(); ext = Counter(); cand = []
    deny = re.compile(r"cred|oauth|token|account|secret|key|auth|settings|config", re.I)
    for fp in root.rglob("*"):
        if timed_out(): break
        if not fp.is_file(): continue
        ext[fp.suffix.lower() or "<none>"] += 1
        if fp.suffix.lower() in (".json", ".jsonl") and not deny.search(fp.name):
            low = [x.lower() for x in fp.parts]
            if any(x in ("chats", "conversations", "brain", "sessions", "tmp", "history") for x in low) or fp.name.startswith(("session-", "logs", "checkpoint")):
                cand.append(fp)
    a.extra["file_ext_counts"] = ext
    a.extra["file_kind"]["session_candidates_found"] = len(cand)
    for fp in recent(cand):
        if timed_out(): break
        a.files += 1
        try:
            if fp.suffix.lower() == ".jsonl":
                objs = []
                for line in lines_of(fp):
                    try: objs.append(json.loads(line))
                    except Exception: a.bad += 1
            else:
                with open(fp, encoding="utf-8", errors="replace") as f: top = json.load(f)
                a.rec("<file-root>", top if isinstance(top, dict) else {"_root_list": top})
                objs = top.get("messages", []) if isinstance(top, dict) else (top if isinstance(top, list) else [])
        except Exception:
            a.bad += 1; continue
        for o in objs[:MAX_LINES]:
            a.lines += 1
            if not isinstance(o, dict): continue
            rt = enum(o.get("type") or o.get("role"))
            a.rec(rt, o)
            md = o.get("model")
            if isinstance(md, str) and VER_OK.match(md): a.models[md] += 1
        print(f"[gemini] {a.files} files, {a.lines} records, {time.time()-T0:.0f}s", flush=True)
    return a.dump()


res = {}
for name, fn in (("claude_code", claude), ("codex", codex), ("gemini", gemini)):
    try: res[name] = fn()
    except Exception as e: res[name] = {"status": "error", "error": type(e).__name__}
    if timed_out(): res["_timeout"] = True
res["_elapsed_s"] = round(time.time() - T0, 1)
OUT.parent.mkdir(parents=True, exist_ok=True)
OUT.write_text(json.dumps(res, ensure_ascii=False, indent=1, default=lambda x: dict(x)), encoding="utf-8")
for k, v in res.items():
    if isinstance(v, dict): print(k, {x: v.get(x) for x in ("status", "files", "lines", "bad_lines")})
print("elapsed", res["_elapsed_s"], "->", OUT.name)
