// SPDX-License-Identifier: AGPL-3.0-or-later

import { usage } from "./errors.ts";

export const DEFAULT_URL = "https://share.aricummings.com";

export interface Config {
  url: string;
  token: string;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const url = (env.SHARE_URL || DEFAULT_URL).replace(/\/+$/, "");
  try {
    const u = new URL(url);
    if (u.protocol !== "https:" && u.protocol !== "http:") throw new Error();
  } catch {
    throw usage(`SHARE_URL is not an http(s) URL: ${url}`, "config");
  }
  const token = (env.SHARE_TOKEN ?? "").trim();
  if (!token) {
    throw usage(
      "SHARE_TOKEN is not set. Run through bin/share-launch (reads it from Proton Pass) or export SHARE_TOKEN.",
      "config",
    );
  }
  return { url, token };
}
