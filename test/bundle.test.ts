// SPDX-License-Identifier: AGPL-3.0-or-later
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { collectFiles } from "../src/bundle.ts";
import { tmpdir, write } from "./helpers.ts";

test("single file publishes as itself", async () => {
  const d = await tmpdir();
  const p = await write(d, "paper.md", "# hi");
  const c = await collectFiles([p]);
  assert.equal(c.bundle, false);
  assert.deepEqual(c.files.map((f) => [f.relPath, f.size]), [["paper.md", 4]]);
});

test("directory walk: relative posix paths, sorted, skips .git/.ssh/secret names/symlinks", async () => {
  const d = await tmpdir();
  await write(d, "site/index.html", "<h1>x</h1>");
  await write(d, "site/css/a.css", "a{}");
  await write(d, "site/.git/config", "[core]");
  await write(d, "site/.ssh/id_ed25519", "k");
  await write(d, "site/.env", "A=1");
  await write(d, "site/sub/.env.local", "A=1");
  await write(d, "site/server.pem", "x");
  await write(d, "site/id_rsa", "x");
  await write(d, "site/id_rsa.pub", "ssh-ed25519 AAAA");
  await fs.symlink("/etc/passwd", path.join(d, "site/link"));
  const c = await collectFiles([path.join(d, "site")]);
  assert.equal(c.bundle, true);
  assert.deepEqual(c.files.map((f) => f.relPath), ["css/a.css", "id_rsa.pub", "index.html"]);
  const w = c.warnings.join("\n");
  for (const s of [".git/", ".ssh/", ".env", "sub/.env.local", "server.pem", "id_rsa:", "link: symlink"]) assert.ok(w.includes(s), `warning for ${s}: ${w}`);
});

test("several paths make a bundle; directories keep their name as prefix", async () => {
  const d = await tmpdir();
  const a = await write(d, "a.txt", "a");
  await write(d, "docs/b.md", "b");
  const c = await collectFiles([a, path.join(d, "docs")]);
  assert.equal(c.bundle, true);
  assert.deepEqual(c.files.map((f) => f.relPath), ["a.txt", "docs/b.md"]);
});

test("an explicitly named secret file is kept for the guard to block, not silently skipped", async () => {
  const d = await tmpdir();
  const p = await write(d, ".env", "X=1");
  const c = await collectFiles([p]);
  assert.deepEqual(c.files.map((f) => f.relPath), [".env"]);
});

test("errors: missing path, empty dir, duplicate names", async () => {
  const d = await tmpdir();
  await assert.rejects(collectFiles([path.join(d, "nope")]), /not found/);
  await fs.mkdir(path.join(d, "empty"));
  await assert.rejects(collectFiles([path.join(d, "empty")]), /nothing to publish/);
  const x = await write(d, "one/x.txt", "1");
  const y = await write(d, "two/x.txt", "2");
  await assert.rejects(collectFiles([x, y]), /both be published as "x.txt"/);
});
