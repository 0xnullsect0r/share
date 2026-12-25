// SPDX-License-Identifier: AGPL-3.0-or-later
import assert from "node:assert/strict";
import crypto from "node:crypto";
import path from "node:path";
import { after, before, beforeEach, test } from "node:test";
import { main } from "../src/cli.ts";
import { UploadState } from "../src/upload-state.ts";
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
  const r = await run("put", d, "--visibility", "unlisted", "--alias-prefix", "dad", "--alias-mode", "redirect", "--alias-until", "2027-03-23T00:00:00Z", "--alias-keep-private");
  assert.equal(r.code, 0, r.err);
  assert.match(r.err, /alias: \/dad \(redirect keep-private\)/);
  const a = fake.reqs("POST", "/api/v1/aliases")[0].json;
  assert.deepEqual({ ...a, item: "?" }, { path: "/dad", item: "?", file: "", mode: "redirect", prefix: true, until: "2027-03-23T00:00:00Z", keep_private: true });
  assert.match(a.item, /^[a-z2-9]{12}$/);
  fake.requests = [];
  const bad = await run("put", d, "--alias", "/dad/demo.html");
  assert.equal(bad.code, 2);
  assert.match(bad.err, /--alias needs a single file/);
  assert.equal(fake.requests.length, 0, "checked before anything is uploaded");
});

test("put --alias-keep-private: needs redirect mode and an alias; the server rejects an unlisted redirect without it", async () => {
  const p = await write(dir, "private/notes.txt", "private notes");
  const noMode = await run("put", p, "--visibility", "unlisted", "--alias", "/old/notes.txt", "--alias-keep-private");
  assert.equal(noMode.code, 2);
  assert.match(noMode.err, /--alias-keep-private needs --alias-mode redirect/);
  const noAlias = await run("put", p, "--alias-keep-private", "--alias-mode", "redirect");
  assert.equal(noAlias.code, 2);
  assert.match(noAlias.err, /--alias-keep-private needs --alias or --alias-prefix/);
  assert.equal(fake.requests.length, 0);

  const missing = await run("put", p, "--visibility", "unlisted", "--alias", "/old/notes.txt", "--alias-mode", "redirect");
  assert.equal(missing.code, 2);
  assert.match(missing.err, /a redirect alias to an unlisted item needs --alias-keep-private/);
  assert.equal(fake.requests.length, 0, "checked before anything is uploaded");

  const ok = await run("put", p, "--visibility", "password", "--alias", "/old/notes.txt", "--alias-mode", "redirect", "--alias-keep-private", "--json");
  assert.equal(ok.code, 0, ok.err);
  const j = JSON.parse(ok.out);
  assert.equal(j.aliases[0].keep_private, true);
  assert.equal(fake.reqs("POST", "/api/v1/aliases").at(-1)!.json.keep_private, true);
});

test("put --alias serve for a non-public item is refused before uploading", async () => {
  const p = await write(dir, "private/serve.txt", "nope");
  const r = await run("put", p, "--visibility", "unlisted", "--alias", "/old/serve.txt");
  assert.equal(r.code, 2);
  assert.match(r.err, /serve aliases only work for public items/);
  const pw = await run("put", p, "--password", "hunter2hunter2", "--alias-prefix", "/old", "--alias-mode", "serve");
  assert.equal(pw.code, 2);
  assert.match(pw.err, /serve aliases only work for public items; for a password item use --alias-mode redirect --alias-keep-private/);
  assert.equal(fake.requests.length, 0);
});

test("put: if the alias step fails after publishing, the URL and generated password are still printed", async () => {
  const p = await write(dir, "aliasfail/x.txt", "x");
  fake.aliases.push({ id: 999, path: "/taken/x.txt" }); // the server answers 409 for this path
  const r = await run("put", p, "--visibility", "password", "--alias", "/taken/x.txt", "--alias-mode", "redirect", "--alias-keep-private");
  assert.equal(r.code, 1);
  assert.match(r.out, new RegExp(`^${fake.url}/[a-z2-9]{12}\\n$`));
  assert.match(r.err, /password \(generated; send it to Ari by DM only\): [A-Za-z2-9]{18}/);
  assert.match(r.err, /published, but the alias was not created: .*alias path already exists/);

  const j = await run("put", p, "--visibility", "password", "--alias", "/taken/x.txt", "--alias-mode", "redirect", "--alias-keep-private", "--json");
  assert.notEqual(j.code, 0);
  assert.match(JSON.parse(j.out).password, /^[A-Za-z2-9]{18}$/);
  assert.match(j.err, /published, but the alias was not created/);
});

