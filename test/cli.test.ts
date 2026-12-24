// SPDX-License-Identifier: AGPL-3.0-or-later
import assert from "node:assert/strict";
import path from "node:path";
import { after, before, beforeEach, test } from "node:test";
import { main } from "../src/cli.ts";
import type { Limits } from "../src/publish.ts";
import { FakeShare, TOKEN } from "./fake-share.ts";
import { bytes, FAKE, tmpdir, write } from "./helpers.ts";

let fake: FakeShare;
let dir: string;
const KB = 1024;
const limits: Limits = { multipartTotal: 64 * KB, singleFile: 32 * KB, contentJson: 16 * KB, tus: { chunkSize: 16 * KB, baseDelayMs: 5 } };

before(async () => {
  fake = new FakeShare();
  await fake.start();
  dir = await tmpdir();
});
after(() => fake.stop());
beforeEach(() => {
  fake.requests = [];
});

async function run(...argv: string[]) {
  let out = "";
  let err = "";
  const code = await main(argv, { out: (s) => (out += s), err: (s) => (err += s), env: { SHARE_URL: fake.url + "/", SHARE_TOKEN: TOKEN }, limits });
  return { code, out, err };
}

test("put prints the URL; flags map to metadata", async () => {
  const p = await write(dir, "hello.md", "# Hello");
  const r = await run("put", p, "--title", "Hello World", "--description", "D", "--author", "A", "--expires", "24h", "--no-comments", "--listed", "--slug", "hello-x");
  assert.equal(r.code, 0, r.err);
  assert.equal(r.out, `${fake.url}/hello-x\n`);
  assert.deepEqual(fake.reqs("POST", "/api/v1/items")[0].multipart!.meta, {
    title: "Hello World", description: "D", author: "A", slug: "hello-x", visibility: "public", expires_in: "24h", comments: false, listed: true,
  });
});

test("put --json returns the publish result; --visibility password prints the generated password on stderr", async () => {
  const p = await write(dir, "secret-ish.txt", "family notes");
  const r = await run("put", p, "--visibility", "password", "--json");
  assert.equal(r.code, 0, r.err);
  const j = JSON.parse(r.out);
  assert.equal(j.visibility, "password");
  assert.match(j.password, /^[A-Za-z2-9]{18}$/);
  const r2 = await run("put", p, "--visibility", "password");
  assert.match(r2.err, /password \(generated; send it to Ari by DM only\): [A-Za-z2-9]{18}/);
});

test("put with the secret guard: exit 3 and nothing sent; --allow-secret-risk overrides", async () => {
  const p = await write(dir, "leak/config.txt", `OPENAI_API_KEY=${FAKE.openai}\n`);
  const r = await run("put", p);
  assert.equal(r.code, 3);
  assert.match(r.err, /Secret guard blocked/);
  assert.equal(fake.requests.length, 0);
  const ok = await run("put", p, "--allow-secret-risk", "--visibility", "unlisted");
  assert.equal(ok.code, 0, ok.err);
  assert.match(ok.err, /warning: secret guard overridden/);
});

test("put --alias registers a serve alias for the file", async () => {
  const p = await write(dir, "packs/x.mrpack", bytes(100));
  const r = await run("put", p, "--title", "Pack X", "--alias", "/conquest/x.mrpack", "--json");
  assert.equal(r.code, 0, r.err);
  const j = JSON.parse(r.out);
  assert.equal(j.aliases.length, 1);
  assert.deepEqual(fake.reqs("POST", "/api/v1/aliases")[0].json, { path: "/conquest/x.mrpack", item: "pack-x", file: "x.mrpack", mode: "serve", prefix: false, until: null });
});

test("put bundle --alias-prefix with redirect mode", async () => {
  const d = path.join(dir, "dadfolder");
  await write(d, "demo.html", "<p>demo</p>");
  await write(d, "notes.txt", "n");
  const r = await run("put", d, "--visibility", "unlisted", "--alias-prefix", "dad", "--alias-mode", "redirect", "--alias-until", "2027-03-23T00:00:00Z");
  assert.equal(r.code, 0, r.err);
  const a = fake.reqs("POST", "/api/v1/aliases")[0].json;
  assert.deepEqual({ ...a, item: "?" }, { path: "/dad", item: "?", file: "", mode: "redirect", prefix: true, until: "2027-03-23T00:00:00Z" });
  assert.match(a.item, /^[a-z2-9]{12}$/);
  const bad = await run("put", d, "--alias", "/dad/demo.html");
  assert.equal(bad.code, 2);
  assert.match(bad.err, /--alias needs a single file/);
});

