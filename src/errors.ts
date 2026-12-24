// SPDX-License-Identifier: AGPL-3.0-or-later

/** An error returned by the Share API (`{error, code}`) or raised by a client-side check. */
export class ShareError extends Error {
  override name = "ShareError";
  readonly status: number;
  readonly code: string;
  constructor(message: string, code: string, status = 0) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

/** Client-side refusal before anything is sent (secret guard, bad arguments). */
export function usage(message: string, code = "invalid_arguments"): ShareError {
  return new ShareError(message, code, 0);
}
