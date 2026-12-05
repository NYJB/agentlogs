# Contributing

Thanks for helping. The most useful contribution is a new fixture: a log from an agent version, or a
log shape (subagents, compaction, resumed sessions), that the repo does not cover yet.

## Never commit raw logs

Session logs contain your prompts, code, file paths, user name and sometimes keys. Only anonymized
fixtures made with `tools/make_fixture.py` go into the repo, and only after `tools/check_leaks.py` reports
`TOTAL 0`. Raw logs, `*.local.json` files and anything with a real path stay on your machine
(`.gitignore` covers the common names, but check `git status` before you commit).

## Adding a fixture

Commands use `python`; on macOS and Linux it may be `python3`.

1. Make the fixture and its expected totals:

   ```sh
   python tools/make_fixture.py claude ~/.claude/projects/<project>/<session>.jsonl fixtures/claude/<version>_<feature>.jsonl
   python tools/make_fixture.py --expected claude fixtures/claude/<version>_<feature>.jsonl
   ```

   Agents: `claude`, `codex`, `agy`. Name the file `<cli version>_<feature>.jsonl`, where the feature says
   what the log shows (`main`, `sidechain`, `compacted`, `basic`, ...).

2. Check for leaks. This must print `TOTAL 0 PASS`:

   ```sh
   python tools/check_leaks.py fixtures
   ```

   If it finds something, fix `make_fixture.py` so the value is redacted, rebuild, and check again. Do not
   hand-edit fixtures. If `make_fixture.py` prints `REFUSED`, an id or kept field holds a key, path or
   e-mail address; do not work around it, open an issue with the field name it printed.

   A case you cannot find in a real log may be added as a hand-written `synthetic_<feature>.jsonl` (fake ids,
   `<redacted>` strings, no real content), with its `.expected.json` made by `make_fixture.py --expected`.

3. Run the parser against all fixtures:

   ```sh
   cd parser && npm test
   python tools/test_tools.py
   ```

   `npm test` runs the TypeScript sources directly, so it needs Node 22.18+ (or 23.6+); Node 20 can
   `npm run build` but not `npm test`.

   If the new fixture fails, either the parser misses a case (fix the parser) or the expected rule in
   `make_fixture.py` is wrong (fix it and explain why in the pull request).

## Maintainer only: rebuild fixtures from pinned sources

Pin each source log in your own `tools/fixture_sources.local.json` (format in
`tools/fixture_sources.example.json`; its entries point to the maintainer's logs and report
`MISSING SOURCE` on any other machine), then run `python tools/build_fixtures.py --check`.
Every fixture should report `SAME`. Contributors skip this step.

## Code changes

Keep changes small, keep the parser free of runtime dependencies, and make `npm test` pass. The fixture
E2E run is the test suite; please do not add unit tests that repeat what it already checks.
