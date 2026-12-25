// SPDX-License-Identifier: AGPL-3.0-or-later
// tus 1.0.0 client (creation + core). Streams a file from disk in chunks (50 MB by default), and on
// any failure backs off, asks the server for its Upload-Offset (HEAD) and resumes from there.
// In-progress uploads are remembered on disk (upload-state.ts), so after the process is killed the
// next upload of the same file HEADs the stored URL and resumes from the server's offset.

import fs from "node:fs";
import path from "node:path";
import { toShareError, type ShareClient } from "./api.ts";
import { ShareError } from "./errors.ts";
import { NetworkError } from "./http.ts";
import { DEFAULT_UPLOAD_TTL_MS, safely, uploadKey, UploadState } from "./upload-state.ts";

export const DEFAULT_CHUNK = 50 * 1024 * 1024;

export interface TusOptions {
  chunkSize?: number;
  /** Attempts in a row without progress before giving up (default 8). */
  maxRetries?: number;
  /** First backoff delay in ms, doubled each retry, capped at maxDelayMs (default 1000 / 30000). */
  baseDelayMs?: number;
  maxDelayMs?: number;
  filename?: string;
  onProgress?: (sent: number, total: number) => void;
  log?: (msg: string) => void;
  /** Where in-progress uploads are remembered (default: the per-user state file); null disables. */
  state?: UploadState | null;
  /** User-facing notices such as "resuming upload of ..." (default: a line on stderr). */
  notice?: (msg: string) => void;
}

export interface TusResult {
  /** tus upload id (for `uploads: [{id, path}]`). */
  id: string;
  /** Absolute upload URL. */
  location: string;
  /** State-file key; pass to `forgetUpload` once the item exists. */
  key: string;
  /** Offset this run started from (0 unless it resumed). */
  resumedAt: number;
}

const TUS = { "Tus-Resumable": "1.0.0" };

function sleep(ms: number) {
  return new Promise((r) => setTimeout(r, ms));
}

/** Errors worth retrying: network failures, 5xx, 408/429, and 409 (offset mismatch; we re-HEAD). */
function retryable(err: unknown): boolean {
  if (err instanceof NetworkError) return true;
  if (err instanceof ShareError) return err.status >= 500 || err.status === 408 || err.status === 429 || err.status === 409;
  return false;
}

function defaultNotice(msg: string) {
  process.stderr.write(msg + "\n");
}

function sameOrigin(url: string, base: string): boolean {
  try {
    return new URL(url).origin === new URL(base).origin;
  } catch {
    return false;
  }
}

function stateOf(opts: TusOptions): UploadState | null {
  if (opts.state === null) return null;
  return opts.state ?? new UploadState();
}

/** Upload a file and return the tus upload id. */
export async function tusUpload(client: ShareClient, absPath: string, opts: TusOptions = {}): Promise<string> {
  return (await tusUploadResumable(client, absPath, opts)).id;
}

/** Drop the remembered upload (call after POST /items or /versions succeeded with it). */
export function forgetUpload(key: string, state: UploadState | null = new UploadState(), log?: (m: string) => void) {
  if (state) safely(() => state.delete(key), log);
}

/** Terminate an upload on the server (tus DELETE) and forget it locally. */
export async function tusDelete(client: ShareClient, location: string, state: UploadState | null = new UploadState()): Promise<void> {
  const res = await client.raw("DELETE", location, { headers: { ...TUS } });
  if (state) safely(() => state.deleteUrl(location));
  if (res.status !== 204 && res.status !== 200 && res.status !== 404 && res.status !== 410) throw toShareError(res, "DELETE", "/api/v1/uploads/<id>");
}

