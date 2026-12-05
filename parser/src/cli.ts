#!/usr/bin/env node
// Usage: agentlogs <claude|codex|agy> <file.jsonl>   -> prints JSON totals (naive and dedup)
//        agentlogs compare [--ccusage <cmd>] [--tokscale <cmd>] [--splitrail <bin>]   -> tool scorecard
import { readFileSync } from "node:fs";
import { basename } from "node:path";
import { report } from "./index.ts";
import { compare } from "./compare.ts";

const [agent, file] = process.argv.slice(2);
if (agent === "compare") process.exit(compare(process.argv.slice(3)));
if (!agent || !file) {
  console.error("usage: agentlogs <claude|codex|agy> <file.jsonl>\n" +
    "       agentlogs compare [--ccusage <cmd>] [--tokscale <cmd>] [--splitrail <bin>]");
  process.exit(2);
}
try {
  console.log(JSON.stringify(report(agent, readFileSync(file, "utf8"), { sourceFile: basename(file) }), null, 1));
} catch (e) {
  console.error(String((e as Error).message ?? e));
  process.exit(1);
}
