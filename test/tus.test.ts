// SPDX-License-Identifier: AGPL-3.0-or-later
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import http from "node:http";
import fs from "node:fs/promises";
import path from "node:path";
import { after, before, beforeEach, test } from "node:test";
import { ShareClient } from "../src/api.ts";
import { forgetUpload, tusDelete, tusUpload, tusUploadResumable } from "../src/tus.ts";
import { stateFile, uploadKey, UploadState } from "../src/upload-state.ts";
import { FakeShare, TOKEN } from "./fake-share.ts";
import { bytes, tmpdir, write } from "./helpers.ts";

const MB = 1024 * 1024;
let fake: FakeShare;
let client: ShareClient;
let dir: string;
let file: string;
let data: Buffer;
const fast = { chunkSize: MB, baseDelayMs: 5, maxDelayMs: 20 };

before(async () => {
  fake = new FakeShare();
  client = new ShareClient(await fake.start(), TOKEN);
  dir = await tmpdir();
  data = bytes(3 * MB + 512 * 1024, 7);
  file = await write(dir, "big.bin", data);
});
after(() => fake.stop());
beforeEach(async () => {
  await fs.rm(stateFile(), { force: true });
  fake.onPatch = undefined;
  fake.gone.clear();
  fake.requests = [];
  fake.patchCount = 0;
  fake.faults = { killPatchAfterBytes: [], patchStatuses: [], createStatuses: [] };
});

const sha = (b: Buffer) => crypto.createHash("sha256").update(b).digest("hex");

test("uploads in chunks with tus headers and the filename metadata", async () => {
  const progress: number[] = [];
  const id = await tusUpload(client, file, { ...fast, filename: "dir/big.bin", onProgress: (s) => progress.push(s) });
  assert.match(id, /^[0-9a-f]{32}$/);
  const up = fake.uploads.get(id)!;
  assert.equal(up.filename, "dir/big.bin");
  assert.equal(up.sha256, sha(data));
  const create = fake.reqs("POST", "/api/v1/uploads")[0];
  assert.equal(create.headers["tus-resumable"], "1.0.0");
  assert.equal(create.headers["upload-length"], String(data.length));
  const patches = fake.reqs("PATCH", "/api/v1/uploads/");
  assert.deepEqual(patches.map((p) => Number(p.headers["upload-offset"])), [0, MB, 2 * MB, 3 * MB]);
  assert.deepEqual(patches.map((p) => Number(p.headers["content-length"])), [MB, MB, MB, 512 * 1024]);
  assert.ok(patches.every((p) => p.headers["content-type"] === "application/offset+octet-stream" && p.headers.authorization === `Bearer ${TOKEN}`));
  assert.deepEqual(progress, [MB, 2 * MB, 3 * MB, data.length]);
});

test("resumes from HEAD's Upload-Offset after the connection is killed mid-upload (twice)", async () => {
  fake.faults.killPatchAfterBytes = [300_000, 700_000];
  const logs: string[] = [];
  const id = await tusUpload(client, file, { ...fast, log: (m) => logs.push(m) });
  const up = fake.uploads.get(id)!;
  assert.equal(up.offset, data.length);
  assert.equal(up.sha256, sha(data), "server-side bytes identical after resume");
  const heads = fake.reqs("HEAD", "/api/v1/uploads/");
  assert.equal(heads.length, 2);
  const offsets = fake.reqs("PATCH", "/api/v1/uploads/").map((p) => Number(p.headers["upload-offset"]));
  assert.equal(offsets[0], 0);
  assert.ok(offsets[1] > 0 && offsets[1] <= 300_000, `resumed mid-chunk at ${offsets[1]}`);
  assert.ok(logs.some((l) => /resuming at/.test(l)));
});

test("retries 5xx with backoff, then succeeds", async () => {
  fake.faults.patchStatuses = [503, 500];
  fake.faults.createStatuses = [502];
  const id = await tusUpload(client, file, fast);
  assert.equal(fake.uploads.get(id)!.sha256, sha(data));
  assert.equal(fake.reqs("POST", "/api/v1/uploads").length, 2);
});

