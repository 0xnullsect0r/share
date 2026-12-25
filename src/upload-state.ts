// SPDX-License-Identifier: AGPL-3.0-or-later
// Remembers in-progress tus uploads on disk so a killed `share put` / `share update` (or MCP call)
// resumes where the server left off when the same command runs again. One small JSON file:
// $XDG_STATE_HOME/share/uploads.json, else ~/.local/state/share/uploads.json (dir 700, file 600).
// Entries are keyed by SHARE_URL + absolute path + size + mtime + ctime + inode and hold only the
// upload URL and its expiry. ctime and inode catch a same-size rewrite that keeps the mtime (cp -p,
// rsync -a), which would otherwise resume and splice old and new bytes. Entries written before
// ctime/inode were in the key simply never match (fresh upload). The token is never written here.

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export interface UploadEntry {
  /** SHARE_URL (base URL) the upload belongs to. */
  share_url: string;
  path: string;
  size: number;
  mtime_ms: number;
  ctime_ms?: number;
  ino?: number;
  /** Absolute tus upload URL. */
  upload_url: string;
  /** Epoch ms after which the server has dropped the upload. */
  expires_at: number;
}

interface StateFile {
  version: 1;
  uploads: Record<string, UploadEntry>;
}

/** Fallback lifetime when the server sends no (parseable) Upload-Expires: the server keeps uploads 24 h. */
export const DEFAULT_UPLOAD_TTL_MS = 24 * 3600 * 1000;

export function stateDir(env: NodeJS.ProcessEnv = process.env): string {
  const xdg = env.XDG_STATE_HOME;
  if (xdg && path.isAbsolute(xdg)) return path.join(xdg, "share");
  return path.join(env.HOME || os.homedir(), ".local", "state", "share");
}

export function stateFile(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(stateDir(env), "uploads.json");
}

export interface FileId {
  size: number;
  mtimeMs: number;
  ctimeMs: number;
  ino: number;
}

export function uploadKey(shareUrl: string, absPath: string, st: FileId): string {
  return crypto
    .createHash("sha256")
    .update(JSON.stringify([shareUrl.replace(/\/+$/, ""), absPath, st.size, Math.trunc(st.mtimeMs), st.ctimeMs, st.ino]))
    .digest("hex");
}

export class UploadState {
  readonly file: string;

  constructor(file: string = stateFile()) {
    this.file = file;
  }

  /** Reads the file, dropping entries past their expiry (and rewriting the file if any were dropped). */
  private read(now = Date.now()): StateFile {
    let st: StateFile = { version: 1, uploads: {} };
    try {
      const j = JSON.parse(fs.readFileSync(this.file, "utf8"));
      if (j && typeof j === "object" && j.uploads && typeof j.uploads === "object") st = { version: 1, uploads: j.uploads };
    } catch {
      return st; // missing or unreadable: start empty
    }
    let pruned = false;
    for (const [k, e] of Object.entries(st.uploads)) {
      if (!e || typeof e.upload_url !== "string" || typeof e.expires_at !== "number" || e.expires_at <= now) {
        delete st.uploads[k];
        pruned = true;
      }
    }
    if (pruned) {
      // Best-effort: the expired entries are dropped from what we return either way, so a failed
      // rewrite (read-only state dir, ...) must not stop the live entries from being used.
      try {
        this.write(st);
      } catch (err) {
        process.stderr.write(`share: warning: could not rewrite upload state file ${this.file}: ${err instanceof Error ? err.message : String(err)}\n`);
      }
    }
    return st;
  }

  private write(st: StateFile) {
    const dir = path.dirname(this.file);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    try {
      fs.chmodSync(dir, 0o700);
    } catch {
      // not ours to fix
    }
    const tmp = `${this.file}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(st, null, 2) + "\n", { mode: 0o600 });
    fs.chmodSync(tmp, 0o600);
    fs.renameSync(tmp, this.file);
  }

  get(key: string): UploadEntry | undefined {
    return this.read().uploads[key];
  }

  set(key: string, entry: UploadEntry) {
    const st = this.read();
    st.uploads[key] = entry;
    this.write(st);
  }

  delete(key: string) {
    const st = this.read();
    if (!(key in st.uploads)) return;
    delete st.uploads[key];
    this.write(st);
  }

  /** Drops every entry for this upload URL (after a tus DELETE). */
  deleteUrl(uploadUrl: string) {
    const st = this.read();
    let changed = false;
    for (const [k, e] of Object.entries(st.uploads)) {
      if (e.upload_url === uploadUrl) {
        delete st.uploads[k];
        changed = true;
      }
    }
    if (changed) this.write(st);
  }

  entries(): Record<string, UploadEntry> {
    return this.read().uploads;
  }
}

/** Best-effort wrapper: a broken state dir (read-only home, ...) must never fail an upload. */
export function safely<T>(fn: () => T, log?: (m: string) => void): T | undefined {
  try {
    return fn();
  } catch (err) {
    log?.(`upload state: ${err instanceof Error ? err.message : String(err)}`);
    return undefined;
  }
}