export async function tusUploadResumable(client: ShareClient, absPathIn: string, opts: TusOptions = {}): Promise<TusResult> {
  const chunkSize = opts.chunkSize ?? DEFAULT_CHUNK;
  const maxRetries = opts.maxRetries ?? 8;
  const base = opts.baseDelayMs ?? 1000;
  const maxDelay = opts.maxDelayMs ?? 30_000;
  const log = opts.log ?? (() => {});
  const notice = opts.notice ?? defaultNotice;
  const absPath = path.resolve(absPathIn);
  const st = await fs.promises.stat(absPath);
  const total = st.size;
  const filename = opts.filename ?? path.basename(absPath);
  const state = stateOf(opts);
  const key = uploadKey(client.baseUrl, absPath, st);

  let failures = 0;
  const backoff = async (what: string, err: unknown) => {
    failures++;
    if (failures > maxRetries || !retryable(err)) throw err;
    const delay = Math.min(maxDelay, base * 2 ** (failures - 1));
    log(`tus: ${what} failed (${err instanceof Error ? err.message : String(err)}); retry ${failures}/${maxRetries} in ${delay} ms`);
    await sleep(delay);
  };

  let location = "";
  let offset = 0;

  // Resume an upload a previous (killed) run left behind, if the server still has it.
  const saved = state ? safely(() => state.get(key), log) : undefined;
  if (saved) {
    // The bearer token goes with the HEAD/PATCH: only ever to the configured SHARE_URL's origin.
    if (!sameOrigin(saved.upload_url, client.baseUrl)) {
      log(`tus: saved upload URL for ${filename} is not on ${client.baseUrl}; starting a new upload`);
    } else for (;;) {
      try {
        const h = await client.raw("HEAD", saved.upload_url, { headers: { ...TUS } });
        // Gone, expired, not ours or not understood: start over. 401 (bad token) stays fatal below.
        if (h.status === 400 || h.status === 403 || h.status === 404 || h.status === 410) {
          log(`tus: saved upload for ${filename} is not usable on the server (${h.status}); starting a new upload`);
          break;
        }
        if (h.status !== 200 && h.status !== 204) throw toShareError(h, "HEAD", "/api/v1/uploads/<id>");
        const o = Number(h.headers["upload-offset"]);
        const len = Number(h.headers["upload-length"]);
        if (h.headers["upload-offset"] === undefined || !Number.isInteger(o) || o < 0 || len !== total || o > total) {
          log(`tus: saved upload for ${filename} does not match the file (offset ${h.headers["upload-offset"]}, length ${h.headers["upload-length"]}); starting a new upload`);
          break;
        }
        location = saved.upload_url;
        offset = o;
        notice(`resuming upload of ${filename} at ${offset} of ${total} bytes`);
        break;
      } catch (err) {
        await backoff("resume HEAD", err);
      }
    }
    if (!location) safely(() => state!.delete(key), log);
    failures = 0;
  }
  const resumedAt = offset;

  // Creation.
  while (!location) {
    try {
      const res = await client.raw("POST", "/api/v1/uploads", {
        headers: {
          ...TUS,
          "Upload-Length": String(total),
          "Upload-Metadata": `filename ${Buffer.from(filename).toString("base64")}`,
        },
      });
      if (res.status !== 201) throw toShareError(res, "POST", "/api/v1/uploads");
      const loc = res.headers.location;
      if (!loc) throw new ShareError("tus creation returned no Location", "bad_response", res.status);
      location = client.resolve(loc);
      const exp = Date.parse(String(res.headers["upload-expires"] ?? ""));
      const expiresAt = Number.isFinite(exp) ? exp : Date.now() + DEFAULT_UPLOAD_TTL_MS;
      if (state) {
        safely(
          () => state.set(key, { share_url: client.baseUrl, path: absPath, size: total, mtime_ms: Math.trunc(st.mtimeMs), ctime_ms: st.ctimeMs, ino: st.ino, upload_url: location, expires_at: expiresAt }),
          log,
        );
      }
    } catch (err) {
      await backoff("create", err);
    }
  }
  const id = new URL(location).pathname.split("/").filter(Boolean).pop() ?? "";
  failures = 0;

  let needHead = false;
  while (offset < total) {
    try {
      if (needHead) {
        const h = await client.raw("HEAD", location, { headers: { ...TUS } });
        if (h.status !== 200 && h.status !== 204) throw toShareError(h, "HEAD", "/api/v1/uploads/<id>");
        const o = Number(h.headers["upload-offset"]);
        if (!Number.isFinite(o) || o < 0 || o > total) throw new ShareError("tus HEAD returned a bad Upload-Offset", "bad_response", h.status);
        if (o !== offset) log(`tus: resuming at ${o} of ${total}`);
        offset = o;
        needHead = false;
        if (offset >= total) break;
      }
      const end = Math.min(total, offset + chunkSize);
      const len = end - offset;
      const start = offset;
      const res = await client.raw("PATCH", location, {
        headers: { ...TUS, "Upload-Offset": String(start), "Content-Type": "application/offset+octet-stream" },
        body: { length: len, stream: () => fs.createReadStream(absPath, { start, end: end - 1 }) },
        timeoutMs: 300_000,
      });
      if (res.status !== 204 && res.status !== 200) throw toShareError(res, "PATCH", "/api/v1/uploads/<id>");
      const o = Number(res.headers["upload-offset"]);
      if (!Number.isFinite(o) || o <= start || o > total) {
        needHead = true;
        throw new ShareError("tus PATCH returned a bad Upload-Offset", "bad_response", 500);
      }
      offset = o;
      failures = 0;
      opts.onProgress?.(offset, total);
    } catch (err) {
      needHead = true;
      await backoff(`chunk at ${offset}`, err);
    }
  }
  return { id, location, key, resumedAt };
}
