// `usagebench audit [--latest] [--quiet] [--fix [--yes]]`: look for plaintext secrets in the local agent logs.
// Prints type, file (relative to the log root), line and a masked preview (first 4 chars + length), never a value.
// Without --fix nothing is written. --fix is a dry run unless --yes is given; with --yes each affected file is
// copied to <file>.usagebench.bak, rewritten through a temp file + rename, and re-scanned.
// Files are handled one at a time and read line by line (no size cap, no whole-file text kept in memory).
import { closeSync, copyFileSync, existsSync, openSync, readSync, renameSync, rmSync, writeSync } from "node:fs";
import { StringDecoder } from "node:string_decoder";
import { logFiles, progress, LOG_AGENTS, type LogFile } from "./logs.ts";
import { findSecrets, type Hit } from "./secrets.ts";

const ACTIVE_MS = 10 * 60 * 1000;  // a file written in the last 10 minutes may belong to a running session

// Lines of a file without the "\n" ("\r" stays on the line); `last` is true for a final line with no "\n".
function* lines(path: string): Generator<{ text: string; last: boolean }> {
  const fd = openSync(path, "r"), buf = Buffer.alloc(4 << 20), dec = new StringDecoder("utf8");
  let rest = "";
  try {
    for (let n; (n = readSync(fd, buf, 0, buf.length, null)) > 0;) {
      const parts = (rest + dec.write(buf.subarray(0, n))).split("\n");
      rest = parts.pop()!;
      for (const p of parts) yield { text: p, last: false };
    }
  } finally { closeSync(fd); }
  rest += dec.end();
  if (rest) yield { text: rest, last: true };
}

// Hits per line number (1-based); only lines with a real (non-placeholder) secret are kept.
function scan(path: string): { hits: Map<number, Hit[]>; placeholders: number } {
  const hits = new Map<number, Hit[]>();
  let placeholders = 0, ln = 0;
  for (const { text } of lines(path)) {
    ln++;
    const all = findSecrets(text), real = all.filter((h) => !h.placeholder);
    placeholders += all.length - real.length;
    if (real.length) hits.set(ln, real);
  }
  return { hits, placeholders };
}

// Replace each hit with [REDACTED:<type>], widened so it never cuts a JSON escape (\" \\ \n \uXXXX) in half;
// returns null if the line would stop being valid JSON.
function redactLine(line: string, hits: Hit[]): string | null {
  const esc = [...line.matchAll(/\\(?:u[0-9a-fA-F]{4}|[^])/g)].map((m) => [m.index!, m.index! + m[0].length]);
  let out = line;
  for (const h of [...hits].sort((a, b) => b.index - a.index)) {
    let s = h.index, e = h.index + h.length;
    for (const [a, b] of esc) { if (a < s && s < b) s = a; if (a < e && e < b) e = b; }
    out = out.slice(0, s) + `[REDACTED:${h.type}]` + out.slice(e);
  }
  try { JSON.parse(out); } catch { return null; }
  return out;
}

export function audit(args: string[]): number {
  const fix = args.includes("--fix"), yes = args.includes("--yes");
  const latest = args.includes("--latest"), quiet = args.includes("--quiet");
  if (latest && fix) { console.error("usagebench audit: --latest is read-only; run audit --fix without --latest to redact"); return 2; }
  let files: (LogFile & { agent: string })[] = LOG_AGENTS.flatMap((a) => logFiles(a).map((f) => ({ ...f, agent: a })));
  // --latest: only the most recently modified session file of either agent (e.g. from a Claude Code Stop hook)
  if (latest) files = files.reduce<typeof files>((b, f) => (!b.length || f.mtimeMs > b[0].mtimeMs ? [f] : b), []);
  // --quiet: nothing on stdout; on findings one stderr line per type (counts only, no path, no preview)
  const log = quiet ? (_: string) => {} : (s: string) => console.log(s);
  log("usagebench audit: read-only scan" + (fix ? (yes ? " + redaction (--fix --yes)" : " (--fix dry run: nothing is written)") : "")
    + `; ${files.length} log files`);
  const byType = new Map<string, number>();
  let placeholders = 0, skipped = 0, findings = 0, n = 0, fixed = 0, failed = 0;
  const prog = progress(files.length);
  for (const f of files) {
    prog.tick(++n);
    let r;
    try { r = scan(f.path); } catch { skipped++; continue; }
    placeholders += r.placeholders;
    if (!r.hits.size) continue;
    let count = 0;
    for (const [ln, hs] of r.hits) for (const h of hs) {
      count++; findings++;
      byType.set(h.type, (byType.get(h.type) ?? 0) + 1);
      log(`  ${f.agent}:${f.rel}:${ln}  ${h.type}  ${h.preview}`);
    }
    if (!fix) continue;
    // this file now, before the next one is read
    const tag = `${f.rel}: ${count} secret(s)`;
    if (Date.now() - f.mtimeMs < ACTIVE_MS) { log(`  skip (modified < 10 min ago, session may be active) ${tag}`); continue; }
    const bak = f.path + ".usagebench.bak", tmp = f.path + ".usagebench.tmp";
    if (existsSync(bak)) { log(`  skip (backup already exists) ${tag}`); failed++; continue; }
    let broken = false, fd: number | null = null;
    try {
      if (yes) fd = openSync(tmp, "w");
      let ln = 0;
      for (const { text, last } of lines(f.path)) {
        const hs = r.hits.get(++ln);
        const out = hs ? redactLine(text, hs) : text;
        if (out === null) { broken = true; break; }
        if (fd !== null) writeSync(fd, last ? out : out + "\n");
      }
    } catch (e) {
      if (fd !== null) closeSync(fd);
      rmSync(tmp, { force: true });
      log(`  failed ${tag}: ${(e as Error).message.split("\n")[0]}`); failed++; continue;
    }
    if (fd !== null) closeSync(fd);
    if (broken) { rmSync(tmp, { force: true }); log(`  skip (redaction would break JSON) ${tag}`); failed++; continue; }
    if (!yes) { log(`  would redact ${tag}`); continue; }
    try {
      copyFileSync(f.path, bak);
      renameSync(tmp, f.path);
    } catch (e) {
      rmSync(tmp, { force: true });
      log(`  failed ${tag}: ${(e as Error).message.split("\n")[0]}`); failed++; continue;
    }
    const again = scan(f.path).hits.size;
    if (again) {
      copyFileSync(bak, f.path); rmSync(bak, { force: true });
      log(`  restored original, re-scan still found secrets on ${again} line(s) ${tag}`); failed++; continue;
    }
    fixed++;
    log(`  redacted ${tag} (original kept at ${f.rel}.usagebench.bak; delete it once checked)`);
  }
  prog.done();
  log(`\nfindings: ${findings}` + (findings ? ` (${[...byType].map(([t, c]) => `${t} ${c}`).join(", ")})` : "")
    + `; ignored as example/placeholder values: ${placeholders}` + (skipped ? `; files skipped (unreadable): ${skipped}` : ""));
  if (quiet) for (const [t, c] of byType)
    console.error(`usagebench audit: ${c} ${t} in ${latest ? `the latest ${files[0].agent} session log` : "your agent logs"} (masked; run "usagebench audit${latest ? " --latest" : ""}" for line numbers)`);
  if (!fix || !findings) return findings ? 1 : 0;
  log(yes ? `redacted files: ${fixed}, failed or skipped: ${failed}` : "dry run: rerun with --fix --yes to redact");
  return 1;
}
