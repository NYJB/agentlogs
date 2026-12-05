# Good first issues (drafts)

## 1. Settle whether Codex `input_tokens` includes cached tokens

The schema leaves open whether `tokens.input` should be `input_tokens - cached_input_tokens`. Find evidence
(Codex source, docs, or a log where the billed total is known) and update the mapping.

Acceptance: `docs/schema_draft.md` states the answer with a source; the parser and the expected rule agree;
`npm test` passes.

## 2. Cross-file dedup

Resumed or forked sessions can copy history into a new file. The schema's rule 6 says the dedup key is
`(agent, session_id, message_id)` across files, but `usage()` only sees one file at a time.

Acceptance: a way to feed records from several files into one `usage()` call, a fixture pair that shares
messages, and expected totals that count each message once.

## 3. Gemini CLI (`~/.gemini/tmp/*/chats`) support

The standard Gemini CLI writes chat JSON files that are not covered. Nobody on the team has them locally.

Acceptance: anonymized fixture made with `make_fixture.py` (new agent name), a documented token rule, parser
support, `check_leaks.py` at `TOTAL 0`, and `npm test` passing.
