# Log format changes

What changed in each agent's session log format, per version, as far as it matters for token counting.
Only facts seen in real logs (the fixtures in this repo or local logs of the maintainers) go here; each entry
says where it was measured. Watch this repo (Watch → Custom → Releases) to get notified when a new entry lands.

## Claude Code

### 2.1.321 (measured: `fixtures/claude/2.1.321_compaction-zeroed-usage.{original,continued}`, anthropics/claude-code#95555)
- After a compaction, the continued session repeats assistant rows of the original session (same `message.id`
  and `requestId`) with the 4 top-level counters (`input_tokens`, `output_tokens`, `cache_creation_input_tokens`,
  `cache_read_input_tokens`) set to 0; `usage.cache_creation` and `usage.iterations[0]` keep the original values.
  Such rows bill nothing and must not replace the original; `usagebench doctor` counts them.

### 2.1.334 / 2.1.335 (measured: `fixtures/claude/2.1.334_main`, `2.1.335_*`)
- One line per content block of an API response; every line repeats the same `message.usage`.
  Dedup key: `(sessionId, message.id)`. Measured on the authors' logs: 43.5% of usage lines are repeats.
- Subagent (Task) logs are separate files with `isSidechain: true` on every line.
- A stream interrupted mid-response leaves `stop_reason: null` with partial usage on its lines.

## Codex CLI

### 0.160.0 (measured: `fixtures/codex/0.160.0_compacted`, 18 local sessions)
- Two usage streams: `token_usage_record` (per response, keyed by `response_id`) and `event_msg` `token_count`
  (cumulative `total_token_usage` + per-response `last_token_usage`).
- `compacted` records carry `latest_token_usage_record`, a copy of an earlier record: counting it double counts.
- `token_count` events are re-emitted with an unchanged total (50% of events in the fixture).

### 0.169.0-alpha.11.1 (measured: 1 local session)
- New record type `inter_agent_communication_metadata`; usage records unchanged.

### 0.171.0-alpha.13.2 (measured: `fixtures/codex/0.171.0-alpha.13.2_subagent-forked`, 20 local sessions)
- Subagent sessions: `session_meta.payload.source.subagent` is set; forked sessions carry `forked_from_id` /
  `parent_thread_id` and repeat the parent's `session_meta` on line 2 (only the first one describes the file).

### 0.173.0-alpha.4.1 / 0.173.0 (measured: `fixtures/codex/0.173.0-alpha.4.1_basic`, 23 local sessions)
- No usage-relevant change seen: `token_usage_record` and `token_count` as in 0.171.

## antigravity-cli (agy)

### transcript.jsonl, version not written in the log (measured: `fixtures/agy/transcript_basic`)
- Per-call tokens on `PLANNER_RESPONSE` steps; `CHECKPOINT` records also carry token fields (summaries, do not add).
- No session id, message id, version, cache-write or reasoning counts in the log.
