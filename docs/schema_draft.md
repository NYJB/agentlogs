# usagebench normalized event schema — draft v0

Status: draft, based on structure measurements of real local logs (2026-12-06, made with `tools/inspect_logs.py`).
Scope: one JSONL line = one billable model response (usage event). Content (prompts, outputs, paths, commands) is never copied into the normalized stream.

## Fields

| Field | Type | Required | Notes |
|---|---|---|---|
| `schema` | str | yes | `"usagebench/0"` |
| `agent` | enum | yes | `claude_code`, `codex`, `gemini_antigravity` (extensible) |
| `agent_version` | str \| null | yes | CLI version as written by the agent; null if the log has none |
| `session_id` | str | yes | Agent-native session/thread id |
| `message_id` | str \| null | yes | Id of the model response; dedup key (see rules) |
| `parent_id` | str \| null | no | Parent record/turn id inside the session |
| `parent_session_id` | str \| null | no | For subagent sessions: the spawning session/thread |
| `is_sidechain` | bool | yes | True for subagent / sidechain traffic |
| `timestamp` | str | yes | RFC 3339 UTC |
| `model` | str \| null | yes | Model name as logged |
| `tokens.input` | int | yes | Input tokens as the agent records them (Codex: includes cached, see mapping) |
| `tokens.output` | int | yes | Output tokens, including reasoning if the agent does |
| `tokens.cache_write` | int \| null | yes | null = agent does not report it |
| `tokens.cache_read` | int \| null | yes | |
| `tokens.reasoning` | int \| null | yes | Subset of `output` unless `tokens.reasoning_in_output` is false |
| `tokens.reasoning_in_output` | bool \| null | no | |
| `source_file` | str | yes | Path relative to the agent log root (never absolute; no user dir) |
| `source_line` | int | yes | 1-based line in `source_file` of the record the event was taken from |
| `raw_type` | str | no | Original record type, e.g. `assistant`, `event_msg/token_count` |

Null means "not reported by the agent", 0 means "reported as zero". Parsers must not turn null into 0.

## Mapping

