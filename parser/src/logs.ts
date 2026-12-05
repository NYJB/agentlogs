// Where agent logs live, and reading them without trusting them. Read-only: nothing here writes.
// Defaults (same on Windows, macOS and Linux, under the user's home):
//   Claude Code: ~/.claude/projects and ~/.config/claude/projects; CLAUDE_CONFIG_DIR (comma-separated) overrides.
//   Codex: ~/.codex/sessions (and archived_sessions); CODEX_HOME overrides ~/.codex.
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, relative } from "node:path";
import { parse, type UsageRecord } from "./index.ts";

export type LogAgent = "claude" | "codex";
export const LOG_AGENTS: LogAgent[] = ["claude", "codex"];

// Files above this size are skipped by the scanners (counted as skipped); override with USAGEBENCH_MAX_FILE_MB.
export const MAX_FILE_BYTES = Number(process.env.USAGEBENCH_MAX_FILE_MB ?? 256) * 1024 * 1024;

export function logRoots(agent: LogAgent, env: NodeJS.ProcessEnv = process.env): string[] {
  const home = homedir();  // HOME on macOS/Linux, USERPROFILE on Windows
  let dirs: string[];
  if (agent === "claude") {
    const cfg = env.CLAUDE_CONFIG_DIR?.split(",").map((s) => s.trim()).filter(Boolean);
    dirs = cfg?.length ? cfg.map((d) => join(d, "projects"))
      : [join(home, ".claude", "projects"), join(home, ".config", "claude", "projects")];
  } else {
    const base = env.CODEX_HOME || join(home, ".codex");
    dirs = [join(base, "sessions"), join(base, "archived_sessions")];
  }
  return dirs.filter((d) => existsSync(d));
}

export interface LogFile { root: string; path: string; rel: string; size: number; mtimeMs: number }

// Every *.jsonl under the roots; unreadable directories and files are skipped silently.
// Symlinked directories and files are followed; a directory reached twice (symlink cycle) is walked once.
export function logFiles(agent: LogAgent, env: NodeJS.ProcessEnv = process.env): LogFile[] {
  const out: LogFile[] = [];
  const seen = new Set<string>();
  for (const root of logRoots(agent, env)) {
    const walk = (d: string) => {
      let ents;
      try {
        const real = realpathSync(d);
        if (seen.has(real)) return;
        seen.add(real);
        ents = readdirSync(d, { withFileTypes: true });
      } catch { return; }
      for (const e of ents) {
        const p = join(d, e.name);
        let isDir = e.isDirectory(), isFile = e.isFile();
        if (e.isSymbolicLink()) {
          try { const s = statSync(p); isDir = s.isDirectory(); isFile = s.isFile(); } catch { continue; }  // dangling link
        }
        if (isDir) walk(p);
        else if (isFile && e.name.endsWith(".jsonl")) {
          try {
            const s = statSync(p);
            out.push({ root, path: p, rel: relative(root, p).replaceAll("\\", "/"), size: s.size, mtimeMs: s.mtimeMs });
          } catch { /* vanished or unreadable */ }
        }
      }
    };
    walk(root);
  }
  return out;
}

export function readText(f: LogFile): string | null {
  if (f.size > MAX_FILE_BYTES) return null;
  try { return readFileSync(f.path, "utf8"); } catch { return null; }
}

// Lines that can carry usage; everything else is skipped before JSON parsing (big logs are mostly tool output).
const USAGE_HINT: Record<LogAgent, RegExp> = {
  claude: /"usage"/,
  codex: /"(?:session_meta|turn_context|token_count|token_usage_record|compacted)"/,
};

// Parse a real log: lines that are not valid JSON (a truncated last line, a partial write) are dropped and counted.
export function parseLenient(agent: LogAgent, text: string, sourceFile = ""): { records: UsageRecord[]; bad: number } {
  let bad = 0;
  const good: string[] = [];
  for (const l of text.split(/\r?\n/)) {
    if (!l.trim() || !USAGE_HINT[agent].test(l)) { good.push(""); continue; }
    try { JSON.parse(l); good.push(l); } catch { bad++; good.push(""); }
  }
  return { records: parse(agent, good.join("\n"), { sourceFile }), bad };
}

// Shows "scanned N/M files" on stderr only when a scan has run longer than 2 s and stderr is a terminal.
export function progress(total: number) {
  const t0 = Date.now();
  let last = 0;
  return {
    tick(n: number) {
      const now = Date.now();
      if (!process.stderr.isTTY || now - t0 < 2000 || now - last < 500) return;
      last = now;
      process.stderr.write(`\rscanned ${n}/${total} files`);
    },
    done() { if (last) process.stderr.write("\r" + " ".repeat(40) + "\r"); },
  };
}
