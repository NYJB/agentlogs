"""Write manifest.json for the release tarball: one entry per fixture with agent, version, sha256 and expected totals.

Usage: make_manifest.py [--out manifest.json]

Version is the file name prefix (`<cli version>_<feature>.jsonl`); `synthetic_*` and agy fixtures get null.
Expected totals are copied from each `.expected.json` (`dedup`, plus `token_count_dedup` for Codex).
"""
import hashlib, json, sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent


def manifest():
    out = []
    for f in sorted((ROOT / "fixtures").rglob("*.jsonl")):
        exp = json.loads(f.with_name(f.name[:-len(".jsonl")] + ".expected.json").read_text(encoding="utf-8"))
        stem = f.name[:-len(".jsonl")]
        prefix = stem.split("_", 1)[0]
        entry = {
            "path": f.relative_to(ROOT).as_posix(),
            "agent": exp["agent"],
            "version": None if exp.get("synthetic") or not prefix[:1].isdigit() else prefix,
            "synthetic": bool(exp.get("synthetic")),
            "sha256": hashlib.sha256(f.read_bytes()).hexdigest(),
            "expected": {k: exp[k] for k in ("dedup", "token_count_dedup") if k in exp},
        }
        out.append(entry)
    return {"schema": "usagebench-manifest/0", "fixtures": out}


if __name__ == "__main__":
    args = sys.argv[1:]
    dst = Path(args[args.index("--out") + 1]) if "--out" in args else ROOT / "manifest.json"
    m = manifest()
    dst.write_text(json.dumps(m, indent=1) + "\n", encoding="utf-8")
    print(f"{dst.name}: {len(m['fixtures'])} fixtures")
