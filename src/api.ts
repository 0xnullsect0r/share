// SPDX-License-Identifier: AGPL-3.0-or-later
// Typed wrapper over the Share token API (docs/share.md, "Token API").

import { ShareError } from "./errors.ts";
import { request, type Body, type HttpResponse } from "./http.ts";
import type { Multipart } from "./multipart.ts";

export interface ItemFile {
  path: string;
  size: number;
  sha256: string;
  mime: string;
  kind: string;
  status: string;
  download_url: string;
  raw_url: string;
  derived?: Record<string, unknown>;
}

export interface Item {
  id: string;
  url: string;
  kind: string;
  title: string;
  description: string;
  author: string;
  visibility: "public" | "unlisted" | "password";
  listed: boolean;
  comments: "on" | "off" | "locked";
  created_at: number;
  updated_at: number;
  expires_at: number | string | null;
  max_downloads: number | null;
  views: number;
  downloads: number;
  size: number;
  version: number;
  primary: string;
  paper: Record<string, unknown> | null;
  files: ItemFile[];
  versions: { version: number; created_at: number }[];
  zip_url: string | null;
  deleted_at: number | null;
  previous_id?: string;
}

export interface CreateResult {
  id: string;
  url: string;
  download_url: string;
  visibility: string;
  expires_at: number | string | null;
  sha256: string;
  warnings: string[];
  item: Item;
}

export interface Alias {
  id: number | string;
  path: string;
  item: string;
  file: string;
  mode: "serve" | "redirect";
  prefix: boolean;
  until: string | null;
  /** Redirect alias to an unlisted or password item (the server requires this flag for those). */
  keep_private?: boolean;
  created_at?: number;
}

export interface UploadRef {
  id: string;
  path: string;
}

export interface CallOptions {
  json?: unknown;
  body?: Body;
  headers?: Record<string, string>;
  query?: Record<string, string | number | boolean | undefined | null>;
  timeoutMs?: number;
}

export class ShareClient {
  readonly baseUrl: string;
  private readonly token: string;

  constructor(baseUrl: string, token: string) {
    this.baseUrl = baseUrl.replace(/\/+$/, "");
    this.token = token;
  }

  /** Absolute URL for an API path or a Location header value. */
  resolve(p: string): string {
    return new URL(p, this.baseUrl + "/").toString();
  }

  authHeaders(): Record<string, string> {
    return { Authorization: `Bearer ${this.token}`, "User-Agent": "share-cli/0.1" };
  }

  /** Raw request with auth; does not throw on HTTP errors. */
  async raw(method: string, p: string, opts: CallOptions = {}): Promise<HttpResponse> {
    let url = this.resolve(p);
    if (opts.query) {
      const u = new URL(url);
      for (const [k, v] of Object.entries(opts.query)) {
        if (v !== undefined && v !== null && v !== "") u.searchParams.set(k, String(v));
      }
      url = u.toString();
    }
    const headers: Record<string, string> = { ...this.authHeaders(), Accept: "application/json", ...(opts.headers ?? {}) };
    let body = opts.body;
    if (opts.json !== undefined) {
      body = JSON.stringify(opts.json);
      headers["Content-Type"] = "application/json";
    }
    return request({ method, url, headers, body, timeoutMs: opts.timeoutMs });
  }

  /** JSON request; throws ShareError on non-2xx. */
  async call<T>(method: string, p: string, opts: CallOptions = {}): Promise<T> {
    const res = await this.raw(method, p, opts);
    if (res.status < 200 || res.status >= 300) throw toShareError(res, method, p);
    if (res.status === 204 || res.body.length === 0) return undefined as T;
    try {
      return JSON.parse(res.body.toString("utf8")) as T;
    } catch {
      throw new ShareError(`${method} ${p}: response is not JSON (HTTP ${res.status})`, "bad_response", res.status);
    }
  }

  tokenCheck() {
    return this.call<{ ok: boolean; quota: { used: number; limit: number; per_file: number } }>("GET", "/api/v1/token/check");
  }

  createItemJson(body: Record<string, unknown>) {
    return this.call<CreateResult>("POST", "/api/v1/items", { json: body, timeoutMs: 600_000 });
  }

