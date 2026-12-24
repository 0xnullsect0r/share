// SPDX-License-Identifier: AGPL-3.0-or-later
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { test } from "node:test";
import { buildMultipart } from "../src/multipart.ts";
import { parseMultipart } from "./fake-share.ts";
import { bytes, tmpdir, write } from "./helpers.ts";

async function collect(s: NodeJS.ReadableStream): Promise<Buffer> {
  const out: Buffer[] = [];
  for await (const c of s) out.push(c as Buffer);
  return Buffer.concat(out);
}

test("multipart body: exact length, meta part first, file parts with relative filenames", async () => {
  const d = await tmpdir();
  const big = bytes(3 * 1024 * 1024 + 7);
  const a = await write(d, "a.md", "# A\r\n--not-a-boundary\r\n");
  const b = await write(d, "docs/b.bin", big);
  const files = [
    { absPath: a, relPath: "a.md", size: 23 },
    { absPath: b, relPath: 'docs/we"ird.bin', size: big.length },
  ];
  const mp = buildMultipart({ title: "T", bundle: true }, files);
  const body = await collect(mp.stream());
  assert.equal(body.length, mp.length);
  assert.match(mp.contentType, /^multipart\/form-data; boundary=----share[0-9a-f]{24}$/);
  const parts = parseMultipart(body, mp.contentType);
  assert.equal(parts.length, 3);
  assert.match(parts[0].headers["content-disposition"], /name="meta"/);
  assert.deepEqual(JSON.parse(parts[0].body.toString()), { title: "T", bundle: true });
  assert.match(parts[1].headers["content-disposition"], /name="file"; filename="a.md"/);
  assert.equal(parts[1].headers["content-type"], "text/markdown");
  assert.equal(parts[1].body.toString(), "# A\r\n--not-a-boundary\r\n");
  assert.match(parts[2].headers["content-disposition"], /filename="docs\/we\\"ird.bin"/);
  assert.equal(crypto.createHash("sha256").update(parts[2].body).digest("hex"), crypto.createHash("sha256").update(big).digest("hex"));
});

test("multipart stream fails if a file changes size", async () => {
  const d = await tmpdir();
  const a = await write(d, "a.txt", "abc");
  const mp = buildMultipart({}, [{ absPath: a, relPath: "a.txt", size: 10 }]);
  await assert.rejects(collect(mp.stream()), /changed size/);
});
