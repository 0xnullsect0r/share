// SPDX-License-Identifier: AGPL-3.0-or-later
// Child process for the resume-after-kill test: uploads one file with small chunks. The test
// SIGKILLs it mid-upload. Usage: node test/tus-child.ts <share url> <file> <chunk bytes>
import { ShareClient } from "../src/api.ts";
import { tusUpload } from "../src/tus.ts";

const [url, file, chunk] = process.argv.slice(2);
const id = await tusUpload(new ShareClient(url, process.env.SHARE_TOKEN ?? ""), file, { chunkSize: Number(chunk), baseDelayMs: 5 });
process.stdout.write(id + "\n");
