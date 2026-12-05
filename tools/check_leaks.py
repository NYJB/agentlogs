"""Scan a fixture folder for leftover personal data. Prints counts only, never the matched text.

Usage: check_leaks.py <folder>   (exit 0 = no hits)
"""
import os, re, sys
from pathlib import Path

USER = re.escape(os.environ.get("USERNAME") or os.environ.get("USER") or "\x00")
CHECKS = {
    "username": re.compile(rf"(?i){USER}"),
    "drive_path": re.compile(r"[A-Za-z]:\\|[A-Za-z]:/"),
    "unix_home": re.compile(r"/Users/|/home/"),
    "email": re.compile(r"[\w.+-]+@[\w-]+\.[\w.]+"),
    "url": re.compile(r"https?://"),
    "api_key": re.compile(r"sk-[A-Za-z0-9_\-]{10,}|ghp_[A-Za-z0-9]{10,}|AIza[0-9A-Za-z_\-]{10,}"),
    "sentence_latin": re.compile(r"(?:[A-Za-z']+[ ,.;:!?]+){3,}[A-Za-z']+"),
    "sentence_hangul": re.compile(r"[가-힣][가-힣 ,.!?]{19,}"),
    "uuid": re.compile(r"[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}"),
    "native_id": re.compile(r"\b(?:msg|req|toolu|resp|call|fc|rs)_[A-Za-z0-9]{12,}"),
}


def scan(folder):
    total = 0
    for fp in sorted(Path(folder).rglob("*.json*")):
        text = fp.read_text(encoding="utf-8", errors="replace")
        hits = {}
        for name, rx in CHECKS.items():
            n = sum(1 for m in rx.finditer(text) if name != "sentence_latin" or len(m.group()) > 20)
            if n: hits[name] = n
        total += sum(hits.values())
        print(f"{fp.relative_to(folder)}: {hits or 'ok'}")
    return total


if __name__ == "__main__":
    t = scan(Path(sys.argv[1]))
    print("TOTAL", t, "PASS" if t == 0 else "FAIL")
    sys.exit(0 if t == 0 else 1)
