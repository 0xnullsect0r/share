// SPDX-License-Identifier: AGPL-3.0-or-later
// Runs the built bundle (dist/share.mjs) copied into an empty directory, so it cannot resolve
// anything from node_modules: proves it is self-contained, then drives the CLI and the stdio MCP
// server against the fake API.

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { after, before, test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { FakeShare, TOKEN } from "./fake-share.ts";
import { FAKE, tmpdir, write } from "./helpers.ts";

const exec = promisify(execFile);
const DIST = path.resolve(import.meta.dirname, "../dist/share.mjs");
let fake: FakeShare;
let bin: string;
let dir: string;

before(async () => {
  await fs.access(DIST).catch(() => {
    throw new Error("dist/share.mjs missing: run npm run build first");
  });
  fake = new FakeShare();
  await fake.start();
  dir = await tmpdir();
  bin = path.join(dir, "isolated", "share.mjs");
  await fs.mkdir(path.dirname(bin));
  await fs.copyFile(DIST, bin);
});
after(() => fake.stop());

const env = () => ({ PATH: process.env.PATH ?? "", HOME: dir, SHARE_URL: fake.url, SHARE_TOKEN: TOKEN });

test("bundle has no runtime imports outside node built-ins", async () => {
  const src = await fs.readFile(DIST, "utf8");
  // Ignore comment lines and code-generation strings (ajv emits `require("...")` text it never runs).
  const code = src.split("\n").filter((l) => !/^\s*(\*|\/\/)/.test(l)).join("\n");
  const bare = [...code.matchAll(/(?:^|[^.\w'"`])(?:import\s[^"'`]*?from\s*|import\(|require\()\s*["']([^"']+)["']/gm)].map((m) => m[1]);
  const external = bare.filter((s) => !s.startsWith("node:"));
  assert.deepEqual(external, []);
  assert.ok(src.startsWith("#!/usr/bin/env node\n// SPDX-License-Identifier: AGPL-3.0-or-later"));
});

test("dist CLI: --version, put --json, token check, guard exit code", async () => {
  const v = await exec(process.execPath, [bin, "--version"], { env: env(), cwd: dir });
  assert.match(v.stdout, /^\d+\.\d+\.\d+\n$/);
  const p = await write(dir, "dist-paper.md", "# Dist");
  const r = await exec(process.execPath, [bin, "put", p, "--title", "Dist Paper", "--json"], { env: env(), cwd: dir });
  const j = JSON.parse(r.stdout);
  assert.equal(j.url, `${fake.url}/dist-paper`);
  const t = await exec(process.execPath, [bin, "token", "check"], { env: env(), cwd: dir });
  assert.match(t.stdout, /^ok: token accepted/);
  const leak = await write(dir, "leak.md", `ANTHROPIC_API_KEY=${FAKE.anthropic}`);
  const e = await exec(process.execPath, [bin, "put", leak], { env: env(), cwd: dir }).then(() => null, (err) => err);
  assert.equal(e.code, 3);
  assert.match(e.stderr, /Secret guard blocked/);
});

test("dist MCP over stdio: list tools and publish", async () => {
  const transport = new StdioClientTransport({ command: process.execPath, args: [bin, "mcp"], env: env(), cwd: dir, stderr: "pipe" });
  const client = new Client({ name: "dist-test", version: "0" });
  await client.connect(transport);
  try {
    const { tools } = await client.listTools();
    assert.equal(tools.length, 7);
    const r = (await client.callTool({ name: "share_publish", arguments: { content: "# hi from stdio", filename: "stdio.md", title: "Stdio" } })) as any;
    assert.ok(!r.isError, r.content[0].text);
    assert.equal(JSON.parse(r.content[0].text).url, `${fake.url}/stdio`);
  } finally {
    await client.close();
  }
});

test("dist MCP without SHARE_TOKEN starts and reports the problem per call", async () => {
  const transport = new StdioClientTransport({ command: process.execPath, args: [bin, "mcp"], env: { PATH: process.env.PATH ?? "" }, cwd: dir, stderr: "pipe" });
  const client = new Client({ name: "dist-test2", version: "0" });
  await client.connect(transport);
  try {
    const r = (await client.callTool({ name: "share_list", arguments: {} })) as any;
    assert.equal(r.isError, true);
    assert.match(r.content[0].text, /SHARE_TOKEN is not set/);
  } finally {
    await client.close();
  }
});

test("dist CLI streams a 300 MB file through tus without loading it into memory", async () => {
  const p = path.join(dir, "huge.bin");
  const fh = await fs.open(p, "w");
  await fh.truncate(300 * 1024 * 1024);
  await fh.close();
  const report = "data:text/javascript,process.on('exit',()=>process.stderr.write('MAXRSS_KB='+process.resourceUsage().maxRSS+'\\n'))";
  const r = await exec(process.execPath, ["--import", report, bin, "put", p, "--visibility", "unlisted", "--json"], { env: env(), cwd: dir, maxBuffer: 1 << 20 });
  const j = JSON.parse(r.stdout);
  assert.match(j.id, /^[a-z2-9]{12}$/);
  const lens = fake.reqs("PATCH", "/api/v1/uploads/").slice(-6).map((x) => Number(x.headers["content-length"]));
  assert.deepEqual(lens, Array(6).fill(50 * 1024 * 1024));
  const kb = Number(/MAXRSS_KB=(\d+)/.exec(r.stderr)![1]);
  assert.ok(kb < 200 * 1024, `peak RSS ${Math.round(kb / 1024)} MB should stay well under the 300 MB file size`);
});
