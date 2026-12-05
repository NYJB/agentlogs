// Secret detectors. SENSITIVE is the same set tools/check_leaks.py uses (make_fixture refuses on it);
// AUDIT adds the patterns `usagebench audit` looks for in raw logs. Callers only ever get a type name, a position
// and a length back; matched text never leaves this module except for in-place redaction by `audit --fix`.
import { createHash } from "node:crypto";
import { BIP39_ENGLISH } from "./bip39_english.ts";

export const SENSITIVE: Record<string, RegExp> = {
  drive_path: /[A-Za-z]:\\|[A-Za-z]:\//,
  unc_path: /\\\\[\w.$-]+\\/,
  unix_home: /\/Users\/|\/home\/|\/root\//,
  email: /[\w.+-]+@[\w-]+\.[\w.]+/,
  anthropic_key: /sk-ant-[A-Za-z0-9_\-]{20,}/,
  openai_key: /sk-(?:proj-|svcacct-|admin-)?[A-Za-z0-9_\-]{20,}/,
  github_token: /\bgh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}/,
  aws_key: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/,
  google_key: /AIza[0-9A-Za-z_\-]{30,}/,
  slack_token: /\bxox[abposr]-[A-Za-z0-9-]{10,}/,
  private_key: /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
};

export function sensitive(text: string): string[] {
  return Object.entries(SENSITIVE).filter(([, rx]) => rx.test(text)).map(([k]) => k);
}

// Exchange API keys (Binance, Upbit, ...) have no documented distinctive format (plain 64/40-char alphanumerics),
// so they are not detected: a pattern for them would flag every hash in a log.
const AUDIT: Record<string, RegExp> = {
  anthropic_key: /sk-ant-[A-Za-z0-9_\-]{20,}/g,
  openai_key: /\bsk-(?!ant-)(?:proj-|svcacct-|admin-)?[A-Za-z0-9_\-]{20,}/g,
  github_token: /\bgh[pousr]_[A-Za-z0-9]{36,}|\bgithub_pat_[A-Za-z0-9_]{22,}/g,
  aws_access_key_id: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
  aws_secret_access_key: /(?<=aws_secret_access_key\W{1,6})[A-Za-z0-9/+]{40}(?![A-Za-z0-9/+])/gi,
  google_api_key: /\bAIza[0-9A-Za-z_\-]{35}/g,
  google_oauth_token: /\bya29\.[0-9A-Za-z_\-]{20,}/g,
  slack_token: /\bxox[abposr]-[A-Za-z0-9-]{10,}/g,
  // PEM block; in a JSONL line its newlines are the two characters \n.
  private_key: /-----BEGIN [A-Z ]*PRIVATE KEY-----(?:[A-Za-z0-9+\/=: \t-]|\\[nr])*?(?:-----END [A-Z ]*PRIVATE KEY-----|(?=\\[^nr]|[^A-Za-z0-9+\/=: \t\\-]|$))/g,
  // scheme://user:password@host — the match is the password only; JSON escapes (\" \\) inside it belong to it.
  db_url_password: /(?<=\b(?:postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|rediss?|amqps?|mssql|sqlserver):\/\/[^\s:\/@"'\\]*:)(?:[^\s@\/"'\\]|\\.)+(?=@)/gi,
};

// Values that are documentation examples or templates, not secrets.
const PLACEHOLDER = /EXAMPLE|\[REDACTED:|x{4,}|X{4,}|\*{3,}|\.{3}|your[_-]?|<|>|\$\{|\{\{|(.)\1{7,}|^(?:pass(?:word)?|secret|changeme|admin|root|test|user|pwd)$/i;

export interface Hit { type: string; index: number; length: number; preview: string; placeholder: boolean }

export const mask = (s: string) => `${s.slice(0, 4)}…(${s.length})`;

const WORDS = new Map(BIP39_ENGLISH.map((w, i) => [w, i] as [string, number]));

function bip39Valid(words: string[]): boolean {
  const idx = words.map((w) => WORDS.get(w));
  if (idx.some((i) => i === undefined)) return false;
  const bits = idx.map((i) => i!.toString(2).padStart(11, "0")).join("");
  const ent = (bits.length * 32) / 33, cs = bits.length - ent;
  const bytes = Buffer.alloc(ent / 8);
  for (let i = 0; i < bytes.length; i++) bytes[i] = parseInt(bits.slice(i * 8, i * 8 + 8), 2);
  const h = createHash("sha256").update(bytes).digest();
  const hbits = [...h].map((b) => b.toString(2).padStart(8, "0")).join("").slice(0, cs);
  return hbits === bits.slice(ent);
}

// 12/15/18/21/24 consecutive wordlist words (single spaces) whose checksum is valid.
function seedPhrases(line: string): Hit[] {
  const out: Hit[] = [];
  for (const m of line.matchAll(/\b[a-z]{3,8}(?: [a-z]{3,8}){11,}\b/g)) {
    const words = m[0].split(" ");
    const starts: number[] = [];
    let p = 0;
    for (const w of words) { starts.push(p); p += w.length + 1; }
    let i = 0;
    outer: while (i + 12 <= words.length) {
      for (const n of [24, 21, 18, 15, 12]) {
        if (i + n > words.length) continue;
        const win = words.slice(i, i + n);
        if (bip39Valid(win)) {
          const text = win.join(" ");
          out.push({ type: "bip39_seed_phrase", index: m.index! + starts[i], length: text.length,
            preview: `${text.slice(0, 4)}…(${n} words)`, placeholder: false });
          i += n;
          continue outer;
        }
      }
      i++;
    }
  }
  return out;
}

export function findSecrets(line: string): Hit[] {
  const hits: Hit[] = [];
  for (const [type, rx] of Object.entries(AUDIT)) {
    for (const m of line.matchAll(rx)) {
      // A PEM header with no real key body (code or docs that mention the format) is not a key.
      const noBody = type === "private_key" && (m[0].replace(/-----[A-Z ]+-----|\\[nr]|\s/g, "").match(/[A-Za-z0-9+\/=]/g)?.length ?? 0) < 64;
      hits.push({ type, index: m.index!, length: m[0].length, preview: mask(m[0]), placeholder: noBody || PLACEHOLDER.test(m[0]) });
    }
  }
  if (/[a-z]{3,8}(?: [a-z]{3,8}){11}/.test(line)) hits.push(...seedPhrases(line));
  // Drop hits that sit inside a longer hit (e.g. an AWS key id inside a PEM body).
  hits.sort((a, b) => a.index - b.index || b.length - a.length);
  return hits.filter((h, i) => !hits.some((o, j) => j !== i && o.index <= h.index && o.index + o.length >= h.index + h.length
    && (o.length > h.length || j < i)));
}
