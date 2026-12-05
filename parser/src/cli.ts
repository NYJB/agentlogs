#!/usr/bin/env node
// Usage: agentlogs <claude|codex|agy> <file.jsonl>   -> prints JSON totals (naive and dedup)
import { readFileSync } from "node:fs";
import { basename } from "node:path";
import { report } from "./index.ts";

const [agent, file] = process.argv.slice(2);
if (!agent || !file) {
  console.error("usage: agentlogs <claude|codex|agy> <file.jsonl>");
  process.exit(2);
}
try {
  console.log(JSON.stringify(report(agent, readFileSync(file, "utf8"), { sourceFile: basename(file) }), null, 1));
} catch (e) {
  console.error(String((e as Error).message ?? e));
  process.exit(1);
}
