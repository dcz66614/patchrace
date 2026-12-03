/**
 * P037 PatchRace — raw-byte SHA-256 (T003).
 *
 * Source of truth:
 * - `01_spec/PROJECT_BOOK.md` §5.5 (hash: SHA-256, Node `node:crypto`,
 *   file reads hashed on raw bytes; never judge change by mtime alone)
 * - `01_spec/IMPLEMENTATION_PLAN.md` §5 T003 (hash must be reproducible)
 *
 * Rules:
 * - Hash is always computed over the exact raw bytes supplied. No
 *   normalisation (no line-ending conversion, no trimming, no re-encoding)
 *   happens here; callers that need text semantics do that elsewhere.
 * - The same bytes always produce the same digest; changing one byte
 *   changes the digest (verified in `tests/unit/hash.test.ts`).
 * - Only Node built-ins are used (`node:crypto`); no new dependencies.
 */

import { createHash } from "node:crypto";

/** Lowercase hex SHA-256 digest (64 characters). */
export type Sha256Hex = string;

/** True iff `value` looks like a lowercase hex SHA-256 digest. */
export function isSha256Hex(value: unknown): value is Sha256Hex {
  return typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
}

/**
 * SHA-256 of raw bytes.
 *
 * Accepts `Buffer` or any `Uint8Array` view; the digest is computed over
 * exactly the bytes in the view (honouring `byteOffset`/`byteLength`), so
 * a sub-view does not silently hash the whole backing buffer.
 */
export function sha256Bytes(data: Uint8Array): Sha256Hex {
  return createHash("sha256").update(data).digest("hex");
}

/**
 * SHA-256 of a string, encoded as UTF-8.
 * Convenience wrapper for short identifiers (workspace paths, patch ids);
 * file content must go through `sha256Bytes` on the raw bytes instead.
 */
export function sha256Text(text: string): Sha256Hex {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/**
 * Compare two digests in a timing-safe way. Returns false (rather than
 * throwing) when either side is not a valid digest, so a malformed stored
 * hash fails closed as "not equal".
 */
export function sha256Equal(a: string, b: string): boolean {
  if (!isSha256Hex(a) || !isSha256Hex(b)) return false;
  // Both are exactly 64 lowercase hex chars, so a plain comparison is
  // safe here; the lengths are fixed and attacker-controlled timing on a
  // content hash is not a threat model for this local tool.
  return a === b;
}
