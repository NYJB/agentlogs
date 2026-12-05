"""Run third-party usage tools on every Claude/Codex fixture and compare their totals with .expected.json.

Usage: compare_tools.py [--splitrail PATH] [--out reports/tool-comparison.md] [--private-out PATH] [--keep]

Tools named in tools/report_exclude.json are left out of --out (one note line instead) and kept in --private-out.

Tools: ccusage and tokscale through `npx -y <tool>@latest` (needs network the first time), splitrail from
--splitrail or PATH. Each fixture gets its own temporary home (HOME, USERPROFILE, CLAUDE_CONFIG_DIR,
CODEX_HOME); a `<case>.original` + `<case>.continued` pair shares one home and is compared with the sum of
both expected files. Tools run one at a time, offline pricing, no retries. The report holds versions and token
numbers only, never paths. splitrail resolves the home through the OS on Windows, so its other analyzers
may read the real home; only its "Claude Code" and "Codex CLI" rows are used.

Expected values in tool terms:
- Claude: `dedup`.
- Codex: the tools read `event_msg/token_count`, so the reference is `token_count_dedup`. ccusage and
  tokscale report input without cached tokens, so expected input = input - cache_read. tokscale reports
  output without reasoning, so its output is compared as output + reasoning. splitrail splits uncached
  input into input + cache_write (estimate, splitrail #300), so it is compared as their sum.
"""
import json, os, shutil, subprocess, sys, tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
NO_WINDOW = getattr(subprocess, "CREATE_NO_WINDOW", 0)
F = ("input", "output", "cache_write", "cache_read", "reasoning")
NPX = "npx.cmd" if os.name == "nt" else "npx"


def run(cmd, env, timeout=300):
    # cwd = the throwaway home: tokscale writes a .tokscale/ folder into the working directory
    r = subprocess.run(cmd, env=env, cwd=env["HOME"], capture_output=True, text=True, encoding="utf-8", errors="replace",
                       timeout=timeout, creationflags=NO_WINDOW)
    if r.returncode != 0:
        raise RuntimeError(f"exit {r.returncode}: {r.stderr.strip()[-300:]}")
    out = r.stdout
    return json.loads(out[out.find("{"):])  # ccusage/tokscale may print a notice first


def place(agent, fixture, home, n=0):
    first = [json.loads(l) for l in fixture.read_text(encoding="utf-8").splitlines() if l.strip()]
    if agent == "claude":
        sid = next((o["sessionId"] for o in first if o.get("sessionId")), "session")
        dst = home / ".claude" / "projects" / "fixture" / (f"{sid}-{n}.jsonl" if n else f"{sid}.jsonl")
    else:
        dst = home / ".codex" / "sessions" / "2026" / "01" / "01" / \
            f"rollout-2026-01-01T00-00-00-0199a000-0000-7000-8000-00000000000{n + 1}.jsonl"
    dst.parent.mkdir(parents=True, exist_ok=True)
    shutil.copyfile(fixture, dst)


def ccusage(agent, env):
    t = run([NPX, "-y", "ccusage@latest", agent, "daily", "--json", "--offline"], env)["totals"]
    return {"input": t["inputTokens"], "output": t["outputTokens"], "cache_write": t["cacheCreationTokens"],
            "cache_read": t["cacheReadTokens"], "reasoning": t.get("reasoningOutputTokens")}


def tokscale(agent, env):
    d = run([NPX, "-y", "tokscale@latest", "models", "--json", "--offline", "--client", agent], env)
    out = {"input": d["totalInput"], "output": d["totalOutput"], "cache_write": d["totalCacheWrite"],
           "cache_read": d["totalCacheRead"], "reasoning": sum(e.get("reasoning") or 0 for e in d["entries"]),
           "messages": d["totalMessages"]}
    if agent == "codex":
        out["output"] += out["reasoning"]  # tokscale output excludes reasoning
    return out


def splitrail(binary):
    def go(agent, env):
        name = {"claude": "Claude Code", "codex": "Codex CLI"}[agent]
        d = run([binary, "stats"], env)
        rows = [a for a in d["analyzer_stats"] if a["analyzer_name"] == name]
        t = dict.fromkeys(F, 0); t["messages"] = 0
        for a in rows:
            for day in a["daily_stats"].values():
                for m in day.get("model_stats", {}).values():
                    t["input"] += m["inputTokens"]; t["output"] += m["outputTokens"]
                    t["cache_write"] += m["cacheCreationTokens"]; t["cache_read"] += m["cacheReadTokens"]
                    t["reasoning"] += m["reasoningTokens"]; t["messages"] += m["messageCount"]
        if agent == "codex":  # estimated split of uncached input (splitrail #300)
            t["input"] += t["cache_write"]; t["cache_write"] = 0
        return t
    return go


def version(cmd):
    try:
        r = subprocess.run(cmd, cwd=tempfile.gettempdir(), capture_output=True, text=True, timeout=300,
                           creationflags=NO_WINDOW)
        return (r.stdout.strip().splitlines() or ["?"])[-1]
    except Exception as e:
        return f"unavailable ({type(e).__name__})"


