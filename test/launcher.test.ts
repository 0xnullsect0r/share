// SPDX-License-Identifier: AGPL-3.0-or-later
// bin/share-launch: token from env, from a stub pass-cli, and the failure messages.

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { after, before, test } from "node:test";
import { FakeShare, TOKEN } from "./fake-share.ts";
import { tmpdir } from "./helpers.ts";

const exec = promisify(execFile);
const LAUNCH = path.resolve(import.meta.dirname, "../bin/share-launch");
let fake: FakeShare;
let dir: string;
let nodeDir: string;

before(async () => {
  fake = new FakeShare();
  await fake.start();
  dir = await tmpdir();
  nodeDir = path.dirname(process.execPath);
  // A stub pass-cli that checks its arguments and prints the token (plus a trailing newline).
  await fs.mkdir(path.join(dir, "stub"));
  await fs.writeFile(
    path.join(dir, "stub", "pass-cli"),
    `#!/bin/sh
[ "$1 $2" = "item view" ] || exit 9
[ "$3" = "--vault-name" ] && [ "$4" = "Aetheris" ] || exit 9
[ "$5" = "--item-title" ] && [ "$6" = "Share API token (Aetheris)" ] || exit 9
[ "$7" = "--field" ] && [ "$8" = "password" ] || exit 9
[ -n "$PROTON_PASS_AGENT_REASON" ] || exit 9
printf '%s\\n' "${TOKEN}"
`,
    { mode: 0o755 },
  );
  await fs.mkdir(path.join(dir, "failstub"));
  await fs.writeFile(path.join(dir, "failstub", "pass-cli"), "#!/bin/sh\necho 'not logged in' >&2\nexit 1\n", { mode: 0o755 });
});
after(() => fake.stop());

// Run with bash in POSIX mode (no dash on the build machine) and a minimal PATH.
function run(pathDirs: string[], env: Record<string, string>, ...args: string[]) {
  return exec("bash", ["--posix", LAUNCH, ...args], { env: { PATH: [...pathDirs, "/usr/bin", "/bin"].join(":"), SHARE_URL: fake.url, ...env } }).then(
    (r) => ({ code: 0, ...r }),
    (e) => ({ code: e.code as number, stdout: e.stdout as string, stderr: e.stderr as string }),
  );
}

test("uses SHARE_TOKEN from the environment", async () => {
  const r = await run([nodeDir], { SHARE_TOKEN: TOKEN }, "token", "check");
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /^ok: token accepted/);
});

test("reads the token with pass-cli when SHARE_TOKEN is unset, without printing it", async () => {
  const r = await run([path.join(dir, "stub"), nodeDir], {}, "token", "check");
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /^ok: token accepted/);
  assert.ok(!r.stdout.includes(TOKEN) && !r.stderr.includes(TOKEN));
});

test("clear failure when pass-cli is missing or fails", async () => {
  // Hide any real pass-cli: PATH is a dir with only the tools the launcher needs.
  const tools = path.join(dir, "tools");
  await fs.mkdir(tools, { recursive: true });
  const which = async (t: string) => (await exec("bash", ["-c", `command -v ${t}`])).stdout.trim();
  for (const t of ["dirname", "readlink", "tr", "sed", "bash"]) await fs.symlink(await which(t), path.join(tools, t)).catch(() => {});
  await fs.symlink(process.execPath, path.join(tools, "node")).catch(() => {});
  const missing = await exec(path.join(tools, "bash"), ["--posix", LAUNCH, "token", "check"], { env: { PATH: tools } }).catch((e) => e);
  assert.equal(missing.code, 1);
  assert.match(missing.stderr, /SHARE_TOKEN is not set and pass-cli is not installed/);
  const failed = await run([path.join(dir, "failstub"), nodeDir], {}, "token", "check");
  assert.equal(failed.code, 1);
  assert.match(failed.stderr, /could not read "Share API token \(Aetheris\)" \(password\) from vault "Aetheris"/);
  assert.ok(!failed.stderr.includes("not logged in"));
});

test("works through a symlink (installed as /usr/local/bin/share-launch)", async () => {
  const link = path.join(dir, "share-launch-link");
  await fs.symlink(LAUNCH, link);
  const r = await exec("bash", ["--posix", link, "--version"], { env: { PATH: `${nodeDir}:/usr/bin:/bin`, SHARE_TOKEN: "x" } });
  assert.match(r.stdout, /^\d+\.\d+\.\d+/);
});

test("--version, help and no-arg usage work without a token (no pass-cli lookup)", async () => {
  // PATH has node but no pass-cli, and SHARE_TOKEN is unset: a token fetch would fail.
  const tools = path.join(dir, "notoken");
  await fs.mkdir(tools, { recursive: true });
  const which = async (t: string) => (await exec("bash", ["-c", `command -v ${t}`])).stdout.trim();
  for (const t of ["dirname", "readlink", "tr", "sed", "bash"]) await fs.symlink(await which(t), path.join(tools, t)).catch(() => {});
  await fs.symlink(process.execPath, path.join(tools, "node")).catch(() => {});
  const launch = (...args: string[]) =>
    exec(path.join(tools, "bash"), ["--posix", LAUNCH, ...args], { env: { PATH: tools } }).then(
      (r) => ({ code: 0, ...r }),
      (e) => ({ code: e.code as number, stdout: e.stdout as string, stderr: e.stderr as string }),
    );
  const v = await launch("--version");
  assert.equal(v.code, 0, v.stderr);
  assert.match(v.stdout, /^\d+\.\d+\.\d+/);
  for (const h of ["help", "--help", "-h"]) {
    const r = await launch(h);
    assert.equal(r.code, 0, `${h}: ${r.stderr}`);
    assert.match(r.stdout, /^share .*Usage:/s, h);
  }
  const none = await launch();
  assert.equal(none.code, 2, none.stderr);
  assert.match(none.stdout, /Usage:/);
  assert.doesNotMatch(none.stderr, /SHARE_TOKEN/);
});
