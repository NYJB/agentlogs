# Why usage trackers disagree

Two trackers reading the same Claude Code or Codex logs can report different token totals. Three causes were
measured on real logs; each has a pinned fixture in `fixtures/` with the correct totals in its `.expected.json`.

## 1. Claude Code writes one row per content block, each repeating the full usage

A response with thinking, text and a tool call is written as several JSONL lines. Every line carries the same
`message.id`, the same `requestId` and the full `usage` object of the whole response, not a share of it.

Measured: `usagebench doctor` on one machine's logs (11,454 files under `~/.claude/projects`, 2026-12-06): summing
every usage line overstates Claude output tokens 4.19x (722,103,885 vs 172,194,090) and cache reads 4.24x.

What a correct parser does: count each response once. usagebench keys on `(sessionId, message.id)` and keeps the
last line of a message, because a stream can write a partial usage snapshot first and the final usage last
(`claude/synthetic_duplicate-id-partial-usage`).

Fixture: `claude/2.1.334_main`.

## 2. Compaction copies with zeroed top-level counters (Claude Code 2.1.321)

After a compaction, the continued session file can repeat assistant rows of the original session. In 2.1.321 these
copies keep the original `message.id` and `requestId`, but `input_tokens`, `output_tokens`,
`cache_creation_input_tokens` and `cache_read_input_tokens` are all 0, while `usage.cache_creation`,
`usage.iterations[0]` and `output_tokens_details.thinking_tokens` still hold the original numbers. Reported upstream:
see anthropics/claude-code#95555.

What a correct parser does: a row whose four top-level counters are all 0 bills nothing (a real response always has
input or cache tokens), so it is skipped. Across files the original row, seen first, is the one that counts; a
zeroed copy must not replace it, and its nested numbers must not be added on top of it. The two files together
count the response once: input 2, output 1,637, cache write 7,765, cache read 239,131, reasoning 795.

Fixture: `claude/2.1.321_compaction-zeroed-usage.original` and `.continued` (a two-file case).
`usagebench doctor` prints how many such rows your logs hold.

## 3. Codex re-emits `token_count` events with an unchanged total

Codex `event_msg/token_count` events carry a cumulative `total_token_usage` and a per-response
`last_token_usage`. Many events are re-emitted with the same total; adding `last_token_usage` each time counts the
same response again.

Measured: on 77 local Codex sessions, 7,836 of 19,825 `token_count` events (39.5%) repeat an unchanged total; summing
`last_token_usage` on every event overstates output 1.09x and input 1.66x.

What a correct parser does: add `last_token_usage` only when `total_token_usage` changed from the previous event of
the same file. A fix along these lines has been proposed upstream to one tracker.

Fixtures: `codex/0.160.0_compacted`, `codex/synthetic_total-reset`.

## Check your own tracker

```sh
npx usagebench doctor                    # how much a naive sum would overcount on your logs
npx usagebench compare --ccusage "npx -y ccusage@latest"   # a tracker vs the bundled fixtures
```

Rules and measurements in detail: [schema_draft.md](schema_draft.md).
