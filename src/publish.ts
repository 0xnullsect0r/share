// SPDX-License-Identifier: AGPL-3.0-or-later
// Publishing logic shared by the MCP tools and the CLI: resolve the source (paths or inline
// content), run the secret guard, pick the transport (multipart for small sets, tus for large
// files), and create the item or a new version.

import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { CreateResult, Item, ShareClient, UploadRef } from "./api.ts";
import { collectFiles, type LocalFile } from "./bundle.ts";
import { ShareError, usage } from "./errors.ts";
import { parseExpires } from "./expires.ts";
import { buildMultipart } from "./multipart.ts";
import { formatFinding, guardFiles } from "./secret-guard.ts";
import { DEFAULT_CHUNK, forgetUpload, tusUploadResumable, type TusOptions } from "./tus.ts";
import { UploadState } from "./upload-state.ts";

export type Visibility = "public" | "unlisted" | "password";

export interface PaperInput {
  subtitle?: string;
  authors?: string[];
  date?: string;
  abstract?: string;
  cover_path?: string;
}

export interface SourceInput {
  path?: string;
  paths?: string[];
  content?: string;
  filename?: string;
  allow_secret_risk?: boolean;
}

export interface PublishInput extends SourceInput {
  title?: string;
  description?: string;
  author?: string;
  slug?: string;
  visibility?: Visibility;
  password?: string;
  expires_in?: string | number;
  max_downloads?: number;
  comments?: boolean;
  listed?: boolean;
  paper?: PaperInput;
}

export interface UpdateInput extends SourceInput {
  title?: string;
  description?: string;
  author?: string;
  slug?: string;
  visibility?: Visibility;
  password?: string;
  /** "7d" etc., or "never" to clear the expiry. */
  expires_in?: string | number;
  /** A number, or null to clear. */
  max_downloads?: number | null;
  comments?: boolean | "on" | "off" | "locked";
  listed?: boolean;
  paper?: PaperInput;
}

export interface Limits {
  /** Largest total size sent as one multipart POST (100 MB). */
  multipartTotal: number;
  /** Any single file larger than this goes through tus (50 MB). */
  singleFile: number;
  /** Largest inline `content` sent as JSON (10 MB); bigger content is uploaded as a file. */
  contentJson: number;
  tus: TusOptions;
}

export const DEFAULT_LIMITS: Limits = {
  multipartTotal: 100 * 1024 * 1024,
  singleFile: 50 * 1024 * 1024,
  contentJson: 10 * 1024 * 1024,
  tus: { chunkSize: DEFAULT_CHUNK },
};

export interface PublishResult {
  url: string;
  download_url: string;
  id: string;
  visibility: string;
  expires_at: string | null;
  sha256: string;
  warnings: string[];
  kind?: string;
  files?: number;
  /** Only present when the client generated the password. Send it to Ari by DM only. */
  password?: string;
}

type Source =
  | { type: "content"; content: string; filename: string; warnings: string[] }
  | { type: "files"; files: LocalFile[]; bundle: boolean; primary?: string; cover?: string; warnings: string[] };

interface Prepared {
  source: Source;
  cleanup: () => Promise<void>;
}

function hasSource(s: SourceInput): boolean {
  return Boolean(s.path || (s.paths && s.paths.length) || s.content !== undefined);
}