| Field | Claude Code (`projects/**/*.jsonl`) | Codex (`sessions/**/rollout-*.jsonl`) | Gemini antigravity-cli (step jsonl) |
|---|---|---|---|
| source record | `type == "assistant"` with `message.usage` | `type == "token_usage_record"` (preferred); fallback `event_msg` / `payload.type == "token_count"` | `type == "PLANNER_RESPONSE"` |
| agent_version | `version` | first `session_meta.payload.cli_version` (carried forward; a forked session repeats the parent's `session_meta` after its own, ignore it) | none → null |
| session_id | `sessionId` | `session_meta.payload.id`; per record `payload.thread_id` / `payload.session_id` | Open question (file/dir name or envelope `sourceMetadata.conversationId`) |
| message_id | `message.id` (also `requestId`) | `payload.response_id` | none → synthesize `<session>:<step_index>` |
| parent_id | `parentUuid` (`logicalParentUuid` after compaction) | `payload.turn_id` | none |
| parent_session_id | Open question (subagent files live in a `subagents` dir; `agentId`) | `session_meta.payload.parent_thread_id` / `forked_from_id` | `sourceMetadata.rootConversationId` (envelope files only) |
| is_sidechain | `isSidechain` (missing → false) | `session_meta.payload.source.subagent` present | false |
| timestamp | `timestamp` | `timestamp` | `created_at` |
| model | `message.model` | latest `turn_context.payload.model` before the record | `model` |
| tokens.input | `message.usage.input_tokens` | `usage.input_tokens` as recorded (includes `cached_input_tokens`; uncached = input − cache_read) | `input_tokens` |
| tokens.output | `message.usage.output_tokens` | `usage.output_tokens` | `output_tokens` |
| tokens.cache_write | `message.usage.cache_creation_input_tokens` | `usage.cache_write_input_tokens` | null |
| tokens.cache_read | `message.usage.cache_read_input_tokens` | `usage.cached_input_tokens` | `cache_read_tokens` |
| tokens.reasoning | `message.usage.output_tokens_details.thinking_tokens` (99.6% present) | `usage.reasoning_output_tokens` | null |

Claude extras worth keeping later: `cache_creation.ephemeral_5m_input_tokens` / `ephemeral_1h_input_tokens` (price differs by TTL), `server_tool_use.web_search_requests`.

## Dedup rules

1. **Claude: one event per `message.id`.** Measured (30-file sample; the full 11,454-file doctor run gave 4.19x for output): 848 of 1,315 message ids (64.5%) appear on 2+ lines; 1,012 of 2,327 usage lines (43.5%) are repeats; usage on repeated lines was identical in 848/848 cases. Summing every line overstates output tokens 2.04x and cache_read 1.71x. Rule: keep the last line per `message.id`; if usages differ (not observed), keep the one with max `output_tokens` and flag it. A line whose four top-level counters (`input_tokens`, `output_tokens`, `cache_creation_input_tokens`, `cache_read_input_tokens`) are all 0 is ignored: Claude Code 2.1.321 writes such zeroed copies of earlier responses into the session continued after a compaction, with the real numbers left in `usage.cache_creation` and `usage.iterations[0]` (anthropics/claude-code#95555). Across files the original line, seen first, is the one that counts; a zeroed copy must never replace it. Fixture: `claude/2.1.321_compaction-zeroed-usage.{original,continued}`.
2. **Claude: ignore `cost-state`, `system.compactMetadata`, `attachment.usage` for per-event totals.** They are session aggregates or summaries; use only for cross-checking.
3. **Codex: `total_token_usage` is cumulative, `last_token_usage` is the per-response delta.** Measured on 7,450 `token_count` events: total never decreased (7,422/7,422); delta(total) == last in 4,766 (64.2%); total unchanged in 2,656 (35.8%) = re-emitted duplicates; mismatch 0. Rule (fallback path): emit an event only when `total_token_usage` changed; tokens = `last_token_usage`.
4. **Codex: prefer `token_usage_record`, dedup by `response_id`.** It carries `usage` (per response), `turn_token_usage`, `thread_token_usage`. Do not read the copy inside `compacted.payload.latest_token_usage_record` (present in 1,318/1,320 compacted records) or it double-counts.
5. **Codex: rate limits are a separate stream.** `rate_limits` present in 100% of token_count events, `secondary` null in 100%. Not part of the usage event; Open question whether to emit a `rate_limit` event type.
6. **Cross-file:** dedup key = `(agent, session_id, message_id)` across all files, because resumed/forked sessions can copy history.

## Open questions

- Codex: `input_tokens` includes `cached_input_tokens` (resolved 2026-12-05: ccusage 20.1.2, tokscale 4.24.0 and splitrail v3.13.1 all treat cached as a subset of input on the codex fixtures; issue #1). `tokens.input` keeps the raw value; subtract `cache_read` for uncached input.
- Codex: does `token_usage_record` exist in older CLI versions (0.160.0)? If not, the token_count fallback is required.
- Codex: `last_usage_includes_reasoning` appears in 29.1% of token_count events — whether `output_tokens` includes reasoning when the flag is absent.
- Claude: does `output_tokens` include `thinking_tokens`? Set `reasoning_in_output` accordingly.
- Claude: how to link a subagent file to the parent session (`agentId`, dir layout, `derived-from` records).
- Gemini antigravity-cli: session id source, whether PLANNER_RESPONSE tokens are per-call or cumulative, missing version field; 20 unparseable lines in 30 files need a look.
- Gemini CLI (`~/.gemini/tmp/*/chats`) not present on the measuring machine; needs fixtures from elsewhere.
- Whether to emit non-usage events (tool calls, compaction, turn boundaries) in v0 or keep v0 usage-only.
