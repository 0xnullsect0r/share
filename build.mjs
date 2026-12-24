// SPDX-License-Identifier: AGPL-3.0-or-later
// Bundles src/main.ts and every dependency into one self-contained file: dist/share.mjs.
import { build } from "esbuild";
import { chmodSync } from "node:fs";

await build({
  entryPoints: ["src/main.ts"],
  outfile: "dist/share.mjs",
  bundle: true,
  platform: "node",
  target: "node22",
  format: "esm",
  minify: false,
  legalComments: "eof",
  banner: {
    js: [
      "#!/usr/bin/env node",
      "// SPDX-License-Identifier: AGPL-3.0-or-later",
      "// share: MCP server and CLI for Share (https://share.aricummings.com). Built bundle; source in src/.",
      'import { createRequire as __shareCreateRequire } from "node:module";',
      "const require = __shareCreateRequire(import.meta.url);",
    ].join("\n"),
  },
  logLevel: "info",
});
chmodSync("dist/share.mjs", 0o755);
