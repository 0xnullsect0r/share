// SPDX-License-Identifier: AGPL-3.0-or-later
// Client-side secret guard: stops Aetheris publishing a secret by accident. Checks file names (by
// relative and absolute path, so ~/.ssh/config or ~/.aws/credentials are caught even when named
// directly), scans the first 2 MB of text files with a short regex set, and lists the entry names
// of zip archives (warning only; zip contents are not decompressed, other archive formats are not
// inspected). Findings name the file, the rule and the line, never the matched text. "block"
// findings stop the publish; "warn" findings are only reported in warnings[].

import fs from "node:fs/promises";

export interface Finding {
  file: string;
  rule: string;
  line?: number;
  /** Default "block". "warn" findings are reported but never stop a publish. */
  level?: "block" | "warn";
}

export const SCAN_BYTES = 2 * 1024 * 1024;

interface NameRule {
  rule: string;
  test: (base: string, segments: string[]) => boolean;
}

const NAME_RULES: NameRule[] = [
  // .git and .ssh match as directories only: a lone ".git" file (a worktree pointer) is harmless.
  { rule: "git directory (.git/)", test: (_b, segs) => segs.slice(0, -1).includes(".git") },
  { rule: "ssh directory (.ssh/)", test: (_b, segs) => segs.slice(0, -1).includes(".ssh") },
  {
    rule: "dotenv file (.env)",
    test: (b) => (b === ".env" || b.startsWith(".env.")) && !/^\.env\.(?:example|sample|template|dist|defaults)$/i.test(b),
  },
  { rule: "ssh private key (id_*)", test: (b) => /^id_[A-Za-z0-9_-]+$/.test(b) },
  { rule: "PEM file (*.pem)", test: (b) => b.toLowerCase().endsWith(".pem") },
  { rule: "key file (*.key)", test: (b) => b.toLowerCase().endsWith(".key") },
  { rule: "KeePass database (*.kdbx)", test: (b) => b.toLowerCase().endsWith(".kdbx") },
  { rule: "PKCS#12 keystore (*.p12/*.pfx)", test: (b) => /\.(?:p12|pfx)$/i.test(b) },
  { rule: "credentials.json", test: (b) => b.toLowerCase() === "credentials.json" },
  {
    rule: "AWS credentials (.aws/credentials)",
    test: (b, segs) => b === "credentials" && segs[segs.length - 2] === ".aws",
  },
  {
    rule: "kubeconfig",
    test: (b, segs) => /^kubeconfig(?:\.ya?ml)?$/i.test(b) || (b === "config" && segs[segs.length - 2] === ".kube"),
  },
  { rule: "npm config (.npmrc)", test: (b) => b === ".npmrc" },
  { rule: "PyPI config (.pypirc)", test: (b) => b === ".pypirc" },
  { rule: "netrc (.netrc)", test: (b) => b === ".netrc" || b === "_netrc" },
  { rule: "git credential store (.git-credentials)", test: (b) => b === ".git-credentials" },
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
  level?: "warn";
}

