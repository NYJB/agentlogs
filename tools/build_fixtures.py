"""Rebuild every fixture from pinned source logs, so the same inputs always give the same fixtures.

Usage: build_fixtures.py [--check] [--sources tools/fixture_sources.local.json]

Sources file (kept local, never committed, because real paths contain the user name):
  {"fixtures": [{"agent": "claude", "source": "~/.claude/projects/.../x.jsonl",
                 "out": "claude/2.1.334_main.jsonl", "max_lines": 200}, ...]}
`source` may use ~ and %VARS%. See tools/fixture_sources.example.json.

Each fixture is built in a temp dir, then compared byte for byte (fixture + .expected.json)
with the copy in fixtures/. --check only reports; without it, changed or new files are written.
Exit 1 if a source is missing, or with --check if anything differs.
"""
import json, os, shutil, sys, tempfile
from pathlib import Path

import make_fixture as mf

ROOT = Path(__file__).resolve().parent.parent
FX = ROOT / "fixtures"


def main(argv):
    check = "--check" in argv
    src_file = Path(argv[argv.index("--sources") + 1]) if "--sources" in argv else ROOT / "tools" / "fixture_sources.local.json"
    entries = json.loads(src_file.read_text(encoding="utf-8"))["fixtures"]
    tmp = Path(tempfile.mkdtemp(prefix="usagebench_fx_"))
    bad = 0
    try:
        for e in entries:
            src = Path(os.path.expandvars(os.path.expanduser(e["source"])))
            if not src.is_file():
                print(f"{e['out']}: MISSING SOURCE"); bad += 1; continue
            dst = tmp / e["out"]
            mf.make(e["agent"], src, dst, e.get("max_lines", 200))
            mf.expected(e["agent"], dst)
            for name in (Path(e["out"]).name, Path(e["out"]).name.removesuffix(".jsonl") + ".expected.json"):
                new, old = dst.with_name(name), (FX / e["out"]).with_name(name)
                state = "NEW" if not old.exists() else "SAME" if old.read_bytes() == new.read_bytes() else "DIFF"
                print(f"{e['agent']}/{name}: {state}")
                if state != "SAME":
                    if check: bad += 1
                    else:
                        old.parent.mkdir(parents=True, exist_ok=True); shutil.copyfile(new, old)
    finally:
        shutil.rmtree(tmp, ignore_errors=True)
    return 1 if bad else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