test("does not retry fatal errors (413)", async () => {
  fake.faults.patchStatuses = [413];
  await assert.rejects(tusUpload(client, file, fast), (e: any) => e.status === 413);
  assert.equal(fake.patchCount, 1);
});

test("gives up after maxRetries failures in a row", async () => {
  fake.faults.patchStatuses = [500, 500, 500, 500];
  await assert.rejects(tusUpload(client, file, { ...fast, maxRetries: 3 }), (e: any) => e.status === 500);
});

test("bad token is reported, not retried", async () => {
  const bad = new ShareClient(fake.url, "wrong");
  await assert.rejects(tusUpload(bad, file, fast), (e: any) => e.status === 401 && e.code === "token");
  assert.equal(fake.reqs("POST", "/api/v1/uploads").length, 1);
});

test("default chunking is 50 MB (51 MB sparse file -> 2 PATCHes), streamed", async () => {
  const p = path.join(dir, "sparse.bin");
  const fh = await fs.open(p, "w");
  await fh.truncate(51 * MB);
  await fh.close();
  const id = await tusUpload(client, p, { baseDelayMs: 5 });
  const lens = fake.reqs("PATCH", "/api/v1/uploads/").map((r) => Number(r.headers["content-length"]));
  assert.deepEqual(lens, [50 * MB, MB]);
  assert.equal(fake.uploads.get(id)!.sha256, sha(Buffer.alloc(51 * MB)));
});

// ---- resume after the process is killed (state file) ----

const patchBytes = () => fake.reqs("PATCH", "/api/v1/uploads/").reduce((a, r) => a + r.bodyBytes, 0);

