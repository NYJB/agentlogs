# Security policy

usagebench reads local AI coding agent session logs, which can contain secrets.
It has no network code: `doctor`, `audit`, `repro` and `diff` run fully offline.

## Reporting a vulnerability

Please report privately through GitHub:
https://github.com/logwright/usagebench/security/advisories/new

Examples worth reporting:

- a secret pattern that `audit` or `tools/check_leaks.py` misses, or a way to bypass them
- `repro` or `audit --fix` writing a secret value to its output, a backup or a log
- `audit --fix` corrupting or losing a log file

Do not paste real secret values into the report. Describe the shape (prefix, length, context) instead.
I aim to reply within 7 days.

## Supported versions

Only the latest npm release receives fixes.
