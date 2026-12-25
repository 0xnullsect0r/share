// SPDX-License-Identifier: AGPL-3.0-or-later
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import fsSync from "node:fs";

// Keep tus resume state (src/upload-state.ts) out of the real ~/.local/state while testing; child
// processes inherit this through process.env.
process.env.XDG_STATE_HOME = fsSync.mkdtempSync(path.join(os.tmpdir(), "share-test-state-"));

export async function tmpdir(): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), "share-test-"));
}

export async function write(dir: string, rel: string, data: string | Buffer): Promise<string> {
  const p = path.join(dir, rel);
  await fs.mkdir(path.dirname(p), { recursive: true });
  await fs.writeFile(p, data);
  return p;
}

/** Deterministic pseudo-random bytes (so hashes are checkable). */
export function bytes(n: number, seed = 1): Buffer {
  const b = Buffer.alloc(n);
  let x = seed >>> 0 || 1;
  for (let i = 0; i < n; i++) {
    x ^= x << 13; x >>>= 0; x ^= x >>> 17; x ^= x << 5; x >>>= 0;
    b[i] = x & 0xff;
  }
  return b;
}

// Fake secrets are assembled at runtime so this repo never contains a literal that looks real.
export const FAKE = {
  anthropic: "sk-ant-" + "api03-" + "A".repeat(20) + "bcdefghij0123456789_-xyz",
  openai: "sk-" + "proj-" + "Z".repeat(10) + "abcdefghijklmnop1234",
  github: "ghp_" + "a1B2c3D4e5".repeat(3) + "f6G7h8",
  githubPat: "github_pat_" + "11ABCDEFG0" + "x".repeat(20),
  awsId: "AKIA" + "IOSFODNN7" + "EXAMPLE",
  awsSecret: "aws_secret_access_key = " + "wJalrXUtnFEMI/K7MDENG/bPxRfiCY" + "EXAMPLEKEY",
  discord: "M" + "TIzNDU2Nzg5MDEyMzQ1Njc4" + "." + "GaBcDe" + "." + "x".repeat(30),
  stripe: "sk_" + "live_" + "4eC39HqLyjWDarjtT1zdp7dc",
  stripeR: "rk_" + "live_" + "4eC39HqLyjWDarjtT1zdp7dc",
  slack: "xox" + "b-" + "1234567890-abcdefghij",
  pem: "-----BEGIN " + "OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQAAAAAAAAABAAAAMwAAAAtzc2gtZW\n-----END OPENSSH PRIVATE KEY-----",
  rsa: "-----BEGIN " + "RSA PRIVATE KEY-----\nProc-Type: 4,ENCRYPTED",
};