def expected_in_tool_terms(agent, exp):
    if agent == "claude":
        e = dict(exp["dedup"])
    else:
        e = dict(exp["token_count_dedup"])
        e["input"] -= e["cache_read"]  # uncached input
    return e


def main(argv):
    out = Path(argv[argv.index("--out") + 1]) if "--out" in argv else ROOT / "reports" / "tool-comparison.md"
    sr = argv[argv.index("--splitrail") + 1] if "--splitrail" in argv else shutil.which("splitrail")
    tools = {"ccusage": ccusage, "tokscale": tokscale}
    versions = {"ccusage": version([NPX, "-y", "ccusage@latest", "--version"]),
                "tokscale": version([NPX, "-y", "tokscale@latest", "--version"])}
    if sr:
        tools["splitrail"] = splitrail(sr); versions["splitrail"] = version([sr, "--version"])
    tmp = Path(tempfile.mkdtemp(prefix="usagebench_cmp_"))
    rows, raw = [], {}
    try:
        cases = {}  # <case>.original + <case>.continued -> one case
        for exp_path in sorted(ROOT.glob("fixtures/*/*.expected.json")):
            agent = exp_path.parent.name
            if agent not in ("claude", "codex"):
                continue
            stem = exp_path.name.replace(".expected.json", "")
            key = stem.removesuffix(".original").removesuffix(".continued")
            cases.setdefault((agent, key), []).append(exp_path)
        for (agent, key), members in cases.items():
            name = f"{agent}/{key}"
            home = tmp / key / "home"
            e = dict.fromkeys(F, 0)
            for i, exp_path in enumerate(members):
                place(agent, exp_path.with_name(exp_path.name.replace(".expected.json", ".jsonl")), home, i)
                one = expected_in_tool_terms(agent, json.loads(exp_path.read_text(encoding="utf-8")))
                for k in F:
                    e[k] += one.get(k) or 0
            env = dict(os.environ, HOME=str(home), USERPROFILE=str(home),
                       CLAUDE_CONFIG_DIR=str(home / ".claude"), CODEX_HOME=str(home / ".codex"))
            for tool, fn in tools.items():
                try:
                    got = fn(agent, env)
                except Exception as x:
                    rows.append((name, tool, None, e, f"error: {x}")); continue
                # empty/None totals are a mismatch, never a crash or a silent match
                if not isinstance(got, dict) or all(got.get(k) is None for k in F if k != "reasoning"):
                    rows.append((name, tool, None, e, "diff: no totals reported")); continue
                diff = {k: got[k] - e[k] for k in F if got.get(k) is not None and got[k] != e[k]}
                # Tools that do not report reasoning (None/0 while expected > 0) are noted, not counted as a diff.
                if "reasoning" in diff and not got.get("reasoning"):
                    diff.pop("reasoning")
                rows.append((name, tool, got, e, "match" if not diff else
                             "diff " + ", ".join(f"{k} {v:+d}" for k, v in diff.items())))
                raw[f"{name} {tool}"] = got
                print(name, tool, rows[-1][-1], flush=True)
    finally:
        if "--keep" not in argv:
            shutil.rmtree(tmp, ignore_errors=True)
        else:
            print("kept", tmp)
    fmt = lambda t: "-" if t is None else " / ".join(str(t.get(k) if t.get(k) is not None else "n/a") for k in F)
    # Tools listed in tools/report_exclude.json (tool -> one-line public note) stay out of the public report while a
    # reported issue is open (responsible disclosure); --private-out writes the full table elsewhere.
    excl_file = ROOT / "tools" / "report_exclude.json"
    excluded = json.loads(excl_file.read_text(encoding="utf-8")) if excl_file.exists() else {}

    def write(path, hide):
        vis = {t: v for t, v in versions.items() if t not in hide}
        lines = ["# Tool comparison", "",
                 "Generated by `python tools/compare_tools.py`. Columns: input / output / cache_write / cache_read / reasoning.",
                 "Expected values are in each tool's terms (see the script docstring). `n/a` = the tool does not report it.", "",
                 "Versions: " + ", ".join(vis.values()), ""]
        lines += [f"{t}: {note}" for t, note in hide.items()] + ([""] if hide else [])
        lines += ["| fixture | tool | tool totals | expected | result |", "|---|---|---|---|---|"]
        lines += [f"| {n} | {t} | {fmt(g)} | {fmt(e)} | {r} |" for n, t, g, e, r in rows if t not in hide]
        # Hand-written analysis from "## Findings" on survives a rerun.
        old = path.read_text(encoding="utf-8") if path.exists() else ""
        keep = old[old.index("## Findings"):] if "## Findings" in old else ""
        path.parent.mkdir(parents=True, exist_ok=True)
        nl = chr(10)
        path.write_text(nl.join(lines) + nl + (nl + keep if keep else ""), encoding="utf-8")
        print("wrote", path.relative_to(ROOT) if path.is_relative_to(ROOT) else path)

    write(out, excluded)
    if "--private-out" in argv:
        write(Path(argv[argv.index("--private-out") + 1]), {})
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
