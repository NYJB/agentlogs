"""Scan a fixture folder for leftover personal data. Prints counts only, never the matched text.

Usage: check_leaks.py <folder>   (exit 0 = no hits)
"""
import os, re, sys
from pathlib import Path

USER = re.escape(os.environ.get("USERNAME") or os.environ.get("USER") or "\x00")
# Secrets, paths and e-mail addresses. make_fixture.py refuses a log when one shows up in a kept field.
SENSITIVE = {
    "drive_path": re.compile(r"[A-Za-z]:\\|[A-Za-z]:/"),
    "unc_path": re.compile(r"\\\\[\w.$-]+\\"),
    "unix_home": re.compile(r"/Users/|/home/|/root/"),
    "email": re.compile(r"[\w.+-]+@[\w-]+\.[\w.]+"),
    "anthropic_key": re.compile(r"sk-ant-[A-Za-z0-9_\-]{20,}"),
    "openai_key": re.compile(r"sk-(?:proj-|svcacct-|admin-)?[A-Za-z0-9_\-]{20,}"),
    "github_token": re.compile(r"\bgh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}"),
    "aws_key": re.compile(r"\b(?:AKIA|ASIA)[0-9A-Z]{16}\b"),
    "google_key": re.compile(r"AIza[0-9A-Za-z_\-]{30,}"),
    "slack_token": re.compile(r"\bxox[abposr]-[A-Za-z0-9-]{10,}"),
    "private_key": re.compile(r"-----BEGIN [A-Z ]*PRIVATE KEY-----"),
}
CHECKS = {
    "username": re.compile(rf"(?i){USER}"),
    **SENSITIVE,
    "url": re.compile(r"https?://"),
    "sentence_latin": re.compile(r"(?:[A-Za-z']+[ ,.;:!?]+){3,}[A-Za-z']+"),
    "sentence_hangul": re.compile(r"[\uac00-\ud7a3][\uac00-\ud7a3 ,.!?]{19,}"),
    "uuid": re.compile(r"[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}"),
    "native_id": re.compile(r"\b(?:msg|req|toolu|resp|call|fc|rs)_[A-Za-z0-9]{12,}"),
    # Claude Code names project dirs after the cwd: /Users/<x>/p -> -Users-<x>-p, C:\Users\<x>\p -> C--Users-<x>-p.
    # The username check above only knows the account running the scan (USER=runner in CI); these catch any name.
    "home_slug": re.compile(r"(?:\b[A-Za-z]-|(?<![\w-]))-(?:Users|home|root)-[^\s\"'/\\-]+"),
    "projects_slug": re.compile(r"projects[/\\]+-?[A-Za-z]-"),
}


def sensitive(text):
    """Names of the SENSITIVE checks that match text (never the matched text itself)."""
    return [name for name, rx in SENSITIVE.items() if rx.search(text)]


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
