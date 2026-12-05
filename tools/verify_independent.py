"""Independent third computation of fixture totals, written from README.md and docs/schema_draft.md only.

For every fixture it computes naive and dedup totals, then compares them with the fixture's
.expected.json and with the TypeScript parser CLI (`node parser/dist/cli.js <agent> <file>`, or `parser/src/cli.ts` before a build).
Exit code 0 only if all three agree on every fixture.

    python tools/verify_independent.py
"""
import json
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
KEYS = ("input", "output", "cache_write", "cache_read", "reasoning")


def zero():
    return dict.fromkeys(KEYS, 0)


def add(acc, vals):
    for k in KEYS:
        acc[k] += vals[k] or 0


def claude_tokens(u):
    # schema_draft.md mapping, Claude Code column
    return {
        "input": u.get("input_tokens", 0),
        "output": u.get("output_tokens", 0),
        "cache_write": u.get("cache_creation_input_tokens", 0),
        "cache_read": u.get("cache_read_input_tokens", 0),
        "reasoning": (u.get("output_tokens_details") or {}).get("thinking_tokens", 0),
    }


def codex_tokens(u):
    # README "Known gaps": tokens.input is the raw input_tokens (no cache subtraction)
    return {
        "input": u.get("input_tokens", 0),
        "output": u.get("output_tokens", 0),
        "cache_write": u.get("cache_write_input_tokens", 0),
        "cache_read": u.get("cached_input_tokens", 0),
        "reasoning": u.get("reasoning_output_tokens", 0),
    }


def compute(agent, path):
    recs = [json.loads(l) for l in path.read_text(encoding="utf-8").splitlines() if l.strip()]
    naive, dedup = zero(), zero()
    out = {"naive": naive, "dedup": dedup}
    if agent == "claude":
        # one usage line per content block; keep the last line per (sessionId, message.id)
        last = {}
        for r in recs:
            m = r.get("message") if isinstance(r.get("message"), dict) else None
            if r.get("type") != "assistant" or not m or not m.get("usage"):
                continue
            t = claude_tokens(m["usage"])
            add(naive, t)
            if t["input"] == t["output"] == t["cache_write"] == t["cache_read"] == 0:
                continue  # schema_draft rule 1: a zeroed copy never replaces the original line
            last[(r.get("sessionId"), m.get("id"))] = t
        for t in last.values():
            add(dedup, t)
        out["usage_lines"] = sum(1 for r in recs if r.get("type") == "assistant" and (r.get("message") or {}).get("usage"))
        out["unique_messages"] = len(last)
    elif agent == "codex":
        # preferred stream: token_usage_record by response_id; compacted copies counted only in naive
        seen = {}
        copies = 0
        tc_naive, tc_dedup = zero(), zero()
        prev_total = None
        tc_events = 0
        for r in recs:
            p = r.get("payload") if isinstance(r.get("payload"), dict) else {}
            if r.get("type") == "token_usage_record":
                t = codex_tokens(p["usage"])
                add(naive, t)
                seen[p.get("response_id")] = t
            elif r.get("type") == "compacted":
                cp = p.get("latest_token_usage_record")
                if cp:
                    copies += 1
                    u = cp.get("usage") or (cp.get("payload") or {}).get("usage")
                    if u:
                        add(naive, codex_tokens(u))
            elif r.get("type") == "event_msg" and p.get("type") == "token_count" and p.get("info"):
                tc_events += 1
                info = p["info"]
                lt = codex_tokens(info["last_token_usage"])
                add(tc_naive, lt)
                total = json.dumps(info.get("total_token_usage"), sort_keys=True)
                if total != prev_total:  # fallback rule: emit only when total changed
                    add(tc_dedup, lt)
                prev_total = total
        for t in seen.values():
            add(dedup, t)
        out.update(usage_lines=sum(1 for r in recs if r.get("type") == "token_usage_record"),
                   unique_messages=len(seen), compacted_copies=copies, token_count_events=tc_events,
                   token_count_naive=tc_naive, token_count_dedup=tc_dedup)
    elif agent == "agy":
        # per-call tokens on PLANNER_RESPONSE steps; other records with token fields (CHECKPOINT summaries)
        # count only in naive. No cache-write / reasoning in the log.
        n = 0
        for r in recs:
            if not isinstance(r.get("input_tokens"), int):
                continue
            t = {"input": r.get("input_tokens", 0), "output": r.get("output_tokens", 0),
                 "cache_write": 0, "cache_read": r.get("cache_read_tokens", 0), "reasoning": 0}
            add(naive, t)
            if r.get("type") == "PLANNER_RESPONSE":
                n += 1
                add(dedup, t)
        out.update(usage_lines=n, unique_messages=n)
    return out


def parser_cli(agent, path):
    # the built CLI (what npm ships) when present, else the TypeScript source (Node >= 23.6)
    cli = "dist/cli.js" if (ROOT / "parser" / "dist" / "cli.js").exists() else "src/cli.ts"
    r = subprocess.run(["node", cli, agent, str(path)], cwd=ROOT / "parser", capture_output=True,
                       text=True, encoding="utf-8", timeout=60, creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
    return json.loads(r.stdout) if r.returncode == 0 else {"error": r.stderr.strip()[:200]}


def main():
    ok = True
    rows = []
    for exp_path in sorted((ROOT / "fixtures").glob("*/*.expected.json")):
        agent = exp_path.parent.name
        log = exp_path.with_name(exp_path.name.replace(".expected.json", ".jsonl"))
        mine = compute(agent, log)
        exp = json.loads(exp_path.read_text(encoding="utf-8"))
        cli = parser_cli(agent, log)
        diffs = []
        for k, v in mine.items():
            if k in exp and exp[k] != v:
                diffs.append(f"expected.{k}: {exp[k]} != {v}")
        for k in ("naive", "dedup"):
            if cli.get(k) != mine[k]:
                diffs.append(f"parser.{k}: {cli.get(k, cli)} != {mine[k]}")
        ok &= not diffs
        rows.append({"fixture": f"{agent}/{log.name}", "naive": mine["naive"], "dedup": mine["dedup"],
                     "agree": not diffs, "diffs": diffs})
    print(json.dumps(rows, indent=1))
    print("PASS 3/3" if ok else "FAIL")
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main())
