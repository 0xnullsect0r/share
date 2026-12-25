// SPDX-License-Identifier: AGPL-3.0-or-later
// In-process fake of the Share token API (docs/share.md "Token API"), for tests. It validates
// request shapes strictly enough to catch client mistakes, records every request, and can
// inject faults into tus PATCH requests.

import crypto from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";

export const TOKEN = "test-token-123";

export interface Recorded {
  method: string;
  path: string;
  query: Record<string, string>;
  headers: http.IncomingHttpHeaders;
  json?: any;
  multipart?: { meta: any; files: { name: string; filename: string; contentType: string; size: number; sha256: string; body: Buffer }[] };
  bodyBytes: number;
}

interface FileRec {
  path: string;
  size: number;
  sha256: string;
}

interface ItemRec {
  id: string;
  meta: any;
  files: FileRec[];
  version: number;
  versions: { version: number; created_at: number }[];
  deleted_at: number | null;
  created_at: number;
}

interface Upload {
  id: string;
  length: number;
  offset: number;
  hash: crypto.Hash;
  sha256?: string;
  filename: string;
}

export interface Faults {
  /** Destroy the socket once a PATCH has received this many bytes (one shot per entry). */
  killPatchAfterBytes: number[];
  /** Answer the next PATCH requests with these statuses before reading the body. */
  patchStatuses: number[];
  /** Answer the next tus creation requests with these statuses. */
  createStatuses: number[];
  /** Answer the next upload HEAD requests with these statuses. */
  headStatuses?: number[];
}

const RAND = "abcdefghijkmnpqrstuvwxyz23456789";
function rid(n = 12) {
  let s = "";
  for (const b of crypto.randomBytes(n)) s += RAND[b % RAND.length];
  return s;
}

function kindOf(p: string): string {
  const ext = p.toLowerCase().split(".").pop() ?? "";
  if (ext === "md") return "markdown";
  if (ext === "pdf") return "pdf";
  if (["html", "htm"].includes(ext)) return "html";
  if (["png", "jpg", "jpeg", "gif", "webp", "svg"].includes(ext)) return "image";
  if (["zip", "mrpack", "jar"].includes(ext)) return "archive";
  if (ext === "txt") return "text";
  if (ext === "csv") return "csv";
  return "file";
}

function sha(buf: Buffer) {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

export function parseMultipart(body: Buffer, contentType: string) {
  const m = /boundary=(?:"([^"]+)"|([^;]+))/.exec(contentType);
  if (!m) throw new Error("no boundary");
  const boundary = Buffer.from(`--${m[1] ?? m[2]}`);
  const parts: { headers: Record<string, string>; body: Buffer }[] = [];
  let pos = body.indexOf(boundary);
  if (pos !== 0) throw new Error("body must start with the boundary");
  for (;;) {
    pos += boundary.length;
    if (body.subarray(pos, pos + 2).toString() === "--") {
      if (body.subarray(pos + 2).toString() !== "\r\n") throw new Error("bad multipart epilogue");
      break;
    }
    if (body.subarray(pos, pos + 2).toString() !== "\r\n") throw new Error("expected CRLF after boundary");
    pos += 2;
    const headEnd = body.indexOf("\r\n\r\n", pos);
    const headers: Record<string, string> = {};
    for (const line of body.subarray(pos, headEnd).toString().split("\r\n")) {
      const i = line.indexOf(":");
      headers[line.slice(0, i).trim().toLowerCase()] = line.slice(i + 1).trim();
    }
    const start = headEnd + 4;
    const next = body.indexOf(Buffer.concat([Buffer.from("\r\n"), boundary]), start);
    if (next < 0) throw new Error("unterminated part");
    parts.push({ headers, body: body.subarray(start, next) });
    pos = next + 2;
  }
  return parts;
}

