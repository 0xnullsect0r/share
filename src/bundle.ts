// SPDX-License-Identifier: AGPL-3.0-or-later
// Turns local paths into the list of files to publish. A single file publishes as itself; a
// directory or several paths publish as a bundle. Walking skips .git/.ssh, secret-named files and
// symlinks (each reported as a warning). Explicitly named files are never skipped: the secret
// guard decides about those.

import fs from "node:fs/promises";
import path from "node:path";
import { usage } from "./errors.ts";
import { isBlockedDirName, nameRule } from "./secret-guard.ts";

export interface LocalFile {
  absPath: string;
  /** Item-relative path with forward slashes. */
  relPath: string;
  size: number;
}

export interface Collected {
  files: LocalFile[];
  bundle: boolean;
  warnings: string[];
}

function expandHome(p: string): string {
  if (p === "~") return process.env.HOME ?? p;
  if (p.startsWith("~/")) return path.join(process.env.HOME ?? "~", p.slice(2));
  return p;
}

async function walk(dirAbs: string, prefix: string, out: LocalFile[], warnings: string[]): Promise<void> {
  const entries = await fs.readdir(dirAbs, { withFileTypes: true });
  entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  for (const e of entries) {
    const abs = path.join(dirAbs, e.name);
    const rel = prefix ? `${prefix}/${e.name}` : e.name;
    if (e.isSymbolicLink()) {
      warnings.push(`skipped ${rel}: symlink`);
      continue;
    }
    if (e.isDirectory()) {
      if (isBlockedDirName(e.name)) {
        warnings.push(`skipped ${rel}/: ${nameRule(rel + "/x")}`);
        continue;
      }
      await walk(abs, rel, out, warnings);
      continue;
    }
    if (!e.isFile()) {
      warnings.push(`skipped ${rel}: not a regular file`);
      continue;
    }
    const nr = nameRule(rel);
    if (nr) {
      warnings.push(`skipped ${rel}: ${nr}`);
      continue;
    }
    const st = await fs.stat(abs);
    out.push({ absPath: abs, relPath: rel, size: st.size });
  }
}

export async function collectFiles(inputs: string[]): Promise<Collected> {
  if (inputs.length === 0) throw usage("no path given");
  const files: LocalFile[] = [];
  const warnings: string[] = [];
  let sawDir = false;
  for (const raw of inputs) {
    const abs = path.resolve(expandHome(raw));
    let st;
    try {
      st = await fs.stat(abs);
    } catch {
      throw usage(`path not found: ${raw}`, "not_found");
    }
    if (st.isDirectory()) {
      sawDir = true;
      const prefix = inputs.length === 1 ? "" : path.basename(abs);
      await walk(abs, prefix, files, warnings);
    } else if (st.isFile()) {
      files.push({ absPath: abs, relPath: path.basename(abs), size: st.size });
    } else {
      throw usage(`not a regular file or directory: ${raw}`);
    }
  }
  if (files.length === 0) throw usage(`nothing to publish in ${inputs.join(", ")}`, "empty");
  const seen = new Set<string>();
  for (const f of files) {
    if (seen.has(f.relPath)) throw usage(`two files would both be published as "${f.relPath}"`, "duplicate_path");
    seen.add(f.relPath);
  }
  return { files, bundle: sawDir || files.length > 1, warnings };
}