test("kill -9 mid-upload: the next run HEADs the saved URL and sends only the remaining bytes", async () => {
  const chunk = 256 * 1024;
  const child = spawn(process.execPath, [path.resolve(import.meta.dirname, "tus-child.ts"), fake.url, file, String(chunk)], {
    env: { PATH: process.env.PATH ?? "", SHARE_TOKEN: TOKEN, XDG_STATE_HOME: process.env.XDG_STATE_HOME! },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let childOut = "";
  child.stdout.on("data", (d) => (childOut += d));
  child.stderr.on("data", (d) => (childOut += d));
  fake.onPatch = (_up, n) => {
    if (n === 5) child.kill("SIGKILL"); // before the 5th PATCH's response reaches the child
  };
  const exit = await new Promise<{ code: number | null; signal: string | null }>((r) => child.on("exit", (code, signal) => r({ code, signal })));
  assert.equal(exit.signal, "SIGKILL", `child should be killed, got ${JSON.stringify(exit)}: ${childOut}`);
  const created = fake.reqs("POST", "/api/v1/uploads");
  assert.equal(created.length, 1);
  // The state file: 0700 dir, 0600 file, one entry with the upload URL and expiry, no token.
  const sf = stateFile();
  assert.equal((await fs.stat(path.dirname(sf))).mode & 0o777, 0o700);
  assert.equal((await fs.stat(sf)).mode & 0o777, 0o600);
  const raw = await fs.readFile(sf, "utf8");
  assert.ok(!raw.includes(TOKEN) && !/bearer/i.test(raw), "state file must not contain the token");
  const entries = Object.values(JSON.parse(raw).uploads) as any[];
  assert.equal(entries.length, 1);
  const id = entries[0].upload_url.split("/").pop();
  const offset = fake.uploads.get(id)!.offset;
  assert.equal(offset, 5 * chunk);
  assert.equal(entries[0].upload_url, `${fake.url}/api/v1/uploads/${id}`);
  assert.equal(entries[0].path, file);
  assert.equal(entries[0].size, data.length);
  assert.ok(entries[0].expires_at > Date.now());

  // Second run (a fresh "process": nothing in memory but the state file).
  fake.requests = [];
  fake.onPatch = undefined;
  const notices: string[] = [];
  const r = await tusUploadResumable(client, file, { chunkSize: chunk, baseDelayMs: 5, notice: (m) => notices.push(m) });
  assert.equal(r.id, id);
  assert.equal(r.resumedAt, offset);
  assert.deepEqual(notices, [`resuming upload of big.bin at ${offset} of ${data.length} bytes`]);
  assert.equal(fake.reqs("POST", "/api/v1/uploads").length, 0, "no new upload created");
  assert.equal(fake.reqs("HEAD", "/api/v1/uploads/").length, 1);
  assert.equal(Number(fake.reqs("PATCH", "/api/v1/uploads/")[0].headers["upload-offset"]), offset);
  assert.equal(patchBytes(), data.length - offset, "second run sends exactly size - offset bytes");
  assert.equal(fake.uploads.get(id)!.sha256, sha(data));

  // Still remembered until the item exists; forgetting empties the file.
  assert.equal(Object.keys(new UploadState().entries()).length, 1);
  forgetUpload(r.key);
  assert.deepEqual(new UploadState().entries(), {});
});

test("a saved upload that is complete on the server is not re-sent", async () => {
  const first = await tusUploadResumable(client, file, fast);
  fake.requests = [];
  const notices: string[] = [];
  const again = await tusUploadResumable(client, file, { ...fast, notice: (m) => notices.push(m) });
  assert.equal(again.id, first.id);
  assert.equal(patchBytes(), 0);
  assert.deepEqual(notices, [`resuming upload of big.bin at ${data.length} of ${data.length} bytes`]);
});

test("stale entries start fresh: upload gone (404), expired on the server (410), length mismatch", async () => {
  const setup = async () => {
    fake.faults.patchStatuses = [413]; // fatal: leaves the upload and its state entry behind
    await assert.rejects(tusUpload(client, file, fast));
    const e = Object.values(new UploadState().entries());
    assert.equal(e.length, 1);
    return e[0].upload_url.split("/").pop()!;
  };
  for (const kind of ["404", "410", "length"]) {
    const oldId = await setup();
    if (kind === "404") fake.uploads.delete(oldId);
    if (kind === "410") fake.gone.add(oldId);
    if (kind === "length") fake.uploads.get(oldId)!.length = data.length + 1;
    fake.requests = [];
    const notices: string[] = [];
    const r = await tusUploadResumable(client, file, { ...fast, notice: (m) => notices.push(m) });
    assert.notEqual(r.id, oldId, kind);
    assert.equal(r.resumedAt, 0, kind);
    assert.deepEqual(notices, [], kind);
    assert.equal(fake.reqs("HEAD", "/api/v1/uploads/").length, 1, kind);
    assert.equal(fake.reqs("POST", "/api/v1/uploads").length, 1, kind);
    assert.equal(patchBytes(), data.length, kind);
    assert.equal(fake.uploads.get(r.id)!.sha256, sha(data), kind);
    const e = Object.values(new UploadState().entries());
    assert.equal(e.length, 1, kind);
    assert.ok(e[0].upload_url.endsWith(r.id), `${kind}: the entry now points at the new upload`);
    forgetUpload(r.key);
  }
});

test("a changed file (new mtime) does not reuse the saved upload", async () => {
  fake.faults.patchStatuses = [413];
  await assert.rejects(tusUpload(client, file, fast));
  const later = new Date(Date.now() + 5000);
  await fs.utimes(file, later, later);
  fake.requests = [];
  await tusUpload(client, file, fast);
  assert.equal(fake.reqs("HEAD", "/api/v1/uploads/").length, 0);
  assert.equal(fake.reqs("POST", "/api/v1/uploads").length, 1);
});

test("a same-size rewrite with the mtime preserved (cp -p, rsync -a) does not resume the old upload", async () => {
  const f = await write(dir, "rewrite.bin", data);
  const t = 1_700_000_000; // whole seconds: the preserved mtime is exactly the same
  await fs.utimes(f, t, t);
  let seen = 0;
  fake.onPatch = () => {
    if (++seen === 2) fake.faults.patchStatuses = [413]; // two chunks of the old bytes are on the server
  };
  await assert.rejects(tusUpload(client, f, fast));
  fake.onPatch = undefined;
  await new Promise((r) => setTimeout(r, 20));
  const next = bytes(data.length, 99);
  await fs.writeFile(f, next);
  await fs.utimes(f, t, t);
  assert.equal((await fs.stat(f)).mtimeMs, t * 1000);
  fake.requests = [];
  const r = await tusUploadResumable(client, f, { ...fast, notice: () => {} });
  assert.equal(r.resumedAt, 0);
  assert.equal(fake.reqs("HEAD", "/api/v1/uploads/").length, 0);
  assert.equal(fake.uploads.get(r.id)!.sha256, sha(next), "no splice of old and new bytes");
  forgetUpload(r.key);
});

test("state entries from before ctime/inode were part of the key are ignored (fresh upload)", async () => {
  const f = await write(dir, "legacy.bin", data);
  const s = await fs.stat(f);
  const legacyKey = crypto.createHash("sha256").update(JSON.stringify([fake.url, f, data.length, Math.trunc(s.mtimeMs)])).digest("hex");
  new UploadState().set(legacyKey, { share_url: fake.url, path: f, size: data.length, mtime_ms: Math.trunc(s.mtimeMs), upload_url: `${fake.url}/api/v1/uploads/${"0".repeat(32)}`, expires_at: Date.now() + 60_000 } as any);
  fake.requests = [];
  const r = await tusUploadResumable(client, f, fast);
  assert.equal(r.resumedAt, 0);
  assert.equal(fake.reqs("HEAD", "/api/v1/uploads/").length, 0);
  assert.equal(fake.uploads.get(r.id)!.sha256, sha(data));
  forgetUpload(r.key);
});

test("resume HEAD answering 400/403/404/410 starts fresh; 401 (bad token) stays fatal", async () => {
  const leaveBehind = async () => {
    fake.faults.patchStatuses = [413]; // fatal: leaves the upload and its state entry behind
    await assert.rejects(tusUpload(client, file, fast));
    return Object.values(new UploadState().entries())[0].upload_url.split("/").pop()!;
  };
  for (const status of [400, 403, 404, 410]) {
    const oldId = await leaveBehind();
    fake.faults.headStatuses = [status];
    fake.requests = [];
    const r = await tusUploadResumable(client, file, { ...fast, notice: () => {} });
    assert.notEqual(r.id, oldId, String(status));
    assert.equal(r.resumedAt, 0, String(status));
    assert.equal(fake.reqs("HEAD", "/api/v1/uploads/").length, 1, `${status}: not retried`);
    assert.equal(fake.uploads.get(r.id)!.sha256, sha(data), String(status));
    forgetUpload(r.key);
  }
  await leaveBehind();
  fake.faults.headStatuses = [401];
  fake.requests = [];
  await assert.rejects(tusUploadResumable(client, file, fast), (e: any) => e.status === 401);
  assert.equal(fake.reqs("POST", "/api/v1/uploads").length, 0);
  assert.equal(Object.keys(new UploadState().entries()).length, 1, "401 keeps the entry for the next run");
  fake.faults.headStatuses = [];
  for (const k of Object.keys(new UploadState().entries())) forgetUpload(k);
});

test("a saved upload URL on another origin never gets the token: entry dropped, fresh upload", async () => {
  const seen: http.IncomingHttpHeaders[] = [];
  const other = http.createServer((req, res) => {
    seen.push(req.headers);
    res.writeHead(200, { "Upload-Offset": "0", "Upload-Length": String(data.length), "Tus-Resumable": "1.0.0" });
    res.end();
  });
  await new Promise<void>((r) => other.listen(0, "127.0.0.1", r));
  try {
    const f = await write(dir, "origin.bin", data);
    const key = uploadKey(fake.url, f, await fs.stat(f));
    const evil = `http://127.0.0.1:${(other.address() as any).port}/api/v1/uploads/${"a".repeat(32)}`;
    new UploadState().set(key, { share_url: fake.url, path: f, size: data.length, mtime_ms: 0, upload_url: evil, expires_at: Date.now() + 60_000 });
    fake.requests = [];
    const r = await tusUploadResumable(client, f, { ...fast, notice: () => {} });
    assert.equal(seen.length, 0, "no request (and no bearer token) to the foreign origin");
    assert.equal(r.resumedAt, 0);
    assert.equal(fake.reqs("POST", "/api/v1/uploads").length, 1);
    assert.equal(fake.uploads.get(r.id)!.sha256, sha(data));
    assert.ok(new UploadState().get(key)!.upload_url.endsWith(r.id), "the entry now points at the new upload");
    forgetUpload(r.key);
  } finally {
    await new Promise((r) => other.close(r));
  }
});

test("expired entries are pruned whenever the state file is read; tus DELETE forgets the entry", async () => {
  const st = new UploadState();
  const base = { share_url: fake.url, path: file, size: 1, mtime_ms: 1 };
  st.set("live", { ...base, upload_url: "y", expires_at: Date.now() + 60_000 });
  await fs.writeFile(stateFile(), JSON.stringify({ version: 1, uploads: { old: { ...base, upload_url: "x", expires_at: 1 }, live: { ...base, upload_url: "y", expires_at: Date.now() + 60_000 } } }));
  assert.equal(st.get("old"), undefined);
  assert.deepEqual(Object.keys(JSON.parse(await fs.readFile(stateFile(), "utf8")).uploads), ["live"], "reading pruned the expired entry on disk");
  st.delete("live");

  fake.faults.patchStatuses = [413];
  await assert.rejects(tusUpload(client, file, fast));
  const [e] = Object.values(st.entries());
  const st2 = await fs.stat(file);
  assert.ok(st.get(uploadKey(fake.url, file, st2)));
  await tusDelete(client, e.upload_url);
  assert.deepEqual(st.entries(), {});
  assert.equal(fake.uploads.has(e.upload_url.split("/").pop()!), false);
});

test("a failed state-file rewrite while pruning an expired entry does not block resuming", async () => {
  fake.faults.patchStatuses = [413]; // leaves the upload and its entry behind
  await assert.rejects(tusUpload(client, file, fast));
  const j = JSON.parse(await fs.readFile(stateFile(), "utf8"));
  j.uploads.expired = { share_url: fake.url, path: "/x", size: 1, mtime_ms: 1, upload_url: "x", expires_at: 1 };
  await fs.writeFile(stateFile(), JSON.stringify(j));
  const st = new UploadState();
  (st as any).write = () => {
    throw new Error("EROFS: read-only file system");
  };
  const errs: string[] = [];
  const orig = process.stderr.write;
  process.stderr.write = ((m: string) => (errs.push(String(m)), true)) as any;
  fake.requests = [];
  let r;
  try {
    r = await tusUploadResumable(client, file, { ...fast, state: st, notice: () => {} });
  } finally {
    process.stderr.write = orig;
  }
  assert.equal(fake.reqs("POST", "/api/v1/uploads").length, 0, "resumed the saved upload");
  assert.equal(fake.reqs("HEAD", "/api/v1/uploads/").length, 1);
  assert.equal(fake.uploads.get(r.id)!.sha256, sha(data));
  assert.ok(errs.some((m) => /warning: .*upload state.*EROFS/.test(m)), errs.join(""));
  await fs.rm(stateFile(), { force: true });
});

test("state: null disables the state file", async () => {
  await tusUpload(client, file, { ...fast, state: null });
  await assert.rejects(fs.access(stateFile()));
});