async function prepareSource(input: SourceInput, paper: PaperInput | undefined, limits: Limits): Promise<Prepared> {
  const given = [input.path ? 1 : 0, input.paths?.length ? 1 : 0, input.content !== undefined ? 1 : 0].reduce((a, b) => a + b, 0);
  if (given === 0) throw usage("give one of: path, paths, or content + filename");
  if (given > 1) throw usage("give only one of: path, paths, or content + filename");

  let tmpDir: string | null = null;
  const cleanup = async () => {
    if (tmpDir) await fs.rm(tmpDir, { recursive: true, force: true });
  };

  try {
    let inputs: string[];
    if (input.content !== undefined) {
      const filename = (input.filename ?? "").trim();
      if (!filename) throw usage("content needs a filename (e.g. paper.md, page.html, notes.txt)");
      if (filename.includes("/") || filename.includes("\\") || filename === "." || filename === "..") {
        throw usage("filename must be a plain file name, without directories");
      }
      const big = Buffer.byteLength(input.content) > limits.contentJson;
      if (!paper?.cover_path && !big) {
        return { source: { type: "content", content: input.content, filename, warnings: [] }, cleanup };
      }
      // Too big for JSON, or it needs a cover file alongside: publish it as a file instead.
      tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "share-"));
      await fs.writeFile(path.join(tmpDir, filename), input.content);
      inputs = [path.join(tmpDir, filename)];
    } else {
      inputs = input.path ? [input.path] : (input.paths as string[]);
    }

    const c = await collectFiles(inputs);
    const src: Source = { type: "files", files: c.files, bundle: c.bundle, warnings: c.warnings };
    if (paper?.cover_path) {
      const coverAbs = path.resolve(paper.cover_path.replace(/^~(?=\/|$)/, process.env.HOME ?? "~"));
      const st = await fs.stat(coverAbs).catch(() => null);
      if (!st?.isFile()) throw usage(`cover_path not found: ${paper.cover_path}`, "not_found");
      const existing = src.files.find((f) => f.absPath === coverAbs);
      if (existing) src.cover = existing.relPath;
      else {
        const rel = path.basename(coverAbs);
        if (src.files.some((f) => f.relPath === rel)) throw usage(`cover file name "${rel}" clashes with a published file`, "duplicate_path");
        if (!src.bundle) src.primary = src.files[0].relPath;
        src.files.push({ absPath: coverAbs, relPath: rel, size: st.size });
        src.bundle = true;
        src.cover = rel;
      }
    }
    return { source: src, cleanup };
  } catch (e) {
    await cleanup();
    throw e;
  }
}

async function runGuard(source: Source, allow: boolean | undefined): Promise<string[]> {
  const findings =
    source.type === "content"
      ? await guardFiles([{ relPath: source.filename, content: source.content }])
      : await guardFiles(source.files.map((f) => ({ absPath: f.absPath, relPath: f.relPath })));
  const warned = findings.filter((f) => f.level === "warn").map((f) => `secret guard: ${formatFinding(f)} (check before sharing the link)`);
  const lines = findings.filter((f) => f.level !== "warn").map(formatFinding);
  if (lines.length === 0) return warned;
  if (!allow) {
    throw new ShareError(
      `Secret guard blocked the publish (nothing was uploaded):\n- ${lines.join("\n- ")}\n` +
        "Remove the secret, or only if you are sure it is not one, retry with allow_secret_risk: true (--allow-secret-risk).",
      "secret_risk",
    );
  }
  return [...lines.map((l) => `secret guard overridden: ${l}`), ...warned];
}

export function generatePassword(): string {
  // 18 chars from an unambiguous alphabet (~93 bits).
  const alphabet = "abcdefghjkmnpqrstuvwxyzABCDEFGHJKMNPQRSTUVWXYZ23456789";
  const bytes = crypto.randomBytes(18);
  let s = "";
  for (const b of bytes) s += alphabet[b % alphabet.length];
  return s;
}

function paperMeta(paper: PaperInput | undefined, cover: string | undefined): Record<string, unknown> | undefined {
  if (!paper) return undefined;
  const out: Record<string, unknown> = {};
  if (paper.subtitle !== undefined) out.subtitle = paper.subtitle;
  if (paper.authors !== undefined) out.authors = paper.authors;
  if (paper.date !== undefined) out.date = paper.date;
  if (paper.abstract !== undefined) out.abstract = paper.abstract;
  if (cover) out.cover = cover;
  return out;
}