test("put of a large file uses tus", async () => {
  const p = await write(dir, "big.zip", bytes(50 * KB, 8));
  const r = await run("put", p);
  assert.equal(r.code, 0, r.err);
  assert.ok(fake.reqs("PATCH", "/api/v1/uploads/").length >= 3);
});

test("ls, get, stats, rm, restore", async () => {
  await run("put", await write(dir, "lsme.md", "# x"), "--title", "Ls Me");
  const ls = await run("ls", "ls");
  assert.equal(ls.code, 0, ls.err);
  assert.match(ls.out, /^ls-me\tmarkdown\tpublic\t3 B\t0v\/0d\tLs Me\t/m);
  const g = await run("get", "ls-me");
  assert.equal(JSON.parse(g.out).id, "ls-me");
  const s = await run("stats", `${fake.url}/ls-me`);
  assert.equal(JSON.parse(s.out).downloads, 2);
  const rm = await run("rm", "ls-me");
  assert.match(rm.out, /^deleted ls-me \(restorable until \d{4}-/);
  const del = await run("ls", "--deleted", "--json");
  assert.ok(JSON.parse(del.out).items.some((i: any) => i.id === "ls-me"));
  assert.deepEqual(fake.requests.at(-1)!.query, { deleted: "1", limit: "20" });
  const re = await run("restore", "ls-me");
  assert.equal(re.out, `${fake.url}/ls-me\n`);
});

test("comments list and moderation", async () => {
  await run("put", await write(dir, "cm.md", "# c"), "--title", "Cm");
  const c = fake.addComment("cm", "Eve", "hello\nthere");
  const l = await run("comments", "cm");
  assert.match(l.out, new RegExp(`^#${c.id} \\[cm\\] visible .* Eve: hello there$`, "m"));
  assert.equal(JSON.parse((await run("comments", "--hide", String(c.id))).out).status, "hidden");
  assert.equal(JSON.parse((await run("comments", "--unhide", String(c.id))).out).status, "visible");
  assert.equal(JSON.parse((await run("comments", "--delete", String(c.id))).out).status, "deleted");
  const rep = await run("comments", "cm", "--reply", "Thanks");
  assert.equal(JSON.parse(rep.out).comment.owner, true);
  assert.equal((await run("comments", "--hide", "1", "--delete", "2")).code, 2);
});

test("alias add / ls / rm", async () => {
  const a = await run("alias", "add", "conquest/old.zip", "pack-x", "x.mrpack", "--redirect", "--until", "2027-01-01T00:00:00Z");
  assert.equal(a.code, 0, a.err);
  const created = JSON.parse(a.out);
  assert.deepEqual(fake.reqs("POST", "/api/v1/aliases")[0].json, { path: "/conquest/old.zip", item: "pack-x", file: "x.mrpack", mode: "redirect", prefix: false, until: "2027-01-01T00:00:00Z" });
  const ls = await run("alias", "ls");
  assert.match(ls.out, /\/conquest\/old\.zip\t-> pack-x\/x\.mrpack\tredirect until 2027/);
  const rm = await run("alias", "rm", String(created.id));
  assert.equal(rm.code, 0);
  assert.equal(fake.requests.at(-1)!.method, "DELETE");
});

test("token check", async () => {
  const r = await run("token", "check");
  assert.equal(r.code, 0);
  assert.match(r.out, /^ok: token accepted by http:\/\/127\.0\.0\.1:\d+; storage 1\.0 KB of 60 GB/);
  let err = "";
  const bad = await main(["token", "check"], { out: () => {}, err: (s) => (err += s), env: { SHARE_URL: fake.url, SHARE_TOKEN: "bad" } });
  assert.equal(bad, 1);
  assert.match(err, /HTTP 401 token/);
});

test("usage errors exit 2; missing token is explained", async () => {
  assert.equal((await run("bogus")).code, 2);
  assert.equal((await run("put")).code, 2);
  assert.equal((await run("put", "x", "--visibility", "secret")).code, 2);
  assert.equal((await run("put", "x", "--frobnicate")).code, 2);
  let err = "";
  const code = await main(["ls"], { out: () => {}, err: (s) => (err += s), env: {} });
  assert.equal(code, 2);
  assert.match(err, /SHARE_TOKEN is not set/);
});