  createItemMultipart(mp: Multipart) {
    return this.call<CreateResult>("POST", "/api/v1/items", {
      body: { length: mp.length, stream: mp.stream },
      headers: { "Content-Type": mp.contentType },
      timeoutMs: 600_000,
    });
  }

  addVersionJson(id: string, body: Record<string, unknown>) {
    return this.call<Item>("POST", `/api/v1/items/${enc(id)}/versions`, { json: body, timeoutMs: 600_000 });
  }

  addVersionMultipart(id: string, mp: Multipart) {
    return this.call<Item>("POST", `/api/v1/items/${enc(id)}/versions`, {
      body: { length: mp.length, stream: mp.stream },
      headers: { "Content-Type": mp.contentType },
      timeoutMs: 600_000,
    });
  }

  listItems(q: { q?: string; kind?: string; visibility?: string; deleted?: boolean; limit?: number; offset?: number } = {}) {
    return this.call<{ items: Record<string, unknown>[]; total: number }>("GET", "/api/v1/items", {
      query: { q: q.q, kind: q.kind, visibility: q.visibility, deleted: q.deleted ? 1 : undefined, limit: q.limit, offset: q.offset },
    });
  }

  getItem(id: string) {
    return this.call<Item>("GET", `/api/v1/items/${enc(id)}`);
  }

  patchItem(id: string, fields: Record<string, unknown>) {
    return this.call<Item>("PATCH", `/api/v1/items/${enc(id)}`, { json: fields });
  }

  deleteItem(id: string) {
    return this.call<{ id: string; deleted_at: number; purge_after: number }>("DELETE", `/api/v1/items/${enc(id)}`);
  }

  restoreItem(id: string) {
    return this.call<Item>("POST", `/api/v1/items/${enc(id)}/restore`);
  }

  listComments(q: { item?: string; status?: string; limit?: number } = {}) {
    return this.call<{ comments: Record<string, unknown>[] }>("GET", "/api/v1/comments", {
      query: { item: q.item, status: q.status, limit: q.limit },
    });
  }

  moderateComment(commentId: string | number, action: "hide" | "unhide" | "delete") {
    return this.call<Record<string, unknown>>("PATCH", `/api/v1/comments/${enc(String(commentId))}`, { json: { action } });
  }

  replyComment(itemId: string, body: string) {
    return this.call<Record<string, unknown>>("POST", `/api/v1/items/${enc(itemId)}/comments`, { json: { body } });
  }

  stats(id: string) {
    return this.call<Record<string, unknown>>("GET", `/api/v1/stats/${enc(id)}`);
  }

  listAliases() {
    return this.call<{ aliases: Alias[] }>("GET", "/api/v1/aliases");
  }

  createAlias(a: { path: string; item: string; file: string; mode: "serve" | "redirect"; prefix: boolean; until: string | null; keep_private?: boolean }) {
    return this.call<Alias>("POST", "/api/v1/aliases", { json: a });
  }

  deleteAlias(id: string | number) {
    return this.call<void>("DELETE", `/api/v1/aliases/${enc(String(id))}`);
  }
}

function enc(s: string): string {
  return encodeURIComponent(s);
}

export function toShareError(res: HttpResponse, method: string, p: string): ShareError {
  let code = `http_${res.status}`;
  let message = "";
  try {
    const j = JSON.parse(res.body.toString("utf8")) as { error?: string; code?: string };
    if (j.code) code = j.code;
    if (j.error) message = j.error;
  } catch {
    message = res.body.toString("utf8").slice(0, 200).trim();
  }
  if (res.status === 401) message = message || "token rejected";
  return new ShareError(`${method} ${p}: HTTP ${res.status} ${code}${message ? `: ${message}` : ""}`, code, res.status);
}

/** Accept an item id or a full share URL (https://share.aricummings.com/<id>[/...]). */
export function itemIdFrom(input: string): string {
  const s = input.trim();
  if (/^https?:\/\//.test(s)) {
    const u = new URL(s);
    const seg = u.pathname.split("/").filter(Boolean)[0];
    if (seg) return decodeURIComponent(seg);
  }
  return s.replace(/^\/+|\/+$/g, "");
}
