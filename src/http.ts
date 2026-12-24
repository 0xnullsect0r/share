// SPDX-License-Identifier: AGPL-3.0-or-later
// Minimal HTTP client on node:http/https. Request bodies can be streamed from disk with a known
// length, so large uploads never sit in memory. Responses are buffered (the API only returns JSON).

import http from "node:http";
import https from "node:https";
import type { Readable } from "node:stream";

export type Body =
  | string
  | Buffer
  | { length: number; stream: () => Readable };

export interface HttpRequest {
  method: string;
  url: string;
  headers?: Record<string, string>;
  body?: Body;
  /** Idle socket timeout in ms (default 120 s). */
  timeoutMs?: number;
}

export interface HttpResponse {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
}

export class NetworkError extends Error {
  override name = "NetworkError";
}

export function request(req: HttpRequest): Promise<HttpResponse> {
  const url = new URL(req.url);
  const lib = url.protocol === "https:" ? https : http;
  const headers: Record<string, string> = { ...(req.headers ?? {}) };
  let length: number | undefined;
  if (req.body !== undefined) {
    if (typeof req.body === "string") length = Buffer.byteLength(req.body);
    else if (Buffer.isBuffer(req.body)) length = req.body.length;
    else length = req.body.length;
    headers["Content-Length"] = String(length);
  } else if (req.method !== "GET" && req.method !== "HEAD" && req.method !== "OPTIONS") {
    headers["Content-Length"] = "0";
  }

  return new Promise<HttpResponse>((resolve, reject) => {
    let settled = false;
    let responded = false;
    const fail = (err: unknown) => {
      if (settled) return;
      settled = true;
      const msg = err instanceof Error ? err.message : String(err);
      reject(new NetworkError(`${req.method} ${url.pathname}: ${msg}`));
    };
    const r = lib.request(
      url,
      { method: req.method, headers, agent: false },
      (res) => {
        responded = true;
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("error", fail);
        res.on("aborted", () => fail(new Error("response aborted")));
        res.on("end", () => {
          if (settled) return;
          settled = true;
          resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) });
        });
      },
    );
    r.setTimeout(req.timeoutMs ?? 120_000, () => r.destroy(new Error("timed out")));
    // A server may answer (e.g. 401 before reading the body) and close while we are still writing;
    // once a response has arrived, request-side write errors are not the result.
    r.on("error", (e) => {
      if (!responded) fail(e);
    });
    const body = req.body;
    if (body === undefined) r.end();
    else if (typeof body === "string" || Buffer.isBuffer(body)) r.end(body);
    else {
      const s = body.stream();
      s.on("error", (e) => {
        fail(e);
        r.destroy(e);
      });
      s.pipe(r);
    }
  });
}
