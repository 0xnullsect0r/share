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
    ["OPENAI_API_KEY=abcdefgh12345abcdefgh12345", /assignment/], ['ANTHROPIC_API_KEY: "zzzzzzzzzzzzzzzzzzzzzzzz"', /assignment/],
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

test("new blocked file names, by relative or absolute path", () => {
  for (const n of ["cert.p12", "Store.PFX", "home/u/.aws/credentials", "kubeconfig", "kubeconfig.yaml", "home/u/.kube/config",
    ".pypirc", ".git-credentials"]) {
    assert.ok(nameRule(n), `${n} should be blocked`);
  }
  for (const n of ["credentials", "docs/credentials", "config", "app/config", "kubeconfig-guide.md", "p12.md", "git-credentials.md"]) {
    assert.equal(nameRule(n), null, `${n} should pass`);
  }
});

test("a secret file named directly is caught by its absolute path", async () => {
  const d = await tmpdir();
  const p = await write(d, ".aws/credentials", "[default]\nregion = x\n");
  const f = await guardFiles([{ absPath: p, relPath: "credentials" }]);
  assert.ok(f.some((x) => /AWS credentials/.test(x.rule) && x.level !== "warn"));
  const ok = await write(d, "notes/credentials", "nothing here\n");
  assert.deepEqual(await guardFiles([{ absPath: ok, relPath: "credentials" }]), []);
});

test("new content rules hit, and JWTs only warn", () => {
  const google = "AIza" + "SyD-" + "a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P";
  const pst = "pst_" + "abcdEFGH1234" + "::" + "QUJDREVGR0hJSktM";
  const xapp = "xapp-" + "1-" + "A01234567-abcdef";
  const xoxe = "xox" + "e-" + "1-abcdefghijkl";
  const putty = "PuTTY-User-Key-File-3: ssh-ed25519";
  const legacy = "sk-" + "Ab12Cd34Ef56Gh78Ij90Kl12";
  const jwt = "eyJ" + "hbGciOiJIUzI1NiJ9" + ".eyJ" + "zdWIiOiIxMjM0NTY3ODkwIn0" + ".dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U";
  const cases: [string, RegExp][] = [[google, /Google/], [pst, /Proton Pass/], [xapp, /Slack/], [xoxe, /Slack/], [putty, /PuTTY/], [legacy, /OpenAI/]];
  for (const [secret, rule] of cases) {
    const f = scanText(`a\n${secret}\n`, "x.txt");
    assert.ok(f.some((x) => rule.test(x.rule) && x.level === undefined), `${rule} should block; got ${JSON.stringify(f)}`);
    assert.ok(!JSON.stringify(f).includes(secret.slice(5, 16)));
  }
  const j = scanText(jwt, "x.txt");
  assert.deepEqual(j.map((x) => [x.rule.startsWith("JSON Web Token"), x.level]), [[true, "warn"]]);
});

test("hyphenated sk- words are not OpenAI keys", () => {
  for (const t of ["sk-learn-preprocessing-pipeline-v2", "risk-assessment-framework-document", "task-sk-learn-pipeline-steps-overview"]) {
    assert.deepEqual(scanText(t, "p.md"), [], t);
  }
});

function storedZip(names: string[]): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let off = 0;
  for (const n of names) {
    const nb = Buffer.from(n);
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(nb.length, 26);
    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0);
    ch.writeUInt16LE(nb.length, 28);
    ch.writeUInt32LE(off, 42);
    locals.push(lh, nb);
    centrals.push(ch, nb);
    off += 30 + nb.length;
  }
  const dir = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(names.length, 8);
  eocd.writeUInt16LE(names.length, 10);
  eocd.writeUInt32LE(dir.length, 12);
  eocd.writeUInt32LE(off, 16);
  return Buffer.concat([...locals, dir, eocd]);
}

