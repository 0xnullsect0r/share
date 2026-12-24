// SPDX-License-Identifier: AGPL-3.0-or-later
// End to end against a real Share server. Skipped unless SHARE_E2E_URL and SHARE_E2E_TOKEN are set
// (e.g. the local stack from deploy/local-stack.sh, or production with care). Everything it creates
// is unlisted, expires in 30 minutes and is deleted at the end.

import assert from "node:assert/strict";
import crypto from "node:crypto";
import { test as nodeTest } from "node:test";
import { request } from "../src/http.ts";
import { ShareClient } from "../src/api.ts";
import { publish, update } from "../src/publish.ts";
import { tusUpload } from "../src/tus.ts";
import { bytes, FAKE, tmpdir, write } from "./helpers.ts";

const URL_ = process.env.SHARE_E2E_URL;
const TOKEN = process.env.SHARE_E2E_TOKEN;
const skip = !URL_ || !TOKEN ? "SHARE_E2E_URL and SHARE_E2E_TOKEN not set" : false;
const sha = (b: Buffer | string) => crypto.createHash("sha256").update(b).digest("hex");

// Each test carries the skip flag so the summary reports them as skipped, not passed.
const test = (name: string, fn: () => Promise<void>) => nodeTest(`e2e: ${name}`, { skip }, fn);
{
  const client = new ShareClient(URL_ ?? "http://invalid", TOKEN ?? "");
  const created: string[] = [];

  test("token check", async () => {
    const r = await client.tokenCheck();
    assert.equal(r.ok, true);
  });

  test("publish a file, download it byte-identical, update, comment, stats, delete", async () => {
    const dir = await tmpdir();
    const body = `# e2e ${Date.now()}\n\nHello from the share CLI test.\n`;
    const p = await write(dir, "e2e.md", body);
    const r = await publish(client, { path: p, title: `share e2e ${Date.now()}`, visibility: "unlisted", expires_in: "30m" });
    created.push(r.id);
    assert.equal(r.visibility, "unlisted");
    assert.equal(r.sha256, sha(body));
    const dl = await request({ method: "GET", url: r.download_url });
    assert.equal(dl.status, 200);
    assert.equal(sha(dl.body), sha(body));
    const item = await client.getItem(r.id);
    assert.equal(item.files[0].path, "e2e.md");
    const u = await update(client, r.id, { description: "updated by e2e" });
    assert.equal(u.id, r.id);
    const v = await update(client, r.id, { content: body + "\nv2\n", filename: "e2e.md" });
    assert.equal(v.version, 2);
    await client.replyComment(r.id, "e2e reply");
    const cs = await client.listComments({ item: r.id, status: "all" });
    assert.ok(cs.comments.length >= 1);
    const st = await client.stats(r.id);
    assert.equal(typeof st.views, "number");
  });

  test("tus upload (1 MB chunks) creates an item", async () => {
    const dir = await tmpdir();
    const data = bytes(3 * 1024 * 1024 + 123, 11);
    const p = await write(dir, "e2e.bin", data);
    const id = await tusUpload(client, p, { chunkSize: 1024 * 1024 });
    const r = await client.createItemJson({ title: "share e2e tus", visibility: "unlisted", expires_in: "30m", uploads: [{ id, path: "e2e.bin" }] });
    created.push(r.id);
    assert.equal(r.sha256, sha(data));
  });

  test("secret guard blocks before the network", async () => {
    await assert.rejects(publish(client, { content: `ANTHROPIC_API_KEY=${FAKE.anthropic}`, filename: "x.txt", visibility: "unlisted" }), /Secret guard/);
  });

  test("cleanup: delete everything created", async () => {
    for (const id of created) {
      const d = await client.deleteItem(id);
      assert.ok(d.deleted_at);
    }
  });
}