export const CONTENT_RULES: ContentRule[] = [
  // Needs key material (or an encrypted-PEM header) after the BEGIN line, so code that looks for the
  // header and docs that elide the key ("...") pass. \\n covers keys inside JSON strings.
  {
    rule: "private key block",
    re: /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----(?:\s|\\[rn])*(?:[A-Za-z0-9+\/=]{32,}|Proc-Type:)/,
  },
  { rule: "Anthropic API key (sk-ant-)", re: /\bsk-ant-[A-Za-z0-9_-]{20,}/ },
  // Legacy keys are sk- plus unbroken alphanumerics; project/service/admin keys may contain - and _.
  // (A plain sk-[A-Za-z0-9_-] would hit hyphenated words like sk-learn-preprocessing-pipeline.)
  {
    rule: "OpenAI API key (sk-)",
    re: /\bsk-(?:(?:proj|svcacct|admin|None)-[A-Za-z0-9_-]{20,}|[A-Za-z0-9]{20,})/,
  },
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
  { rule: "Slack token (xox*-/xapp-)", re: /\b(?:xox[abepr]-[A-Za-z0-9-]{10,}|xox[os]-\d+-\d+-\d+-[a-f0-9]+|xapp-\d-[A-Za-z0-9-]{10,})/ },
  { rule: "Google API key (AIza)", re: /\bAIza[0-9A-Za-z_-]{35}(?![0-9A-Za-z_-])/ },
  // pass-cli personal access tokens: pst_<token>::<key>
  { rule: "Proton Pass access token (pst_)", re: /\bpst_[A-Za-z0-9_-]{8,}::[A-Za-z0-9_+/=-]{8,}/ },
  { rule: "PuTTY private key", re: /^PuTTY-User-Key-File-\d+:/m },
  {
    rule: "API key assignment (ANTHROPIC_API_KEY/OPENAI_API_KEY)",
    re: /\b(?:ANTHROPIC|OPENAI)_API_KEY["']?\s*[=:]\s*["']?(?![$<{])[A-Za-z0-9_-]{20,}(?![A-Za-z0-9_.(-])/,
  },
  // JWTs are often short-lived or examples in docs, so they only warn.
  {
    rule: "JSON Web Token (eyJ...)",
    re: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{16,}/,
    level: "warn",
  },
];

/** Scan text for secrets. Returns one finding per rule (first line it hits). */
export function scanText(text: string, file: string): Finding[] {
  const out: Finding[] = [];
  for (const { rule, re, level } of CONTENT_RULES) {
    const m = re.exec(text);
    if (m) {
      const line = text.slice(0, m.index).split("\n").length;
      out.push(level ? { file, rule, line, level } : { file, rule, line });
    }
  }
  return out;
}

/** True if the bytes look binary (a NUL byte in the first 8 KB). */
export function looksBinary(buf: Buffer): boolean {
  return buf.subarray(0, 8192).includes(0);
}

/** Zip central directory limits: enough for any real bundle, bounded for hostile input. */
const ZIP_TAIL = 64 * 1024 + 22;
const ZIP_MAX_DIR = 16 * 1024 * 1024;

/**
 * Entry names of a zip (from the central directory, nothing is decompressed), or null if the file
 * isn't a readable zip. Zip64 archives and oversized directories return null.
 */
async function zipEntryNames(fh: fs.FileHandle, size: number): Promise<string[] | null> {
  if (size < 22) return null;
  const tailLen = Math.min(size, ZIP_TAIL);
  const tail = Buffer.alloc(tailLen);
  await fh.read(tail, 0, tailLen, size - tailLen);
  let eocd = -1;
  for (let i = tailLen - 22; i >= 0; i--) {
    if (tail.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) return null;
  const count = tail.readUInt16LE(eocd + 10);
  const dirSize = tail.readUInt32LE(eocd + 12);
  const dirOffset = tail.readUInt32LE(eocd + 16);
  if (dirOffset === 0xffffffff || dirSize > ZIP_MAX_DIR || dirOffset + dirSize > size) return null;
  const dir = Buffer.alloc(dirSize);
  await fh.read(dir, 0, dirSize, dirOffset);
  const names: string[] = [];
  let p = 0;
  for (let n = 0; n < count && p + 46 <= dir.length; n++) {
    if (dir.readUInt32LE(p) !== 0x02014b50) break;
    const nameLen = dir.readUInt16LE(p + 28);
    const extraLen = dir.readUInt16LE(p + 30);
    const commentLen = dir.readUInt16LE(p + 32);
    names.push(dir.subarray(p + 46, p + 46 + nameLen).toString("utf8"));
    p += 46 + nameLen + extraLen + commentLen;
  }
  return names;
}

/** Name-rule hits inside a zip, one warning per rule (with an example entry). */
function archiveFindings(names: string[], file: string): Finding[] {
  const seen = new Map<string, string>();
  for (const n of names) {
    const nr = nameRule(n);
    if (nr && !seen.has(nr)) seen.set(nr, n);
  }
  return [...seen].map(([rule, entry]) => ({ file, rule: `archive contains ${entry} (${rule})`, level: "warn" as const }));
}

/**
 * Scan a file on disk: the first 2 MB of text, or the entry names of a zip. Other binary files
 * (a NUL byte in the first 8 KB) are skipped.
 */
export async function scanFile(absPath: string, displayName: string): Promise<Finding[]> {
  const fh = await fs.open(absPath, "r");
  try {
    const { size } = await fh.stat();
    const len = Math.min(size, SCAN_BYTES);
    const buf = Buffer.alloc(len);
    const { bytesRead } = await fh.read(buf, 0, len, 0);
    const data = buf.subarray(0, bytesRead);
    if (data.length >= 4 && data.readUInt32LE(0) === 0x04034b50) {
      // An empty entry list falls through to the content checks, so a text file can't dodge the
      // scan by starting with PK and ending with a fake zero-entry directory.
      const names = await zipEntryNames(fh, size).catch(() => null);
      if (names && names.length > 0) return archiveFindings(names, displayName);
    }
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
    // The absolute path catches files inside a secret directory that was itself the input
    // (share put ~/.ssh) or named directly (~/.aws/credentials publishes as "credentials").
    const nr = nameRule(f.relPath) ?? (f.absPath ? nameRule(f.absPath) : null);
    if (nr) findings.push({ file: f.relPath, rule: nr });
    if (f.content !== undefined) findings.push(...scanText(f.content, f.relPath));
    else if (f.absPath) findings.push(...(await scanFile(f.absPath, f.relPath)));
  }
  return findings;
}

export function formatFinding(f: Finding): string {
  return `${f.file}${f.line ? `:${f.line}` : ""}: ${f.rule}`;
}
