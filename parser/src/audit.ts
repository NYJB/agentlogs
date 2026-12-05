// `usagebench audit [--fix [--yes]]`: look for plaintext secrets in the local agent logs.
// Prints type, file (relative to the log root), line and a masked preview (first 4 chars + length), never a value.
// Without --fix nothing is written. --fix is a dry run unless --yes is given; with --yes each affected file is
// copied to <file>.usagebench.bak, rewritten through a temp file + rename, and re-scanned.
import { copyFileSync, existsSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { logFiles, progress, readText, LOG_AGENTS, type LogFile } from "./logs.ts";
import { findSecrets, type Hit } from "./secrets.ts";

const ACTIVE_MS = 10 * 60 * 1000;  // a file written in the last 10 minutes may belong to a running session

function lineStarts(text: string): number[] {
  const s = [0];
  for (let i = text.indexOf("\n"); i !== -1; i = text.indexOf("\n", i + 1)) s.push(i + 1);
  return s;
}

function lineOf(starts: number[], index: number): number {
  let lo = 0, hi = starts.length - 1;
  while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (starts[mid] <= index) lo = mid; else hi = mid - 1; }
  return lo + 1;
}

// Replace each hit with [REDACTED:<type>]; returns null if any touched line would stop being valid JSON.
function redact(text: string, hits: Hit[]): string | null {
  let out = text;
  for (const h of [...hits].sort((a, b) => b.index - a.index))
    out = out.slice(0, h.index) + `[REDACTED:${h.type}]` + out.slice(h.index + h.length);
  const before = new Set(text.split("\n"));
  for (const l of out.split("\n")) {
    if (!l.trim() || before.has(l)) continue;
    try { JSON.parse(l); } catch { return null; }
  }
  return out;
}

export function audit(args: string[]): number {
  const fix = args.includes("--fix"), yes = args.includes("--yes");
  const files: (LogFile & { agent: string })[] = LOG_AGENTS.flatMap((a) => logFiles(a).map((f) => ({ ...f, agent: a })));
  console.log("usagebench audit: read-only scan" + (fix ? (yes ? " + redaction (--fix --yes)" : " (--fix dry run: nothing is written)") : "")
    + `; ${files.length} log files`);
  const byType = new Map<string, number>();
  let placeholders = 0, skipped = 0, findings = 0, n = 0;
  const fixPlan: { f: LogFile; text: string; hits: Hit[] }[] = [];
  const prog = progress(files.length);
  for (const f of files) {
    prog.tick(++n);
    const text = readText(f);
    if (text === null) { skipped++; continue; }
    const all = findSecrets(text);
    const hits = all.filter((h) => !h.placeholder);
    placeholders += all.length - hits.length;
    if (!hits.length) continue;
    const starts = lineStarts(text);
    for (const h of hits) {
      findings++;
      byType.set(h.type, (byType.get(h.type) ?? 0) + 1);
      console.log(`  ${f.agent}:${f.rel}:${lineOf(starts, h.index)}  ${h.type}  ${h.preview}`);
    }
    if (fix) fixPlan.push({ f, text, hits });
  }
  prog.done();
  console.log(`\nfindings: ${findings}` + (findings ? ` (${[...byType].map(([t, c]) => `${t} ${c}`).join(", ")})` : "")
    + `; ignored as example/placeholder values: ${placeholders}` + (skipped ? `; files skipped (unreadable or > size cap): ${skipped}` : ""));
  if (!fix || !findings) return findings ? 1 : 0;

  let fixed = 0, failed = 0;
  for (const { f, text, hits } of fixPlan) {
    const tag = `${f.rel}: ${hits.length} secret(s)`;
    if (Date.now() - f.mtimeMs < ACTIVE_MS) { console.log(`  skip (modified < 10 min ago, session may be active) ${tag}`); continue; }
    const bak = f.path + ".usagebench.bak";
    if (existsSync(bak)) { console.log(`  skip (backup already exists) ${tag}`); failed++; continue; }
    const out = redact(text, hits);
    if (out === null) { console.log(`  skip (redaction would break JSON) ${tag}`); failed++; continue; }
    if (!yes) { console.log(`  would redact ${tag}`); continue; }
    const tmp = f.path + ".usagebench.tmp";
    try {
      copyFileSync(f.path, bak);
      writeFileSync(tmp, out, "utf8");
      renameSync(tmp, f.path);
    } catch (e) {
      rmSync(tmp, { force: true });
      console.log(`  failed ${tag}: ${(e as Error).message.split("\n")[0]}`); failed++; continue;
    }
    const again = findSecrets(readText({ ...f, size: 0 }) ?? "").filter((h) => !h.placeholder);
    if (again.length) {
      copyFileSync(bak, f.path); rmSync(bak, { force: true });
      console.log(`  restored original, re-scan still found ${again.length} ${tag}`); failed++; continue;
    }
    fixed++;
    console.log(`  redacted ${tag} (original kept at ${f.rel}.usagebench.bak; delete it once checked)`);
  }
  console.log(yes ? `\nredacted files: ${fixed}, failed or skipped: ${failed}` : "\ndry run: rerun with --fix --yes to redact");
  return 1;
}
