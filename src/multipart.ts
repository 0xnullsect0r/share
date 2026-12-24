// SPDX-License-Identifier: AGPL-3.0-or-later
// Streaming multipart/form-data body: a `meta` JSON part plus `file` parts whose filename is the
// item-relative path. The exact length is computed up front so the request carries a
// Content-Length, and file bytes are streamed from disk.

import crypto from "node:crypto";
import fs from "node:fs";
import { Readable } from "node:stream";
import type { LocalFile } from "./bundle.ts";

export interface Multipart {
  contentType: string;
  boundary: string;
  length: number;
  stream: () => Readable;
}

function quote(s: string): string {
  // RFC 7578: escape quotes, backslashes and line breaks in the filename parameter.
  return s.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\r/g, "%0D").replace(/\n/g, "%0A");
}

export function mimeFor(p: string): string {
  const ext = p.toLowerCase().split(".").pop() ?? "";
  const map: Record<string, string> = {
    md: "text/markdown", markdown: "text/markdown", txt: "text/plain", html: "text/html", htm: "text/html",
    css: "text/css", js: "text/javascript", json: "application/json", csv: "text/csv", svg: "image/svg+xml",
    png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp",
    pdf: "application/pdf", zip: "application/zip", mp4: "video/mp4", webm: "video/webm", mp3: "audio/mpeg",
  };
  return map[ext] ?? "application/octet-stream";
}

export function buildMultipart(meta: unknown, files: LocalFile[], boundary?: string): Multipart {
  const b = boundary ?? `----share${crypto.randomBytes(12).toString("hex")}`;
  const metaPart = Buffer.from(
    `--${b}\r\nContent-Disposition: form-data; name="meta"\r\nContent-Type: application/json\r\n\r\n${JSON.stringify(meta)}\r\n`,
  );
  const fileHeads = files.map((f) =>
    Buffer.from(
      `--${b}\r\nContent-Disposition: form-data; name="file"; filename="${quote(f.relPath)}"\r\nContent-Type: ${mimeFor(f.relPath)}\r\n\r\n`,
    ),
  );
  const tail = Buffer.from(`--${b}--\r\n`);
  const crlf = Buffer.from("\r\n");
  let length = metaPart.length + tail.length;
  files.forEach((f, i) => (length += fileHeads[i].length + f.size + crlf.length));

  const stream = () =>
    Readable.from(
      (async function* () {
        yield metaPart;
        for (let i = 0; i < files.length; i++) {
          yield fileHeads[i];
          let n = 0;
          for await (const chunk of fs.createReadStream(files[i].absPath)) {
            n += (chunk as Buffer).length;
            yield chunk as Buffer;
          }
          if (n !== files[i].size) throw new Error(`${files[i].relPath} changed size while uploading`);
          yield crlf;
        }
        yield tail;
      })(),
      { objectMode: false },
    );
  return { contentType: `multipart/form-data; boundary=${b}`, boundary: b, length, stream };
}
