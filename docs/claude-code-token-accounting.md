# How Claude Code records tokens

What a token tracker has to know about Claude Code transcripts (`~/.claude/projects/**/*.jsonl`) to count
usage once. Numbers come from the fixtures in this repo and one real machine's logs; prices from Anthropic's
page, read on the date given.

## 1. One response, several lines, the same `usage`

Claude Code writes one transcript line per content block of an assistant response (thinking, text, each
tool call). Every one of those lines carries the same `message.id` and a copy of the same `message.usage`
object. Summing every line therefore counts a response once per block.

Rule used by usagebench (and the `.expected.json` files): per `(sessionId, message.id)`, keep the last line
that has usage, and sum those. On one real machine (`usagebench doctor`), summing every line instead gave
4.19x the output tokens (722,103,885 vs 172,194,090) and 4.24x the cache reads. See
[why-usage-trackers-disagree.md](why-usage-trackers-disagree.md) for how individual trackers handle this.

## 2. Four input-side counters, four prices

`usage` has four counters that are billed differently and must not be added into one "input" number:

| field | meaning |
|---|---|
| `input_tokens` | uncached input |
| `cache_creation_input_tokens` | input written to the prompt cache |
| `cache_read_input_tokens` | input read from the prompt cache |
| `output_tokens` | output, thinking included |

Relative to the base input price, Anthropic lists a 5-minute cache write at 1.25x, a 1-hour cache write at
2x, and a cache read at 0.1x on most models (some newer models lower, see the footnotes on the page).
Source: [Anthropic pricing, prompt caching](https://platform.claude.com/docs/en/about-claude/pricing), read
2026-12-06. Prices change; take the multipliers from that page, not from this file.

Cache reads are usually the largest counter by far, so a tracker that repeats them (section 1) or prices them
as plain input overstates cost much more than token counts suggest.

## 3. Zeroed copies after compaction (anthropics/claude-code#95555)

Reproduced on Claude Code 2.1.321: when a session is continued after compaction, the new file can repeat an
earlier `message.id` with all four top-level counters at 0, while `usage.cache_creation` or
`usage.iterations[0]` still holds non-zero numbers (and thinking tokens may still be present).

These rows bill nothing. If they replace the original under "last line wins", the original response's tokens
disappear; if their leftover fields are summed, thinking tokens are counted twice. usagebench skips a row
whose four top-level counters are all 0 when deduplicating, and does not count it as a message.
Fixture pair: `fixtures/claude/2.1.321_compaction-zeroed-usage.original.jsonl` + `.continued.jsonl`.
`usagebench doctor` reports how many such rows a machine has.

## 4. Transcripts are deleted after `cleanupPeriodDays`

Claude Code deletes transcripts (and other application data) older than `cleanupPeriodDays`, default 30,
in a background sweep after a session starts, without a message
([settings reference](https://code.claude.com/docs/en/settings-reference#cleanupperioddays), read
2026-12-06). The age is the file's modification time (anthropics/claude-code#62250), so copying or touching
files does not protect them, and a long-idle session's tokens drop out of every tracker that reads the logs.

The documented minimum is 1; `0` fails validation, and the docs suggest a large value such as 3650 for long
retention. Older versions accepted 0 and then stopped writing transcripts at all
(anthropics/claude-code#23710), which leaves trackers with nothing to read.

`usagebench doctor` reads `settings.json` (under `CLAUDE_CONFIG_DIR` when set, else `~/.claude`) without
changing it: it warns when `cleanupPeriodDays` is 0, and when the key is unset it notes how many transcript
files are already 25+ days old.

## 5. Summary for tracker authors

- Deduplicate by `(sessionId, message.id)`, last line with non-zero top-level usage wins.
- Keep the four counters separate and price each with its own multiplier.
- Expect history to vanish after 30 days unless the user raised `cleanupPeriodDays`.
- Check against the fixtures: `npx usagebench compare --ccusage <cmd>` or the release `fixtures.tar.gz`.