test("zip entry names are checked (warn only); bad zips don't crash", async () => {
  const d = await tmpdir();
  const z = await write(d, "b.zip", storedZip(["site/index.html", "site/.env", "site/.env.local", "keys/id_rsa"]));
  const f = await scanFile(z, "b.zip");
  assert.equal(f.length, 2, JSON.stringify(f));
  assert.ok(f.every((x) => x.level === "warn" && x.file === "b.zip"));
  assert.ok(f.some((x) => x.rule.includes("site/.env") && x.rule.includes("dotenv")));
  assert.ok(f.some((x) => x.rule.includes("keys/id_rsa")));
  const clean = await write(d, "c.zip", storedZip(["a.txt", "b/c.md"]));
  assert.deepEqual(await scanFile(clean, "c.zip"), []);
  const empty = await write(d, "e.zip", storedZip([]));
  assert.deepEqual(await scanFile(empty, "e.zip"), []);
  // Starts like a zip but has no directory: scanned as text instead (no NUL here, so the key is found).
  const fake = await write(d, "f.txt", Buffer.concat([Buffer.from("PK\x03\x04"), Buffer.from(" " + FAKE.github)]));
  assert.ok((await scanFile(fake, "f.txt")).some((x) => /GitHub/.test(x.rule)));
  // A truncated / lying directory must not throw.
  const bad = storedZip(["x/.env"]);
  bad.writeUInt32LE(0x7fffffff, bad.length - 22 + 12);
  const b = await write(d, "bad.zip", bad);
  assert.ok(Array.isArray(await scanFile(b, "bad.zip")));
});

test("review cases: kubeconfig sources pass, xoxo- passes, sk-None- hits, fake empty zip dir still scanned", async () => {
  for (const n of ["kubeconfig.go", "src/kubeconfig.ts", "kubeconfig.md"]) assert.equal(nameRule(n), null, n);
  assert.ok(nameRule("kubeconfig.yml"));
  assert.deepEqual(scanText("xoxo-hugs-and-kisses-to-all", "a.md"), []);
  assert.ok(scanText("xox" + "s-1234-5678-9012-abcdef0123", "a").some((x) => /Slack/.test(x.rule)));
  assert.ok(scanText("sk-" + "None-" + "a1".repeat(20), "a").some((x) => /OpenAI/.test(x.rule)));
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  const d = await tmpdir();
  const p = await write(d, "dodge.txt", Buffer.concat([Buffer.from("PK\x03\x04 " + FAKE.anthropic + "\n"), eocd]));
  // The fake directory holds NUL bytes, so this file reads as binary; but it must not be reported clean as an empty zip
  // when it has text before that: with no NUL in the first 8 KB it is scanned.
  const p2 = await write(d, "dodge2.txt", Buffer.concat([Buffer.from("PK\x03\x04 " + FAKE.anthropic + "\n"), Buffer.alloc(9000, 0x61), eocd]));
  assert.ok((await scanFile(p2, "dodge2.txt")).some((x) => /Anthropic/.test(x.rule)));
  assert.ok(Array.isArray(await scanFile(p, "dodge.txt")));
});

test("false-positive sweep: env templates, .git pointer files, key-header code and env references pass", () => {
  for (const n of [".env.example", ".env.sample", ".env.template", ".env.dist", ".env.defaults", "app/.env.EXAMPLE", ".git", "wt/.git", ".ssh"]) {
    assert.equal(nameRule(n), null, n);
  }
  for (const n of [".env.local", ".env.production", ".env", "x/.git/HEAD", "u/.ssh/config"]) assert.ok(nameRule(n), n);
  const benign = [
    'if (pkcs8.indexOf("-----BEGIN PRIVATE KEY-----") !== 0) throw new Error("bad");',
    'PRIVATE_KEY="-----BEGIN RSA PRIVATE KEY-----\\n...\\n-----END RSA PRIVATE KEY-----"',
    "ANTHROPIC_API_KEY = os.environ.get('ANTHROPIC_API_KEY')",
    '"ANTHROPIC_API_KEY": config.ANTHROPIC_API_KEY,',
    "ANTHROPIC_API_KEY=sk-ant-...",
    "OPENAI_API_KEY=process.env.OPENAI_API_KEY",
  ];
  for (const t of benign) assert.deepEqual(scanText(t, "a.py"), [], t);
  // A key inside a JSON string (escaped newlines) still hits.
  const json = '{"private_key": "-----BEGIN ' + 'PRIVATE KEY-----\\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC7\\n"}';
  assert.ok(scanText(json, "sa.json").some((x) => x.rule === "private key block"));
});
