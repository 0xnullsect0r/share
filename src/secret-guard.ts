// SPDX-License-Identifier: AGPL-3.0-or-later
// Client-side secret guard: stops Aetheris publishing a secret by accident. Checks file names and
// scans the first 2 MB of text files with a short regex set. Findings name the file, the rule and
// the line, never the matched text.

import fs from "node:fs/promises";
import path from "node:path";

export interface Finding {
  file: string;
  rule: string;
  line?: number;
}

export const SCAN_BYTES = 2 * 1024 * 1024;

interface NameRule {
  rule: string;
  test: (base: string, segments: string[]) => boolean;
}

const NAME_RULES: NameRule[] = [
  { rule: "git directory (.git/)", test: (_b, segs) => segs.includes(".git") },
  { rule: "ssh directory (.ssh/)", test: (_b, segs) => segs.includes(".ssh") },
  { rule: "dotenv file (.env)", test: (b) => b === ".env" || b.startsWith(".env.") },
  { rule: "ssh private key (id_*)", test: (b) => /^id_[A-Za-z0-9_-]+$/.test(b) },
  { rule: "PEM file (*.pem)", test: (b) => b.toLowerCase().endsWith(".pem") },
  { rule: "key file (*.key)", test: (b) => b.toLowerCase().endsWith(".key") },
  { rule: "KeePass database (*.kdbx)", test: (b) => b.toLowerCase().endsWith(".kdbx") },
  { rule: "credentials.json", test: (b) => b.toLowerCase() === "credentials.json" },
  { rule: "npm config (.npmrc)", test: (b) => b === ".npmrc" },
  { rule: "netrc (.netrc)", test: (b) => b === ".netrc" || b === "_netrc" },
];

/** Returns the name rule a path breaks, or null. Works on relative or absolute paths. */
export function nameRule(p: string): string | null {
  const segments = p.split(/[\\/]+/).filter(Boolean);
  const base = segments[segments.length - 1] ?? "";
  for (const r of NAME_RULES) if (r.test(base, segments.slice(0, -1).concat(base))) return r.rule;
  return null;
}

/** True for directory names a bundle walk never enters. */
export function isBlockedDirName(name: string): boolean {
  return name === ".git" || name === ".ssh";
}

interface ContentRule {
  rule: string;
  re: RegExp;
}

export const CONTENT_RULES: ContentRule[] = [
  { rule: "private key block", re: /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----/ },
  { rule: "Anthropic API key (sk-ant-)", re: /\bsk-ant-[A-Za-z0-9_-]{20,}/ },
  { rule: "OpenAI API key (sk-)", re: /\bsk-(?!ant-)(?:proj-|svcacct-|admin-)?[A-Za-z0-9_-]{20,}/ },
  { rule: "GitHub token (ghp_/gho_/ghu_/ghs_/ghr_)", re: /\bgh[pousr]_[A-Za-z0-9]{36,}\b/ },
  { rule: "GitHub fine-grained token (github_pat_)", re: /\bgithub_pat_[A-Za-z0-9_]{22,}/ },
  { rule: "AWS access key id (AKIA/ASIA)", re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/ },
  {
    rule: "AWS secret access key",
    re: /aws_?secret_?(?:access_?)?key["']?\s*[=:]\s*["']?[A-Za-z0-9/+=]{40}(?![A-Za-z0-9/+=])/i,
  },
  {
    rule: "Discord bot token",
    re: /\b[MNO][A-Za-z0-9_-]{23,27}\.[A-Za-z0-9_-]{6}\.[A-Za-z0-9_-]{27,40}\b/,
  },
  { rule: "Stripe live key (sk_live_/rk_live_)", re: /\b[sr]k_live_[A-Za-z0-9]{16,}/ },
  { rule: "Slack token (xoxa-/xoxb-/xoxp-)", re: /\bxox[abp]-[A-Za-z0-9-]{10,}/ },
  {
    rule: "API key assignment (ANTHROPIC_API_KEY/OPENAI_API_KEY)",
    re: /\b(?:ANTHROPIC|OPENAI)_API_KEY["']?\s*[=:]\s*["']?(?![$<{])[^\s"'#]{8,}/,
  },
];

/** Scan text for secrets. Returns one finding per rule (first line it hits). */
export function scanText(text: string, file: string): Finding[] {
  const out: Finding[] = [];
  for (const { rule, re } of CONTENT_RULES) {
    const m = re.exec(text);
    if (m) {
      const line = text.slice(0, m.index).split("\n").length;
      out.push({ file, rule, line });
    }
  }
  return out;
}

/** True if the bytes look binary (a NUL byte in the first 8 KB). */
export function looksBinary(buf: Buffer): boolean {
  return buf.subarray(0, 8192).includes(0);
}

/** Scan the first 2 MB of a file on disk. Binary files are skipped. */
export async function scanFile(absPath: string, displayName: string): Promise<Finding[]> {
  const fh = await fs.open(absPath, "r");
  try {
    const buf = Buffer.alloc(SCAN_BYTES);
    const { bytesRead } = await fh.read(buf, 0, SCAN_BYTES, 0);
    const data = buf.subarray(0, bytesRead);
    if (looksBinary(data)) return [];
    return scanText(data.toString("utf8"), displayName);
  } finally {
    await fh.close();
  }
}

export interface GuardFile {
  absPath?: string;
  relPath: string;
  content?: string;
}

/** Check names and contents of everything about to be published. */
export async function guardFiles(files: GuardFile[]): Promise<Finding[]> {
  const findings: Finding[] = [];
  for (const f of files) {
    const nr = nameRule(f.relPath) ?? (f.absPath ? nameRule(path.basename(f.absPath)) : null);
    if (nr) findings.push({ file: f.relPath, rule: nr });
    if (f.content !== undefined) findings.push(...scanText(f.content, f.relPath));
    else if (f.absPath) findings.push(...(await scanFile(f.absPath, f.relPath)));
  }
  return findings;
}

export function formatFinding(f: Finding): string {
  return `${f.file}${f.line ? `:${f.line}` : ""}: ${f.rule}`;
}
