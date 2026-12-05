# agentlogs

Anonymized AI coding agent session logs (Claude Code, Codex, antigravity-cli) with expected token totals, for testing usage trackers.

Agent logs repeat usage numbers (Claude Code copies one response's `usage` onto every content block; Codex re-emits
`token_count` events and copies usage into `compacted` records), so a tracker that sums every line overcounts.
These fixtures pin the right totals, and a small reference parser shows the dedup rules.

Status: pre-release (0.x), schema draft.

## Tool compatibility

| tool | version | result | note |
|---|---|---|---|
| ccusage | 20.1.2 | 8/8 | |
| tokscale | 4.24.0 | 8/8 | |
| splitrail | 3.13.1 | 6/8 | edge case found (re-emitted Codex `token_count` events), fix proposed in [Piebald-AI/splitrail#314](https://github.com/Piebald-AI/splitrail/pull/314) |

8 Claude and Codex fixtures, 2 of them synthetic; agy is not compared because none of the three tools reads its
log format. Full numbers: [reports/tool-comparison.md](reports/tool-comparison.md).

## Quick start

```sh
npm i @ginipigi/agentlogs
npx @ginipigi/agentlogs <claude|codex|agy> <file.jsonl>   # prints naive and deduplicated totals
python tools/compare_tools.py                             # from a clone: rerun the tool comparison
```

Next release (0.2.0, not on npm yet): `agentlogs compare [--ccusage <cmd>] [--tokscale <cmd>] [--splitrail <bin>]`
runs the same comparison over the bundled fixtures, prints a scorecard per tool and exits 1 on any mismatch.
From a clone today: `node parser/src/cli.ts compare`.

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
- `fixtures/`: small anonymized real logs, each with an `.expected.json` holding naive and deduplicated totals
  (format: [docs/expected.schema.json](docs/expected.schema.json)).
- `tools/make_fixture.py`: turns a real log into an anonymized fixture and computes its expected totals. It refuses
  (exit 3, no output) when an id field or a kept value holds a key, a path or an e-mail address.
- `tools/check_leaks.py`: scans fixtures for user names, paths, e-mail addresses, URLs, API keys (Anthropic,
  OpenAI, GitHub, AWS, Google, Slack), private keys, sentences and native ids. CI fails on any hit.
- `tools/compare_tools.py`: runs ccusage, tokscale and splitrail on every fixture in a throwaway home and writes
  [reports/tool-comparison.md](reports/tool-comparison.md).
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

| fixture | what it pins |
|---|---|
| `claude/2.1.334_main` | content blocks of one response repeat the same `usage` (dedup by `message.id`) |
| `claude/2.1.335_sidechain` | subagent file, `isSidechain: true` on every line |
| `claude/2.1.335_stream-abort-tool-error` | a response interrupted mid-stream (`stop_reason` null, partial usage) followed by a tool error |
| `claude/synthetic_duplicate-id-partial-usage` | synthetic: first line of a message has a partial usage snapshot, the last one the final usage |
| `codex/0.160.0_compacted` | `compacted` copies of usage records; `token_count` events re-emitted with an unchanged total |
| `codex/0.171.0-alpha.13.2_subagent-forked` | forked subagent: the parent's `session_meta` repeated on line 2 must not replace the file's own |
| `codex/0.173.0-alpha.4.1_basic` | plain session with `token_usage_record` and `token_count` |
| `codex/synthetic_total-reset` | synthetic: re-emitted event, `info: null`, and a cumulative total that goes down |
| `agy/transcript_basic` | antigravity-cli `PLANNER_RESPONSE` steps |

`synthetic_*` fixtures are hand-written because the case was not found in real logs; their `.expected.json`
says `"synthetic": true`. Everything else is cut from a real log.

## Using the fixtures in another tool's CI

Each fixture is a self-contained log. Copy it where your tool looks (for example
`$CLAUDE_CONFIG_DIR/projects/x/<sessionId>.jsonl` or `$CODEX_HOME/sessions/2026/01/01/rollout-...jsonl`), run
your tool, and compare with `dedup` (Claude) or `token_count_dedup` (Codex, if you read `token_count` events).
`tools/compare_tools.py` does exactly this for ccusage, tokscale and splitrail.

## Usage

From npm (the package is `@ginipigi/agentlogs`, the command is `agentlogs`):

```sh
npx @ginipigi/agentlogs claude path/to/session.jsonl
npx @ginipigi/agentlogs codex path/to/rollout-....jsonl
npm install @ginipigi/agentlogs   # then: import { parse, usage } from "@ginipigi/agentlogs"
```

From a clone, Node 23.6 or newer runs the TypeScript source directly (built-in type stripping):

```sh
cd parser
node src/cli.ts claude path/to/session.jsonl
node src/cli.ts codex path/to/rollout-....jsonl
node src/cli.ts agy path/to/transcript.jsonl
npm test   # runs the parser on every fixture and compares with .expected.json
```

CI (`.github/workflows/ci.yml`) runs the build, `npm test`, `tools/check_leaks.py fixtures`,
`tools/test_tools.py` (fault injection for the scanner and the anonymizer) and `tools/verify_independent.py`.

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
- Fixtures cut at 200 lines can end on a `token_usage_record` whose matching `token_count` event was cut off,
  so `dedup` and `token_count_dedup` differ slightly in `codex/0.160.0_compacted`.

## License

MIT, see [LICENSE](LICENSE).
