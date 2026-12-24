// SPDX-License-Identifier: AGPL-3.0-or-later
import assert from "node:assert/strict";
import { test } from "node:test";
import { expirySeconds, parseExpires } from "../src/expires.ts";

test("durations map to the API's forms", () => {
  assert.deepEqual(parseExpires("30m"), { expires_in: "30m" });
  assert.deepEqual(parseExpires("24h"), { expires_in: "24h" });
  assert.deepEqual(parseExpires("7d"), { expires_in: "7d" });
  assert.deepEqual(parseExpires(" 7D "), { expires_in: "7d" });
  assert.deepEqual(parseExpires("2w"), { expires_in: "14d" });
  assert.deepEqual(parseExpires("90s"), { expires_in: 90 });
  assert.deepEqual(parseExpires("3600"), { expires_in: 3600 });
  assert.deepEqual(parseExpires(600), { expires_in: 600 });
  assert.equal(expirySeconds("2h"), 7200);
});

test("ISO dates become expires_at", () => {
  const now = Date.parse("2026-12-23T00:00:00Z");
  assert.deepEqual(parseExpires("2027-01-01", now), { expires_at: "2027-01-01T00:00:00.000Z" });
  assert.deepEqual(parseExpires("2027-01-01T12:30:00Z", now), { expires_at: "2027-01-01T12:30:00.000Z" });
  assert.throws(() => parseExpires("2026-01-01", now), /past/);
});

test("bad values are rejected", () => {
  for (const v of ["", "0", "0d", "-1d", "7 days", "soon", "1y", "1.5h"]) assert.throws(() => parseExpires(v), /expires/, v);
  assert.throws(() => parseExpires(-5));
  assert.throws(() => parseExpires(1.5));
});