test("put of a large file uses tus", async () => {
  const p = await write(dir, "big.zip", bytes(50 * KB, 8));
  const r = await run("put", p);
  assert.equal(r.code, 0, r.err);
  assert.ok(fake.reqs("PATCH", "/api/v1/uploads/").length >= 3);
});

/** Make the next tus upload die (fatal 413) after `n` chunks, like a killed run: upload and state entry stay behind. */
function dieAfterChunks(n: number) {
  let seen = 0;
  fake.onPatch = () => {
    if (++seen === n) {
      fake.faults.patchStatuses = [413];
      fake.onPatch = undefined;
    }
  };
}
const patchBytes = () => fake.reqs("PATCH", "/api/v1/uploads/").reduce((a, r) => a + r.bodyBytes, 0);

test("put and update: re-running after an interrupted upload resumes it, then forgets it", async () => {
  const data = bytes(50 * KB, 21);
  const p = await write(dir, "resume-cli/big.zip", data);
  dieAfterChunks(2);
  const first = await run("put", p, "--visibility", "unlisted");
  assert.notEqual(first.code, 0);
  assert.equal(Object.keys(new UploadState().entries()).length, 1);
  fake.requests = [];
  const r = await run("put", p, "--visibility", "unlisted", "--json");
  assert.equal(r.code, 0, r.err);
  assert.match(r.err, new RegExp(`^resuming upload of big\\.zip at ${32 * KB} of ${50 * KB} bytes\n$`));
  assert.equal(fake.reqs("POST", "/api/v1/uploads").length, 0);
  assert.equal(patchBytes(), 18 * KB);
  assert.equal(JSON.parse(r.out).sha256, crypto.createHash("sha256").update(data).digest("hex"));
  assert.deepEqual(new UploadState().entries(), {}, "entry removed once the item exists");

  const v2 = await write(dir, "resume-cli2/big.zip", bytes(50 * KB, 22));
  dieAfterChunks(1);
  assert.notEqual((await run("update", JSON.parse(r.out).id, v2)).code, 0);
  fake.requests = [];
  const u = await run("update", JSON.parse(r.out).id, v2);
  assert.equal(u.code, 0, u.err);
  assert.match(u.err, new RegExp(`resuming upload of big\\.zip at ${16 * KB} of ${50 * KB} bytes`));
  assert.equal(patchBytes(), 34 * KB);
  assert.deepEqual(new UploadState().entries(), {});
});

test("update: flags PATCH the metadata; never/none clear; --locked and --unlisted", async () => {
  await run("put", await write(dir, "upd/cupd.md", "# v1"), "--title", "Cupd", "--expires", "7d", "--max-downloads", "5");
  fake.requests = [];
  const r = await run("update", "cupd", "--title", "Cupd 2", "--description", "D2", "--author", "B", "--expires", "never", "--max-downloads", "none", "--locked", "--unlisted");
  assert.equal(r.code, 0, r.err);
  assert.equal(r.out, `${fake.url}/cupd\n`);
  assert.equal(r.err, "");
  assert.deepEqual(fake.reqs("PATCH", "/api/v1/items/cupd")[0].json, {
    title: "Cupd 2", description: "D2", author: "B", listed: false, comments: "locked", max_downloads: null, expires_at: null,
  });
  assert.equal(fake.reqs("POST", "/api/v1/items/cupd/versions").length, 0);
  const it = fake.items.get("cupd")!;
  assert.equal(it.meta.expires_at, null);
  assert.equal(it.meta.max_downloads, null);

  fake.requests = [];
  const r2 = await run("update", `${fake.url}/cupd`, "--expires", "24h", "--max-downloads", "3", "--no-comments", "--listed", "--slug", "cupd-x", "--json");
  assert.equal(r2.code, 0, r2.err);
  assert.deepEqual(fake.reqs("PATCH", "/api/v1/items/cupd")[0].json, { slug: "cupd-x", listed: true, comments: false, max_downloads: 3, expires_in: "24h" });
  const j = JSON.parse(r2.out);
  assert.equal(j.id, "cupd");
  assert.equal(j.comments, "off");
  assert.equal(j.listed, true);
  assert.equal(j.download_url, `${fake.url}/cupd/dl/cupd.md`);

  const c = await run("update", "cupd", "--comments");
  assert.equal(c.code, 0, c.err);
  assert.deepEqual(fake.requests.at(-1)!.json, { comments: true });
});

