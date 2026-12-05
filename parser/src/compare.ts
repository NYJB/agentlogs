// `usagebench compare`: run ccusage, tokscale and (optionally) splitrail on every bundled Claude/Codex fixture
// and compare their totals with .expected.json. Port of tools/compare_tools.py (same placement, env and
// expected-value rules; see that file's docstring). Prints a scorecard; returns 1 on any mismatch or error.
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export type Totals = Record<string, number | null | undefined>;
const F = ["input", "output", "cache_write", "cache_read", "reasoning"] as const;
const pkg = join(dirname(fileURLToPath(import.meta.url)), "..");

// In a clone, use the repo's fixtures/; an installed package uses the copy made at prepack.
function fixturesDir(): string {
  const repo = join(pkg, "..", "fixtures");
  if (basename(pkg) === "parser" && existsSync(repo)) return repo;
  return join(pkg, "fixtures");
}

function run(cmd: string, env: NodeJS.ProcessEnv, cwd: string): string {
  const r = spawnSync(cmd, { shell: true, env, cwd, encoding: "utf8", timeout: 300_000, windowsHide: true,
    maxBuffer: 64 * 1024 * 1024 });
  if (r.error) throw r.error;
  if (r.status !== 0) throw new Error(`exit ${r.status}: ${(r.stderr ?? "").trim().slice(-300)}`);
  return r.stdout;
}

function runJson(cmd: string, env: NodeJS.ProcessEnv): any {
  const out = run(cmd, env, env.HOME!);  // cwd = throwaway home: tokscale writes .tokscale/ into it
  return JSON.parse(out.slice(out.indexOf("{")));  // ccusage/tokscale may print a notice first
}

export function place(agent: string, fixture: string, home: string, n = 0): void {
  let dst: string;
  if (agent === "claude") {
    const lines = readFileSync(fixture, "utf8").split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l));
    const sid = lines.find((o) => o.sessionId)?.sessionId ?? "session";
    dst = join(home, ".claude", "projects", "fixture", `${sid}${n ? "-" + n : ""}.jsonl`);
  } else {
    dst = join(home, ".codex", "sessions", "2026", "01", "01",
      `rollout-2026-01-01T00-00-00-0199a000-0000-7000-8000-00000000000${n + 1}.jsonl`);
  }
  mkdirSync(dirname(dst), { recursive: true });
  copyFileSync(fixture, dst);
}

export const ccusage = (cmd: string) => (agent: string, env: NodeJS.ProcessEnv): Totals => {
  const t = runJson(`${cmd} ${agent} daily --json --offline`, env).totals;
  return { input: t.inputTokens, output: t.outputTokens, cache_write: t.cacheCreationTokens,
    cache_read: t.cacheReadTokens, reasoning: t.reasoningOutputTokens };
};

export const tokscale = (cmd: string) => (agent: string, env: NodeJS.ProcessEnv): Totals => {
  const d = runJson(`${cmd} models --json --offline --client ${agent}`, env);
  const reasoning = d.entries.reduce((s: number, e: any) => s + (e.reasoning ?? 0), 0);
  return { input: d.totalInput, output: d.totalOutput + (agent === "codex" ? reasoning : 0),  // excludes reasoning
    cache_write: d.totalCacheWrite, cache_read: d.totalCacheRead, reasoning };
};

export const splitrail = (bin: string) => (agent: string, env: NodeJS.ProcessEnv): Totals => {
  const name = agent === "claude" ? "Claude Code" : "Codex CLI";
  const d = runJson(`"${bin}" stats`, env);
  const t: Record<string, number> = { input: 0, output: 0, cache_write: 0, cache_read: 0, reasoning: 0 };
  for (const a of d.analyzer_stats.filter((a: any) => a.analyzer_name === name))
    for (const day of Object.values<any>(a.daily_stats))
      for (const m of Object.values<any>(day.model_stats ?? {})) {
        t.input += m.inputTokens; t.output += m.outputTokens; t.cache_write += m.cacheCreationTokens;
        t.cache_read += m.cacheReadTokens; t.reasoning += m.reasoningTokens;
      }
  if (agent === "codex") { t.input += t.cache_write; t.cache_write = 0; }  // estimated split (splitrail #300)
  return t;
};

export function version(cmd: string): string {
  try {
    return run(`${cmd} --version`, process.env, tmpdir()).trim().split(/\r?\n/).pop() || "?";
  } catch (e) {
    return `unavailable (${(e as Error).message.slice(0, 80)})`;
  }
}

export function expectedInToolTerms(agent: string, exp: any): Totals {
  if (agent === "claude") return { ...exp.dedup };
  const e = { ...exp.token_count_dedup };
  e.input -= e.cache_read;  // uncached input
  return e;
}

// Environment that points every tracker at a throwaway home holding only the logs placed there.
export function homeEnv(home: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, USERPROFILE: home,
    CLAUDE_CONFIG_DIR: join(home, ".claude"), CODEX_HOME: join(home, ".codex"),
    XDG_CONFIG_HOME: join(home, ".config"), XDG_CACHE_HOME: join(home, ".cache"), XDG_DATA_HOME: join(home, ".local", "share") };
  // keep npx's cache where it was (on Linux/macOS it lives under HOME)
  if (process.platform !== "win32" && !env.npm_config_cache) env.npm_config_cache = join(homedir(), ".npm");
  return env;
}

