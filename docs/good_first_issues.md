# Good first issues (drafts)

## 1. Add a build step so the CLI works when installed from npm

Node does not strip TypeScript types for files inside `node_modules`, so `bin: src/cli.ts` will fail once
the package is installed. Add a small build (for example `tsc` as a dev dependency) that emits `dist/*.js`,
and point `main` and `bin` at it.

Acceptance: `npm pack`, install the tarball in an empty folder, and `npx agentlogs claude <fixture>` prints
the same totals as `node src/cli.ts`. `npm test` still passes. No runtime dependencies.

## 2. Settle whether Codex `input_tokens` includes cached tokens

The schema leaves open whether `tokens.input` should be `input_tokens - cached_input_tokens`. Find evidence
(Codex source, docs, or a log where the billed total is known) and update the mapping.

Acceptance: `docs/schema_draft.md` states the answer with a source; the parser and the expected rule agree;
`npm test` passes.

## 3. Fixture for a Codex subagent session

Codex sessions spawned as subagents have `session_meta.payload.source.subagent` and `parent_thread_id`. No
fixture covers this yet.

Acceptance: one new fixture under `fixtures/codex/` with an `.expected.json`, `check_leaks.py fixtures`
reports `TOTAL 0`, and a check in the E2E that `is_sidechain` and `parent_session_id` are set.

## 4. Cross-file dedup

Resumed or forked sessions can copy history into a new file. The schema's rule 6 says the dedup key is
`(agent, session_id, message_id)` across files, but `usage()` only sees one file at a time.

Acceptance: a way to feed records from several files into one `usage()` call, a fixture pair that shares
messages, and expected totals that count each message once.

## 5. Gemini CLI (`~/.gemini/tmp/*/chats`) support

The standard Gemini CLI writes chat JSON files that are not covered. Nobody on the team has them locally.

Acceptance: anonymized fixture made with `make_fixture.py` (new agent name), a documented token rule, parser
support, `check_leaks.py` at `TOTAL 0`, and `npm test` passing.