export class FakeShare {
  server: http.Server;
  url = "";
  requests: Recorded[] = [];
  items = new Map<string, ItemRec>();
  uploads = new Map<string, Upload>();
  comments: any[] = [];
  aliases: any[] = [];
  faults: Faults = { killPatchAfterBytes: [], patchStatuses: [], createStatuses: [] };
  patchCount = 0;
  /** Called after each PATCH has been stored, before the response goes out. */
  onPatch?: (up: { id: string; offset: number; length: number }, count: number) => void;
  /** Upload ids that answer 410 Gone (as if expired). */
  gone = new Set<string>();
  private nextComment = 1;
  private nextAlias = 1;

  constructor() {
    this.server = http.createServer((req, res) => {
      this.handle(req, res).catch((e) => {
        if (!res.headersSent) this.send(res, 500, { error: String(e?.message ?? e), code: "fake_error" });
      });
    });
  }

  async start(): Promise<string> {
    await new Promise<void>((r) => this.server.listen(0, "127.0.0.1", r));
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
    return this.url;
  }

  async stop() {
    this.server.closeAllConnections();
    await new Promise<void>((r) => this.server.close(() => r()));
  }

  reqs(method: string, prefix: string) {
    return this.requests.filter((r) => r.method === method && r.path.startsWith(prefix));
  }

  private send(res: http.ServerResponse, status: number, body?: unknown, headers: Record<string, string> = {}) {
    if (body === undefined) {
      res.writeHead(status, headers);
      res.end();
      return;
    }
    const s = JSON.stringify(body);
    res.writeHead(status, { "Content-Type": "application/json", "Content-Length": String(Buffer.byteLength(s)), ...headers });
    res.end(s);
  }

  private async readBody(req: http.IncomingMessage): Promise<Buffer> {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    return Buffer.concat(chunks);
  }

  private itemJson(it: ItemRec) {
    const base = `${this.url}/${it.id}`;
    const m = it.meta;
    const primary = m.primary ?? it.files.find((f) => f.path === "index.html")?.path ?? it.files.find((f) => f.path === "README.md")?.path ?? it.files[0]?.path;
    const bundle = it.files.length > 1 || m.bundle === true;
    const comments = m.comments === undefined ? (bundle ? "off" : "on") : m.comments === true ? "on" : m.comments === false ? "off" : m.comments;
    return {
      id: it.id, url: base, kind: bundle ? "bundle" : kindOf(primary), title: m.title ?? primary, description: m.description ?? "",
      author: m.author ?? "Ari Cummings", visibility: m.visibility ?? "public", listed: Boolean(m.listed), comments,
      created_at: it.created_at, updated_at: Date.now(), expires_at: m.expires_at ?? null, max_downloads: m.max_downloads ?? null,
      views: 0, downloads: 0, size: it.files.reduce((a, f) => a + f.size, 0), version: it.version, primary, paper: m.paper ?? null,
      files: it.files.map((f) => ({
        path: f.path, size: f.size, sha256: f.sha256, mime: "application/octet-stream", kind: kindOf(f.path), status: "ready",
        download_url: `${base}/dl/${f.path}`, raw_url: `${base}/raw/${f.path}`,
        derived: { pdf_url: null, thumb_url: null, poster_url: null, width: null, height: null, listing: null, mrpack: null },
      })),
      versions: it.versions, zip_url: bundle ? `${base}/zip` : null, deleted_at: it.deleted_at,
    };
  }

  private summary(it: ItemRec) {
    const j = this.itemJson(it);
    return {
      id: j.id, url: j.url, kind: j.kind, title: j.title, description: j.description, visibility: j.visibility, listed: j.listed,
      size: j.size, views: 0, downloads: 0, comments_count: 0, created_at: j.created_at, updated_at: j.updated_at,
      expires_at: j.expires_at, deleted_at: j.deleted_at, version: j.version,
    };
  }

