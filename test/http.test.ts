// SPDX-License-Identifier: AGPL-3.0-or-later
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { Readable } from "node:stream";
import { test } from "node:test";
import { NetworkError, request } from "../src/http.ts";

function body(n: number) {
  return { length: n, stream: () => Readable.from((function* () { for (let i = 0; i < n; i += 65536) yield Buffer.alloc(Math.min(65536, n - i)); })()) };
}

test("an early error response (server rejects before reading the body) is returned, not a network error", async () => {
  const server = http.createServer((req, res) => {
    res.writeHead(413, { "Content-Type": "application/json", Connection: "close" });
    res.end(JSON.stringify({ error: "too large", code: "too_large" }));
    req.socket.destroySoon?.();
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/x`;
  try {
    const r = await request({ method: "POST", url, body: body(64 * 1024 * 1024) });
    assert.equal(r.status, 413);
    assert.equal(JSON.parse(r.body.toString()).code, "too_large");
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

test("connection refused is a NetworkError", async () => {
  await assert.rejects(request({ method: "GET", url: "http://127.0.0.1:1/" }), NetworkError);
});