test("update with a path uploads a new version; same filename keeps the download link, a new one warns", async () => {
  await run("put", await write(dir, "uv1/report.txt", "v1"), "--title", "Report V");
  fake.requests = [];
  const r = await run("update", "report-v", await write(dir, "uv2/report.txt", "version two"));
  assert.equal(r.code, 0, r.err);
  assert.equal(r.out, `${fake.url}/report-v\n`);
  assert.equal(r.err, "");
  const vp = fake.reqs("POST", "/api/v1/items/report-v/versions")[0];
  assert.deepEqual(vp.multipart!.meta, {});
  assert.deepEqual(vp.multipart!.files.map((f) => f.filename), ["report.txt"]);
  assert.equal(fake.reqs("PATCH", "/api/v1/items/").length, 0);
  assert.equal(fake.items.get("report-v")!.version, 2);

  const r2 = await run("update", "report-v", await write(dir, "uv3/report-final.txt", "v3"), "--title", "Report Final", "--json");
  assert.equal(r2.code, 0, r2.err);
  const j = JSON.parse(r2.out);
  assert.equal(j.version, 3);
  assert.equal(j.title, "Report Final");
  assert.equal(j.download_url, `${fake.url}/report-v/dl/report-final.txt`);
  assert.equal(j.warnings.length, 1);
  assert.match(j.warnings[0], new RegExp(`old download link ${fake.url}/report-v/dl/report\\.txt now returns 404`));

  // several paths make a bundle version
  const r3 = await run("update", "report-v", await write(dir, "uv4/a.md", "a"), await write(dir, "uv4/b.md", "b"));
  assert.equal(r3.code, 0, r3.err);
  const mp = fake.reqs("POST", "/api/v1/items/report-v/versions").at(-1)!.multipart!;
  assert.deepEqual(mp.meta, { bundle: true });
  assert.deepEqual(mp.files.map((f) => f.filename).sort(), ["a.md", "b.md"]);
});

test("update: the secret guard blocks a version (exit 3, nothing sent); big files go through tus", async () => {
  await run("put", await write(dir, "ug1/guarded.txt", "ok"), "--title", "Guarded");
  fake.requests = [];
  const bad = await run("update", "guarded", await write(dir, "ug2/guarded.txt", `OPENAI_API_KEY=${FAKE.openai}\n`));
  assert.equal(bad.code, 3);
  assert.match(bad.err, /Secret guard blocked/);
  assert.equal(fake.requests.length, 0);

  const big = await write(dir, "ug3/guarded.txt", bytes(50 * KB, 9));
  const r = await run("update", "guarded", big);
  assert.equal(r.code, 0, r.err);
  assert.ok(fake.reqs("PATCH", "/api/v1/uploads/").length >= 3);
  assert.equal(fake.reqs("POST", "/api/v1/items/guarded/versions")[0].json.uploads[0].path, "guarded.txt");
});

