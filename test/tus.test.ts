// SPDX-License-Identifier: AGPL-3.0-or-later
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { after, before, beforeEach, test } from "node:test";
import { ShareClient } from "../src/api.ts";
import { tusUpload } from "../src/tus.ts";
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
beforeEach(() => {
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
