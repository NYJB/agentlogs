# agentlogs

Status: **pre-release**. The schema is a draft, the parser is not published to npm, and the API may change.

## The problem

AI coding agents write session logs as JSONL, and those logs hold token usage. Adding up every usage
number you find gives the wrong answer, and the error is large:

- **Claude Code** writes one line per content block (thinking, text, tool call) of a single API response,
  and copies the same `usage` object onto each line. Summing every line overstated output tokens about
  2x (2.04x) and cache reads 1.71x on the logs we measured. The fix is to keep one line per
  `(sessionId, message.id)`.
- **Codex** has two usage streams. `token_usage_record` holds per-response usage, but `compacted`
  records carry a copy of the latest one, so counting both double counts. The older `token_count` events
  carry a cumulative `total_token_usage` plus a per-response `last_token_usage`, and about a third of them
  are re-emitted with an unchanged total; adding `last_token_usage` each time overcounts.
- **Antigravity CLI** (`agy`, Gemini family) writes per-call tokens on `PLANNER_RESPONSE` steps. It has no
  session id, message id, version, cache-write or reasoning counts in the log.

Details and the measurements behind each rule are in [docs/schema_draft.md](docs/schema_draft.md).

## What this repo provides

- `docs/schema_draft.md`: a draft normalized event schema (`agentlogs/0`), one record per billable model
  response, with a field mapping for each agent and the dedup rules.
- `fixtures/`: small anonymized real logs, each with an `.expected.json` holding naive and deduplicated totals.
- `tools/make_fixture.py`: turns a real log into an anonymized fixture and computes its expected totals.
- `tools/check_leaks.py`: scans fixtures for user names, paths, e-mail addresses, URLs, keys, sentences and native ids.
- `tools/build_fixtures.py`: rebuilds every fixture from pinned source paths and checks they come out byte-identical.
- `parser/`: a reference TypeScript parser with no runtime dependencies.

## Fixture format

A fixture is the first 200 lines of a real session log, anonymized: keys, record order, value types,
numbers, booleans, type enums, model names and version strings are kept; ids become consistent fake ids
(`id_fake000001`, `msg_fake000002`, ...); timestamps are shifted so the first one is `2026-01-01T00:00:00Z`;
every other string becomes `<redacted>`.

Next to each `name.jsonl` sits `name.expected.json`:

```json
{
 "agent": "claude",
 "usage_lines": 120,
 "unique_messages": 61,
 "rule": "claude_last_per_message_id",
 "naive": {"input": 0, "output": 0, "cache_write": 0, "cache_read": 0, "reasoning": 0},
 "dedup": {"input": 0, "output": 0, "cache_write": 0, "cache_read": 0, "reasoning": 0}
}
```

`naive` is what summing every usage line gives; `dedup` is the correct total. Codex fixtures also have
`compacted_copies`, `token_count_events`, `token_count_naive` and `token_count_dedup`. Fixture files are
named `<cli version>_<feature>.jsonl`; agy logs have no version, so its fixture is `transcript_basic.jsonl`.

## Usage

Requires Node 23.6 or newer (TypeScript runs through Node's built-in type stripping).

```sh
cd parser
node src/cli.ts claude path/to/session.jsonl
node src/cli.ts codex path/to/rollout-....jsonl
node src/cli.ts agy path/to/transcript.jsonl
npm test   # runs the parser on every fixture and compares with .expected.json
```

From code:

```ts
import { parse, usage } from "./parser/src/index.ts";
const records = parse("claude", text, { sourceFile: "session.jsonl" });
usage("claude", records, { dedup: true });   // {input, output, cache_write, cache_read, reasoning}
usage("codex", records, { dedup: true, source: "token_count" });   // Codex fallback path
```

`npm test` writes `parser/e2e_result.json` with the result for each fixture.

## Known gaps

- Codex `tokens.input` is the raw `input_tokens`, which already includes `cache_read` (ccusage, tokscale and
  splitrail all treat it that way; issue #1). Uncached input = `input - cache_read`.
- agy: whether `input_tokens` includes `cache_read_tokens` is unknown; the session id must be passed in
  (it comes from the `brain/<id>` folder name).
- The npm `bin` points at a `.ts` file. Node refuses to strip types inside `node_modules`, so a build step is
  needed before publishing.

## License

MIT, see [LICENSE](LICENSE).