test("update --visibility password: generated password like put, new id reported", async () => {
  await run("put", await write(dir, "uvis/private.md", "# p"), "--title", "Now Private Doc");
  fake.requests = [];
  const r = await run("update", "now-private-doc", "--visibility", "password");
  assert.equal(r.code, 0, r.err);
  const newId = r.out.trim().slice(fake.url.length + 1);
  assert.match(newId, /^[a-z2-9]{12}$/);
  assert.equal(fake.items.get(newId)!.meta.title, "Now Private Doc");
  assert.equal(fake.items.has("now-private-doc"), false);
  assert.match(r.err, new RegExp(`new id: ${newId} \\(was now-private-doc\\); the old address no longer works`));
  const pw = /password \(generated; send it to Ari by DM only\): ([A-Za-z2-9]{18})/.exec(r.err);
  assert.ok(pw, r.err);
  assert.deepEqual(fake.reqs("PATCH", "/api/v1/items/now-private-doc")[0].json, { visibility: "password", password: pw![1] });

  await run("put", await write(dir, "uvis/unl.md", "# u"), "--title", "Goes Unlisted");
  const u = await run("update", "goes-unlisted", "--visibility", "unlisted", "--json");
  assert.equal(u.code, 0, u.err);
  const j = JSON.parse(u.out);
  assert.equal(j.previous_id, "goes-unlisted");
  assert.equal(j.visibility, "unlisted");
  assert.equal(j.password, undefined);

  const given = await run("update", j.id, "--password", "hunter22hunter22");
  assert.equal(given.code, 0, given.err);
  assert.doesNotMatch(given.err, /generated/);
  assert.deepEqual(fake.requests.at(-1)!.json, { visibility: "password", password: "hunter22hunter22" });
});

test("update usage errors exit 2", async () => {
  assert.equal((await run("update")).code, 2);
  assert.equal((await run("update", "x", "--visibility", "secret")).code, 2);
  assert.equal((await run("update", "x", "--comments", "--locked")).code, 2);
  assert.equal((await run("update", "x", "--listed", "--unlisted")).code, 2);
  assert.equal((await run("update", "x", "--max-downloads", "lots")).code, 2);
  assert.equal((await run("update", "x", "--visibility", "public", "--password", "p")).code, 2);
  const none = await run("update", "x");
  assert.equal(none.code, 2);
  assert.match(none.err, /nothing to update/);
  const missing = await run("update", "no-such-item", "--title", "T");
  assert.equal(missing.code, 1);
  assert.match(missing.err, /404/);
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
  assert.match(rm.out, /^deleted ls-me \(soft delete; restore with `restore ls-me` until \d{4}-[^)]*\)\n$/);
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

test("alias add --keep-private for an unlisted item; ls shows it; serve or missing flag is refused", async () => {
  const p = await write(dir, "kp/private.txt", "unlisted body");
  const put = await run("put", p, "--visibility", "unlisted", "--json");
  assert.equal(put.code, 0, put.err);
  const id = JSON.parse(put.out).id;

  const serve = await run("alias", "add", "/kp/a.txt", id, "private.txt");
  assert.equal(serve.code, 1);
  assert.match(serve.err, /only allowed for public items/);
  const plain = await run("alias", "add", "/kp/a.txt", id, "private.txt", "--redirect");
  assert.equal(plain.code, 1);
  assert.match(plain.err, /keep_private/);
  const noRedirect = await run("alias", "add", "/kp/a.txt", id, "private.txt", "--keep-private");
  assert.equal(noRedirect.code, 2);
  assert.match(noRedirect.err, /--keep-private needs --redirect/);

  const ok = await run("alias", "add", "/kp/a.txt", id, "private.txt", "--redirect", "--keep-private", "--until", "2027-02-01T00:00:00Z");
  assert.equal(ok.code, 0, ok.err);
  assert.equal(JSON.parse(ok.out).keep_private, true);
  assert.deepEqual(fake.reqs("POST", "/api/v1/aliases").at(-1)!.json, { path: "/kp/a.txt", item: id, file: "private.txt", mode: "redirect", prefix: false, until: "2027-02-01T00:00:00Z", keep_private: true });
  const ls = await run("alias", "ls");
  assert.match(ls.out, /\/kp\/a\.txt\t-> [a-z2-9]{12}\/private\.txt\tredirect keep-private until 2027-02-01/);
  assert.match(ls.out, /\/conquest\/x\.mrpack\t-> pack-x\/x\.mrpack\tserve\n/);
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