  private validateMeta(meta: any): string | null {
    const allowed = new Set(["title", "description", "author", "slug", "visibility", "password", "expires_in", "expires_at", "max_downloads", "comments", "listed", "paper", "bundle", "primary"]);
    for (const k of Object.keys(meta)) if (!allowed.has(k)) return `unknown field ${k}`;
    if (meta.visibility && !["public", "unlisted", "password"].includes(meta.visibility)) return "bad visibility";
    if (meta.visibility === "password" && !meta.password) return "password required";
    if (meta.expires_in !== undefined) {
      const e = meta.expires_in;
      if (!(typeof e === "number" && e > 0) && !(typeof e === "string" && /^\d+[mhd]$/.test(e))) return "bad expires_in";
    }
    if (meta.comments !== undefined && typeof meta.comments !== "boolean") return "comments must be bool on create";
    return null;
  }

  /** Files from a create/version body. Returns null and sends an error on bad input. */
  private filesFrom(rec: Recorded, res: http.ServerResponse): { meta: any; files: FileRec[] } | null {
    if (rec.multipart) {
      const files = rec.multipart.files.map((f) => ({ path: f.filename, size: f.size, sha256: f.sha256 }));
      if (files.length === 0) return this.send(res, 400, { error: "no files", code: "invalid_fields" }), null;
      return { meta: rec.multipart.meta, files };
    }
    const j = rec.json ?? {};
    const { content, filename, format, uploads, ...meta } = j;
    if (content !== undefined) {
      if (uploads) return this.send(res, 400, { error: "content and uploads", code: "invalid_fields" }), null;
      if (!filename && !format) return this.send(res, 400, { error: "filename or format", code: "invalid_fields" }), null;
      const buf = Buffer.from(content);
      return { meta, files: [{ path: filename, size: buf.length, sha256: sha(buf) }] };
    }
    if (Array.isArray(uploads)) {
      const files: FileRec[] = [];
      for (const u of uploads) {
        const up = this.uploads.get(u.id);
        if (!up || up.offset !== up.length || typeof u.path !== "string") {
          return this.send(res, 400, { error: `upload ${u.id} not complete`, code: "upload_incomplete" }), null;
        }
        files.push({ path: u.path, size: up.length, sha256: up.sha256! });
      }
      return { meta, files };
    }
    this.send(res, 400, { error: "no content", code: "invalid_fields" });
    return null;
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse) {
    const u = new URL(req.url ?? "/", "http://x");
    const p = u.pathname;
    const rec: Recorded = { method: req.method ?? "", path: p, query: Object.fromEntries(u.searchParams), headers: req.headers, bodyBytes: 0 };
    this.requests.push(rec);

    if (req.headers.authorization !== `Bearer ${TOKEN}`) {
      req.resume();
      return this.send(res, 401, { error: "missing or bad token", code: "token" });
    }

    // tus
    if (p === "/api/v1/uploads" && req.method === "POST") {
      const st = this.faults.createStatuses.shift();
      if (st) return this.send(res, st, { error: "injected", code: "injected" });
      if (req.headers["tus-resumable"] !== "1.0.0") return this.send(res, 412, { error: "tus", code: "tus_version" });
      const length = Number(req.headers["upload-length"]);
      const md = String(req.headers["upload-metadata"] ?? "");
      const fm = /(?:^|,)\s*filename ([A-Za-z0-9+/=]+)/.exec(md);
      if (!Number.isInteger(length) || length < 0 || !fm) return this.send(res, 400, { error: "bad creation", code: "invalid_fields" });
      const id = crypto.randomBytes(16).toString("hex");
      this.uploads.set(id, { id, length, offset: 0, hash: crypto.createHash("sha256"), filename: Buffer.from(fm[1], "base64").toString() });
      if (length === 0) this.uploads.get(id)!.sha256 = sha(Buffer.alloc(0));
      return this.send(res, 201, undefined, { Location: `/api/v1/uploads/${id}`, "Tus-Resumable": "1.0.0", "Upload-Expires": new Date(Date.now() + 86400e3).toUTCString() });
    }
    const um = /^\/api\/v1\/uploads\/([0-9a-f]{32})$/.exec(p);
    if (um) {
      if (this.gone.has(um[1])) return req.resume(), this.send(res, 410, { error: "upload expired", code: "gone" });
      const up = this.uploads.get(um[1]);
      if (!up) return req.resume(), this.send(res, 404, { error: "no upload", code: "not_found" });
      if (req.method === "HEAD") {
        const hs = this.faults.headStatuses?.shift();
        if (hs) return this.send(res, hs, { error: "injected", code: "injected" });
        res.writeHead(200, { "Upload-Offset": String(up.offset), "Upload-Length": String(up.length), "Tus-Resumable": "1.0.0", "Cache-Control": "no-store" });
        return res.end();
      }
      if (req.method === "DELETE") return this.uploads.delete(up.id), this.send(res, 204);
      if (req.method === "PATCH") {
        this.patchCount++;
        const st = this.faults.patchStatuses.shift();
        if (st) return req.resume(), this.send(res, st, { error: "injected", code: "injected" });
        if (req.headers["content-type"] !== "application/offset+octet-stream") return req.resume(), this.send(res, 415, { error: "ct", code: "content_type" });
        if (Number(req.headers["upload-offset"]) !== up.offset) return req.resume(), this.send(res, 409, { error: "offset mismatch", code: "offset" });
        const len = Number(req.headers["content-length"]);
        if (!Number.isInteger(len) || len > 64 * 1024 * 1024 || up.offset + len > up.length) return req.resume(), this.send(res, 413, { error: "too big", code: "too_large" });
        const killAt = this.faults.killPatchAfterBytes[0];
        let got = 0;
        for await (const c of req) {
          let chunk = c as Buffer;
          if (killAt !== undefined && got + chunk.length >= killAt) {
            chunk = chunk.subarray(0, killAt - got);
            up.hash.update(chunk);
            up.offset += chunk.length;
            this.faults.killPatchAfterBytes.shift();
            req.socket.destroy();
            return;
          }
          got += chunk.length;
          up.hash.update(chunk);
          up.offset += chunk.length;
        }
        rec.bodyBytes = got;
        if (up.offset === up.length) up.sha256 = up.hash.digest("hex");
        this.onPatch?.(up, this.patchCount);
        return this.send(res, 204, undefined, { "Upload-Offset": String(up.offset), "Tus-Resumable": "1.0.0" });
      }
    }

    const body = await this.readBody(req);
    rec.bodyBytes = body.length;
    const ct = String(req.headers["content-type"] ?? "");
    if (body.length) {
      if (ct.startsWith("application/json")) rec.json = JSON.parse(body.toString());
      else if (ct.startsWith("multipart/form-data")) {
        if (Number(req.headers["content-length"]) !== body.length) return this.send(res, 400, { error: "content-length mismatch", code: "bad_length" });
        const parts = parseMultipart(body, ct);
        const metaPart = parts.find((x) => /name="meta"/.test(x.headers["content-disposition"] ?? ""));
        rec.multipart = {
          meta: metaPart ? JSON.parse(metaPart.body.toString()) : undefined,
          files: parts
            .filter((x) => /name="file"/.test(x.headers["content-disposition"] ?? ""))
            .map((x) => {
              const fn = /filename="((?:[^"\\]|\\.)*)"/.exec(x.headers["content-disposition"])![1].replace(/\\(.)/g, "$1");
              return { name: "file", filename: fn, contentType: x.headers["content-type"], size: x.body.length, sha256: sha(x.body), body: Buffer.from(x.body) };
            }),
        };
        if (!rec.multipart.meta) return this.send(res, 400, { error: "meta part required", code: "invalid_fields" });
      }
    }

    if (p === "/api/v1/token/check" && req.method === "GET") return this.send(res, 200, { ok: true, quota: { used: 1024, limit: 60 * 1024 ** 3, per_file: 10 * 1024 ** 3 } });

    if (p === "/api/v1/items" && req.method === "POST") {
      const got = this.filesFrom(rec, res);
      if (!got) return;
      const err = this.validateMeta(got.meta);
      if (err) return this.send(res, 400, { error: err, code: "invalid_fields" });
      const vis = got.meta.visibility ?? "public";
      let id = vis === "public" ? String(got.meta.slug ?? got.meta.title ?? got.files[0].path).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") : rid();
      if (this.items.has(id)) id = `${id}-2`;
      const meta = { ...got.meta };
      delete meta.password;
      if (meta.expires_in) meta.expires_at = Date.now() + 86400e3;
      delete meta.expires_in;
      const now = Date.now();
      const it: ItemRec = { id, meta, files: got.files, version: 1, versions: [{ version: 1, created_at: now }], deleted_at: null, created_at: now };
      this.items.set(id, it);
      const j = this.itemJson(it);
      const prim = j.files.find((f) => f.path === j.primary)!;
      return this.send(res, 201, { id, url: j.url, download_url: prim.download_url, visibility: j.visibility, expires_at: j.expires_at, sha256: prim.sha256, warnings: [], item: j });
    }
    if (p === "/api/v1/items" && req.method === "GET") {
      const q = (u.searchParams.get("q") ?? "").toLowerCase();
      const deleted = u.searchParams.get("deleted") === "1";
      const all = [...this.items.values()].filter((it) => (deleted ? it.deleted_at : !it.deleted_at) && (!q || it.id.includes(q) || String(it.meta.title ?? "").toLowerCase().includes(q)));
      const limit = Number(u.searchParams.get("limit") ?? 20);
      return this.send(res, 200, { items: all.slice(0, limit).map((it) => this.summary(it)), total: all.length });
    }
    const im = /^\/api\/v1\/items\/([^/]+)(\/versions|\/restore|\/comments)?$/.exec(p);
    if (im) {
      const it = this.items.get(decodeURIComponent(im[1]));
      if (!it) return this.send(res, 404, { error: "no such item", code: "not_found" });
      const sub = im[2];
      if (!sub && req.method === "GET") return this.send(res, 200, this.itemJson(it));
      if (!sub && req.method === "PATCH") {
        const f = rec.json ?? {};
        let previous_id: string | undefined;
        for (const [k, v] of Object.entries(f)) {
          if (k === "password") continue;
          if (k === "expires_in") it.meta.expires_at = Date.now() + 3600e3;
          else it.meta[k] = v;
        }
        if (f.visibility && f.visibility !== "public" && it.id.length !== 12) {
          if (f.visibility === "password" && !f.password) return this.send(res, 400, { error: "password required", code: "invalid_fields" });
          previous_id = it.id;
          this.items.delete(it.id);
          it.id = rid();
          this.items.set(it.id, it);
        }
        return this.send(res, 200, previous_id ? { ...this.itemJson(it), previous_id } : this.itemJson(it));
      }
      if (!sub && req.method === "DELETE") {
        it.deleted_at = Date.now();
        return this.send(res, 200, { id: it.id, deleted_at: it.deleted_at, purge_after: it.deleted_at + 30 * 86400e3 });
      }
      if (sub === "/restore" && req.method === "POST") return (it.deleted_at = null), this.send(res, 200, this.itemJson(it));
      if (sub === "/versions" && req.method === "POST") {
        const got = this.filesFrom(rec, res);
        if (!got) return;
        it.files = got.files;
        if (got.meta.primary) it.meta.primary = got.meta.primary;
        it.version++;
        it.versions.push({ version: it.version, created_at: Date.now() });
        return this.send(res, 200, this.itemJson(it));
      }
      if (sub === "/comments" && req.method === "POST") {
        if (typeof rec.json?.body !== "string") return this.send(res, 400, { error: "body", code: "invalid_fields" });
        const c = { id: this.nextComment++, name: "Ari", body: rec.json.body, created_at: Date.now(), owner: true, item_id: it.id, status: "visible" };
        this.comments.push(c);
        return this.send(res, 201, { comment: c });
      }
    }
    if (p === "/api/v1/comments" && req.method === "GET") {
      const item = u.searchParams.get("item");
      const status = u.searchParams.get("status") ?? "visible";
      return this.send(res, 200, { comments: this.comments.filter((c) => (!item || c.item_id === item) && (status === "all" || c.status === status)) });
    }
    const cm = /^\/api\/v1\/comments\/(\d+)$/.exec(p);
    if (cm && req.method === "PATCH") {
      const c = this.comments.find((x) => x.id === Number(cm[1]));
      if (!c) return this.send(res, 404, { error: "no comment", code: "not_found" });
      const a = rec.json?.action;
      if (!["hide", "unhide", "delete"].includes(a)) return this.send(res, 400, { error: "action", code: "invalid_fields" });
      c.status = a === "hide" ? "hidden" : a === "unhide" ? "visible" : "deleted";
      return this.send(res, 200, c);
    }
    const sm = /^\/api\/v1\/stats\/([^/]+)$/.exec(p);
    if (sm && req.method === "GET") {
      if (!this.items.has(sm[1])) return this.send(res, 404, { error: "no such item", code: "not_found" });
      return this.send(res, 200, { views: 3, downloads: 2, comments: 1, daily: [{ day: "2026-12-23", views: 3, downloads: 2 }] });
    }
    if (p === "/api/v1/aliases" && req.method === "GET") return this.send(res, 200, { aliases: this.aliases });
    if (p === "/api/v1/aliases" && req.method === "POST") {
      const a = rec.json ?? {};
      const keys = ["path", "item", "file", "mode", "prefix", "until"];
      const got = Object.keys(a).filter((k) => k !== "keep_private");
      if (got.sort().join() !== [...keys].sort().join()) return this.send(res, 400, { error: "alias fields", code: "invalid_fields" });
      if (!String(a.path).startsWith("/") || !["serve", "redirect"].includes(a.mode)) return this.send(res, 400, { error: "alias", code: "invalid_fields" });
      if (a.keep_private !== undefined && typeof a.keep_private !== "boolean") return this.send(res, 400, { error: "keep_private must be a boolean", code: "invalid_fields" });
      const keepPrivate = a.keep_private === true;
      if (keepPrivate && a.mode !== "redirect") return this.send(res, 400, { error: "keep_private is only valid with mode redirect", code: "invalid_fields" });
      if (this.aliases.some((x) => x.path === a.path)) return this.send(res, 409, { error: "alias path already exists", code: "conflict" });
      const target = this.items.get(String(a.item));
      if (!target || target.deleted_at) return this.send(res, 404, { error: "no such item", code: "not_found" });
      const vis = target.meta.visibility ?? "public";
      if (vis !== "public" && a.mode === "serve") return this.send(res, 400, { error: "serve aliases are only allowed for public items", code: "invalid_fields" });
      if (vis !== "public" && !keepPrivate) return this.send(res, 400, { error: `item is ${vis}: a redirect alias needs keep_private`, code: "invalid_fields" });
      const alias = { id: this.nextAlias++, ...a, keep_private: keepPrivate, created_at: Date.now() };
      this.aliases.push(alias);
      return this.send(res, 201, alias);
    }
    const am = /^\/api\/v1\/aliases\/(\d+)$/.exec(p);
    if (am && req.method === "DELETE") {
      this.aliases = this.aliases.filter((a) => a.id !== Number(am[1]));
      return this.send(res, 204);
    }
    return this.send(res, 404, { error: "no route", code: "not_found" });
  }

  /** Test helper: add a visitor comment. */
  addComment(itemId: string, name: string, body: string) {
    const c = { id: this.nextComment++, name, body, created_at: Date.now(), owner: false, item_id: itemId, status: "visible" };
    this.comments.push(c);
    return c;
  }
}