// "match", or "diff <field> +n, ..." (tool minus expected).
export function delta(got: Totals | null | undefined, e: Totals): string {
  // empty/undefined totals (tracker printed nothing usable) are a mismatch, never a crash or a silent match
  if (!got || typeof got !== "object" || F.every((k) => k === "reasoning" || got[k] == null)) return "diff: no totals reported";
  const diff = F.filter((k) => got[k] != null && got[k] !== e[k]);
  // A tool that does not report reasoning (null/0 while expected > 0) is not a diff.
  const real = diff.filter((k) => !(k === "reasoning" && !got[k]));
  return real.length ? "diff " + real.map((k) => `${k} ${got[k]! - e[k]! > 0 ? "+" : ""}${got[k]! - e[k]!}`).join(", ")
    : "match";
}

// Is a command on PATH? (no process spawned)
export function onPath(name: string): string | null {
  const exts = process.platform === "win32" ? [".cmd", ".exe", ".bat", ""] : [""];
  for (const d of (process.env.PATH ?? "").split(process.platform === "win32" ? ";" : ":"))
    for (const x of exts) if (d && existsSync(join(d, name + x))) return join(d, name + x);
  return null;
}

export type Tracker = { fn: (a: string, env: NodeJS.ProcessEnv) => Totals; ver: string };

// Trackers given by --ccusage/--tokscale/--splitrail, else found on PATH. Nothing is downloaded.
export function installedTrackers(args: string[], only?: string): Record<string, Tracker> {
  const opt = (k: string) => (args.includes(k) ? args[args.indexOf(k) + 1] : undefined);
  const out: Record<string, Tracker> = {};
  const mk: Record<string, (c: string) => Tracker["fn"]> = { ccusage, tokscale };
  for (const t of ["ccusage", "tokscale", "splitrail"]) {
    if (only && t !== only) continue;
    const given = opt("--" + t), found = given ? null : onPath(t);
    if (t === "splitrail") { const bin = given ?? found; if (bin) out[t] = { fn: splitrail(bin), ver: version(`"${bin}"`) }; continue; }
    const cmd = given ?? (found ? `"${found}"` : null);
    if (cmd) out[t] = { fn: mk[t](cmd), ver: version(cmd) };
  }
  return out;
}

export function compare(args: string[]): number {
  const opt = (k: string) => (args.includes(k) ? args[args.indexOf(k) + 1] : undefined);
  const tools: Record<string, { fn: (a: string, env: NodeJS.ProcessEnv) => Totals; ver: string }> = {};
  const cc = opt("--ccusage") ?? "npx -y ccusage@latest", ts = opt("--tokscale") ?? "npx -y tokscale@latest";
  tools.ccusage = { fn: ccusage(cc), ver: version(cc) };
  tools.tokscale = { fn: tokscale(ts), ver: version(ts) };
  const sr = opt("--splitrail");
  if (sr) tools.splitrail = { fn: splitrail(sr), ver: version(`"${sr}"`) };

  const fx = fixturesDir();
  const score: Record<string, { ok: number; n: number }> = {};
  for (const t of Object.keys(tools)) score[t] = { ok: 0, n: 0 };
  const tmp = mkdtempSync(join(tmpdir(), "usagebench_cmp_"));
  try {
    for (const agent of ["claude", "codex"]) {
      const dir = join(fx, agent);
      if (!existsSync(dir)) continue;
      // `<case>.original.*` + `<case>.continued.*` are one case: both logs go into one home, expected = their sum
      const cases = new Map<string, string[]>();
      for (const f of readdirSync(dir).filter((n) => n.endsWith(".expected.json")).sort()) {
        const stem = f.replace(/\.expected\.json$/, ""), key = stem.replace(/\.(original|continued)$/, "");
        cases.set(key, [...(cases.get(key) ?? []), stem]);
      }
      for (const [stem, members] of cases) {
        const home = join(tmp, stem, "home");
        const exps = members.map((m, i) => {
          place(agent, join(dir, `${m}.jsonl`), home, i);
          return expectedInToolTerms(agent, JSON.parse(readFileSync(join(dir, `${m}.expected.json`), "utf8")));
        });
        const env = homeEnv(home);
        const e: Totals = Object.fromEntries(F.map((k) => [k, exps.reduce((s, x) => s + (x[k] ?? 0), 0)]));
        for (const [tool, { fn }] of Object.entries(tools)) {
          score[tool].n++;
          let result: string;
          try {
            result = delta(fn(agent, env), e);
          } catch (x) {
            result = `error: ${(x as Error).message}`;
          }
          if (result === "match") score[tool].ok++;
          console.log(`${result === "match" ? "PASS" : "FAIL"} ${agent}/${stem} ${tool}${result === "match" ? "" : ": " + result}`);
        }
      }
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
  console.log("\nscorecard (fixtures matching .expected.json)");
  let bad = 0;
  for (const [t, s] of Object.entries(score)) {
    console.log(`${tools[t].ver.startsWith(t) ? tools[t].ver : t + " " + tools[t].ver}: ${s.ok}/${s.n}`);
    if (s.ok !== s.n || s.n === 0) bad++;
  }
  return bad ? 1 : 0;
}