function resolveVisibility(v: Visibility | undefined, password: string | undefined): { visibility?: Visibility; password?: string; generated?: string } {
  if (password && v && v !== "password") throw usage(`a password only works with visibility "password" (got "${v}")`);
  if (password) return { visibility: "password", password };
  if (v === "password") {
    const g = generatePassword();
    return { visibility: "password", password: g, generated: g };
  }
  return { visibility: v };
}

function isoOrNull(v: number | string | null | undefined): string | null {
  if (v === null || v === undefined) return null;
  if (typeof v === "number") return new Date(v).toISOString();
  return v;
}

/** Upload files and create the item (or a version when `versionOf` is set). */
async function sendFiles(
  client: ShareClient,
  files: LocalFile[],
  meta: Record<string, unknown>,
  limits: Limits,
  versionOf?: string,
): Promise<{ created?: CreateResult; item?: Item }> {
  const total = files.reduce((a, f) => a + f.size, 0);
  const useTus = total > limits.multipartTotal || files.some((f) => f.size > limits.singleFile);
  if (!useTus) {
    const mp = buildMultipart(meta, files);
    if (versionOf) return { item: await client.addVersionMultipart(versionOf, mp) };
    return { created: await client.createItemMultipart(mp) };
  }
  const uploads: UploadRef[] = [];
  const keys: string[] = [];
  const state = limits.tus.state === null ? null : (limits.tus.state ?? new UploadState());
  for (const f of files) {
    const r = await tusUploadResumable(client, f.absPath, { ...limits.tus, state, filename: f.relPath });
    uploads.push({ id: r.id, path: f.relPath });
    keys.push(r.key);
  }
  const body = { ...meta, uploads };
  // Uploads stay remembered until the item (or version) exists, so a run killed before or during
  // the POST resumes (or skips straight to the POST) when the same command runs again.
  const out = versionOf ? { item: await client.addVersionJson(versionOf, body) } : { created: await client.createItemJson(body) };
  for (const k of keys) forgetUpload(k, state, limits.tus.log);
  return out;
}

export async function publish(client: ShareClient, input: PublishInput, limits: Limits = DEFAULT_LIMITS): Promise<PublishResult> {
  const vis = resolveVisibility(input.visibility, input.password);
  const meta: Record<string, unknown> = {};
  if (input.title !== undefined) meta.title = input.title;
  if (input.description !== undefined) meta.description = input.description;
  if (input.author !== undefined) meta.author = input.author;
  if (input.slug !== undefined) meta.slug = input.slug;
  meta.visibility = vis.visibility ?? "public";
  if (vis.password) meta.password = vis.password;
  if (input.expires_in !== undefined && input.expires_in !== "") Object.assign(meta, parseExpires(input.expires_in));
  if (input.max_downloads !== undefined) meta.max_downloads = input.max_downloads;
  if (input.comments !== undefined) meta.comments = input.comments;
  if (input.listed !== undefined) meta.listed = input.listed;

  const { source, cleanup } = await prepareSource(input, input.paper, limits);
  try {
    const warnings = [...source.warnings, ...(await runGuard(source, input.allow_secret_risk))];
    let res: CreateResult;
    if (source.type === "content") {
      const p = paperMeta(input.paper, undefined);
      if (p) meta.paper = p;
      res = await client.createItemJson({ ...meta, content: source.content, filename: source.filename });
    } else {
      const p = paperMeta(input.paper, source.cover);
      if (p) meta.paper = p;
      if (source.bundle) meta.bundle = true;
      if (source.primary) meta.primary = source.primary;
      res = (await sendFiles(client, source.files, meta, limits)).created as CreateResult;
    }
    const out: PublishResult = {
      url: res.url,
      download_url: res.download_url,
      id: res.id,
      visibility: res.visibility,
      expires_at: isoOrNull(res.expires_at),
      sha256: res.sha256,
      warnings: [...warnings, ...(res.warnings ?? [])],
      kind: res.item?.kind,
      files: res.item?.files?.length,
    };
    if (vis.generated) out.password = vis.generated;
    return out;
  } finally {
    await cleanup();
  }
}

