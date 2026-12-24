// SPDX-License-Identifier: AGPL-3.0-or-later
// Entry point for dist/share.mjs.

import { main } from "./cli.ts";

const code = await main(process.argv.slice(2), {
  out: (s) => process.stdout.write(s),
  err: (s) => process.stderr.write(s),
  env: process.env,
});
if (code >= 0) process.exitCode = code;
