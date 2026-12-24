// SPDX-License-Identifier: AGPL-3.0-or-later
// Expiry parsing. The API accepts expires_in as "30m" | "24h" | "7d" | seconds, or expires_at (ISO).

import { usage } from "./errors.ts";

export type Expiry = { expires_in: string | number } | { expires_at: string };

const UNIT_SECONDS: Record<string, number> = { s: 1, m: 60, h: 3600, d: 86400, w: 604800 };

/**
 * Parse a user expiry: "30m", "24h", "7d", "2w", "90s", "3600" (seconds) or an ISO date/time.
 * Weeks become days and explicit seconds become a number, so only the API's forms are sent.
 */
export function parseExpires(input: string | number, now = Date.now()): Expiry {
  if (typeof input === "number") {
    if (!Number.isInteger(input) || input <= 0) throw usage(`expires: must be a positive number of seconds, got ${input}`);
    return { expires_in: input };
  }
  const s = input.trim().toLowerCase();
  const m = /^(\d+)\s*([smhdw]?)$/.exec(s);
  if (m) {
    const n = Number(m[1]);
    const unit = m[2] || "s";
    if (!Number.isSafeInteger(n) || n <= 0) throw usage(`expires: must be greater than zero, got "${input}"`);
    if (unit === "m" || unit === "h" || unit === "d") return { expires_in: `${n}${unit}` };
    if (unit === "w") return { expires_in: `${n * 7}d` };
    return { expires_in: n * UNIT_SECONDS.s };
  }
  if (/^\d{4}-\d{2}-\d{2}/.test(input.trim())) {
    const t = Date.parse(input.trim());
    if (Number.isNaN(t)) throw usage(`expires: not a valid date: "${input}"`);
    if (t <= now) throw usage(`expires: date is in the past: "${input}"`);
    return { expires_at: new Date(t).toISOString() };
  }
  throw usage(`expires: use 30m, 24h, 7d, 2w, a number of seconds, or an ISO date; got "${input}"`);
}

/** Seconds represented by an expires_in value (for display and tests). */
export function expirySeconds(e: string | number): number {
  if (typeof e === "number") return e;
  const m = /^(\d+)([smhdw])$/.exec(e);
  if (!m) return Number(e);
  return Number(m[1]) * UNIT_SECONDS[m[2]];
}
