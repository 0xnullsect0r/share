// SPDX-License-Identifier: AGPL-3.0-or-later
// tus 1.0.0 client (creation + core). Streams a file from disk in chunks (50 MB by default), and on
// any failure backs off, asks the server for its Upload-Offset (HEAD) and resumes from there.

import fs from "node:fs";
import path from "node:path";
import { toShareError, type ShareClient } from "./api.ts";
import { ShareError } from "./errors.ts";
import { NetworkError } from "./http.ts";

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

export async function tusUpload(client: ShareClient, absPath: string, opts: TusOptions = {}): Promise<string> {
  const chunkSize = opts.chunkSize ?? DEFAULT_CHUNK;
  const maxRetries = opts.maxRetries ?? 8;
  const base = opts.baseDelayMs ?? 1000;
  const maxDelay = opts.maxDelayMs ?? 30_000;
  const log = opts.log ?? (() => {});
  const total = (await fs.promises.stat(absPath)).size;
  const filename = opts.filename ?? path.basename(absPath);

  let failures = 0;
  const backoff = async (what: string, err: unknown) => {
    failures++;
    if (failures > maxRetries || !retryable(err)) throw err;
    const delay = Math.min(maxDelay, base * 2 ** (failures - 1));
    log(`tus: ${what} failed (${err instanceof Error ? err.message : String(err)}); retry ${failures}/${maxRetries} in ${delay} ms`);
    await sleep(delay);
  };

  // Creation.
  let location = "";
  for (;;) {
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
      break;
    } catch (err) {
      await backoff("create", err);
    }
  }
  const id = new URL(location).pathname.split("/").filter(Boolean).pop() ?? "";
  failures = 0;

  let offset = 0;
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
  return id;
}
