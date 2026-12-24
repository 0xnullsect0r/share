// SPDX-License-Identifier: AGPL-3.0-or-later
import assert from "node:assert/strict";
import { test } from "node:test";
import { guardFiles, nameRule, scanFile, scanText } from "../src/secret-guard.ts";
import { FAKE, tmpdir, write } from "./helpers.ts";

test("blocked file names", () => {
  for (const n of [".env", ".env.local", ".env.production", "id_rsa", "id_ed25519", "id_ecdsa", "id_work",
    "server.pem", "tls.key", "Vault.kdbx", "credentials.json", ".npmrc", ".netrc", "repo/.git/config", "home/.ssh/known_hosts"]) {
    assert.ok(nameRule(n), `${n} should be blocked`);
  }
  for (const n of ["paper.md", "id_rsa.pub", "id_card.png", "environment.md", "keys.md", "monkey.txt", "credentials.md", "a/b/c.txt", "git/x"]) {
    assert.equal(nameRule(n), null, `${n} should pass`);
  }
});

test("content rules catch every token family and never echo the secret", () => {
  const cases: [string, RegExp][] = [
    [FAKE.anthropic, /Anthropic/], [FAKE.openai, /OpenAI/], [FAKE.github, /GitHub token/], [FAKE.githubPat, /fine-grained/],
    [FAKE.awsId, /AWS access key/], [FAKE.awsSecret, /AWS secret/], [FAKE.discord, /Discord/], [FAKE.stripe, /Stripe/],
    [FAKE.stripeR, /Stripe/], [FAKE.slack, /Slack/], [FAKE.pem, /private key/], [FAKE.rsa, /private key/],
    ["OPENAI_API_KEY=abcdefgh12345", /assignment/], ['ANTHROPIC_API_KEY: "zzzzzzzzzz"', /assignment/],
  ];
  for (const [secret, rule] of cases) {
    const f = scanText(`line one\nsome text ${secret} more\n`, "x.txt");
    assert.ok(f.some((x) => rule.test(x.rule)), `${rule} should hit; got ${JSON.stringify(f)}`);
    assert.ok(f.every((x) => x.line === 2));
    assert.ok(!JSON.stringify(f).includes(secret.slice(4, 20)), "finding must not contain the secret");
  }
});

test("sk-ant is reported as Anthropic, not OpenAI", () => {
  const f = scanText(FAKE.anthropic, "a");
  assert.deepEqual(f.map((x) => x.rule), ["Anthropic API key (sk-ant-)"]);
});

test("benign text passes", () => {
  const text = [
    "# My paper", "We discuss the task-sk-learn pipeline and risk-assessment.", "Set ANTHROPIC_API_KEY=$ANTHROPIC_API_KEY in your shell.",
    "OPENAI_API_KEY=<your key>", "AKIA is a prefix.", "xoxb- tokens look like this", "BEGIN PUBLIC KEY", "sk-short",
  ].join("\n");
  assert.deepEqual(scanText(text, "p.md"), []);
});

test("a file with a fake ANTHROPIC_API_KEY=sk-ant-api03-... is blocked", async () => {
  const d = await tmpdir();
  const p = await write(d, "notes.md", `# notes\n\nexport ANTHROPIC_API_KEY=${FAKE.anthropic}\n`);
  const f = await guardFiles([{ absPath: p, relPath: "notes.md" }]);
  assert.ok(f.length >= 1);
  assert.ok(f.some((x) => x.rule.startsWith("Anthropic")));
  assert.ok(f.some((x) => x.rule.startsWith("API key assignment")));
  assert.equal(f[0].file, "notes.md");
  assert.equal(f[0].line, 3);
});

test("binary files are skipped; only the first 2 MB is scanned", async () => {
  const d = await tmpdir();
  const bin = await write(d, "a.bin", Buffer.concat([Buffer.from([0, 1, 2]), Buffer.from(FAKE.anthropic)]));
  assert.deepEqual(await scanFile(bin, "a.bin"), []);
  const late = await write(d, "late.txt", Buffer.concat([Buffer.alloc(2 * 1024 * 1024 + 10, 0x61), Buffer.from(" " + FAKE.anthropic)]));
  assert.deepEqual(await scanFile(late, "late.txt"), []);
  const early = await write(d, "early.txt", "x " + FAKE.github);
  assert.equal((await scanFile(early, "early.txt")).length, 1);
});