export interface UpdateResult {
  id: string;
  url: string;
  download_url?: string;
  previous_id?: string;
  visibility: string;
  version: number;
  expires_at: string | null;
  comments: string;
  listed: boolean;
  title: string;
  warnings: string[];
  password?: string;
}

export async function update(client: ShareClient, id: string, input: UpdateInput, limits: Limits = DEFAULT_LIMITS): Promise<UpdateResult> {
  const fields: Record<string, unknown> = {};
  for (const k of ["title", "description", "author", "slug", "listed", "comments"] as const) {
    if (input[k] !== undefined) fields[k] = input[k];
  }
  if (input.max_downloads !== undefined) fields.max_downloads = input.max_downloads;
  let generated: string | undefined;
  if (input.visibility !== undefined || input.password !== undefined) {
    const vis = resolveVisibility(input.visibility, input.password);
    if (vis.visibility) fields.visibility = vis.visibility;
    if (vis.password) fields.password = vis.password;
    generated = vis.generated;
  }
  if (input.expires_in !== undefined && input.expires_in !== "") {
    const e = typeof input.expires_in === "string" ? input.expires_in.trim().toLowerCase() : input.expires_in;
    if (e === "never" || e === "none" || e === "0") fields.expires_at = null;
    else Object.assign(fields, parseExpires(input.expires_in));
  }

  let warnings: string[] = [];
  let item: Item | undefined;
  const currentId = id;
  if (hasSource(input)) {
    const { source, cleanup } = await prepareSource(input, input.paper, limits);
    try {
      warnings = [...source.warnings, ...(await runGuard(source, input.allow_secret_risk))];
      // Fetch the item first: fails fast on a wrong id before any upload, and lets us warn when
      // the primary file name (and so its /dl/<filename> download URL) changes.
      const before = await client.getItem(currentId);
      if (source.type === "content") {
        item = await client.addVersionJson(currentId, { content: source.content, filename: source.filename });
      } else {
        const meta: Record<string, unknown> = {};
        if (source.primary) meta.primary = source.primary;
        if (source.bundle) meta.bundle = true;
        item = (await sendFiles(client, source.files, meta, limits, currentId)).item;
      }
      if (input.paper) fields.paper = paperMeta(input.paper, source.type === "files" ? source.cover : undefined);
      if (item && before.primary && item.primary && before.primary !== item.primary) {
        const oldDl = before.files?.find((f) => f.path === before.primary)?.download_url ?? `${before.url}/dl/${before.primary}`;
        warnings.push(
          `the primary file name changed from "${before.primary}" to "${item.primary}": the old download link ${oldDl} now returns 404 ` +
            "(the item page URL is unchanged). Upload with the same file name to keep shared download links working.",
        );
      }
    } finally {
      await cleanup();
    }
  } else if (input.paper) {
    if (input.paper.cover_path) throw usage("paper.cover_path needs a path/paths upload in the same update");
    fields.paper = paperMeta(input.paper, undefined);
  }

  if (Object.keys(fields).length > 0) item = await client.patchItem(currentId, fields);
  if (!item) throw usage("nothing to update: give metadata fields and/or a path/paths/content for a new version");
  const dl = item.files?.find((f) => f.path === item!.primary)?.download_url;
  const out: UpdateResult = {
    id: item.id,
    url: item.url,
    ...(dl ? { download_url: dl } : {}),
    visibility: item.visibility,
    version: item.version,
    expires_at: isoOrNull(item.expires_at),
    comments: item.comments,
    listed: item.listed,
    title: item.title,
    warnings,
  };
  if (item.previous_id) out.previous_id = item.previous_id;
  if (generated) out.password = generated;
  return out;
}
