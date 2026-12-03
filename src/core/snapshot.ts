/**
 * P037 PatchRace — base snapshot capture (T003).
 *
 * Source of truth:
 * - `01_spec/PROJECT_BOOK.md` §5.1 (snapshot record: schema
 *   `patchrace.snapshot/1`, workspace_id = sha256(realpath(workspace)),
 *   file identity, encoding utf-8, line_ending, captured_at ISO-8601;
 *   SHA-256 is the authoritative version test, mtime/ctime/inode are
 *   diagnostic only and must never substitute for the content hash)
 * - `01_spec/PROJECT_BOOK.md` §5.5 (raw-byte hashing, 5 MiB limit,
 *   never judge change by mtime alone)
 * - `01_spec/IMPLEMENTATION_PLAN.md` §5 T003 (snapshot must not be
 *   silently changed by later writes)
 *
 * Immutability contract: `captureSnapshot` returns a frozen record and a
 * private copy of the captured bytes. Later writes to the target file —
 * or mutation of the returned byte buffer by the caller — never change
 * the captured record. Freshness is always re-derived by hashing the
 * *current* bytes and comparing with `record.baseSha256`
 * (`isSnapshotStale` / `verifySnapshotBytes`); the stored bytes are the
 * evidence, the hash is the verdict.
 *
 * Path safety: capture goes through the frozen T002 path policy
 * (`validateTargetFile` in `path-policy.ts`), so symlinks (any component),
 * hardlinks, directories, non-regular files, binary content, invalid
 * UTF-8, and oversize files are rejected before any byte is read.
 */

import { createHash } from "node:crypto";
import { readFile, realpath, stat } from "node:fs/promises";
import { sha256Bytes, sha256Equal, sha256Text, type Sha256Hex } from "./hash.js";
import {
  resolveWorkspacePath,
  validateTargetFile,
  type PathRejectionCode,
} from "./path-policy.js";
import { SCHEMA_SNAPSHOT, type SnapshotRecord } from "./types.js";

/** Error thrown when a snapshot cannot be captured. Fail closed: no partial snapshot is returned. */
export class SnapshotError extends Error {
  /** Machine-readable reason; a `PathRejectionCode` for policy rejections. */
  readonly code: PathRejectionCode | "WORKSPACE_ERROR" | "READ_ERROR" | "SIZE_MISMATCH";
  constructor(code: SnapshotError["code"], message: string) {
    super(message);
    this.name = "SnapshotError";
    this.code = code;
  }
}

/** A captured base snapshot: the frozen record plus a private copy of the raw bytes. */
export interface CapturedSnapshot {
  /** Frozen (`Object.freeze`, deeply) — mutating it throws in strict mode. */
  record: SnapshotRecord;
  /** Private copy of the raw bytes as captured. Mutating this buffer does not affect any stored copy. */
  bytes: Buffer;
}

/**
 * `workspace_id` from the project book §5.1: `sha256(realpath(workspace))`.
 * Symlinks in the workspace path itself are resolved first, so two spellings
 * of the same directory produce the same id.
 */
export async function computeWorkspaceId(workspaceRoot: string): Promise<string> {
  let real: string;
  try {
    real = await realpath(workspaceRoot);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    throw new SnapshotError(
      "WORKSPACE_ERROR",
      `cannot resolve workspace root "${workspaceRoot}" (${code ?? "unknown error"})`,
    );
  }
  return createHash("sha256").update(real, "utf8").digest("hex");
}

/** Deterministic snapshot id: `pr_` + first 32 hex of sha256(workspaceId:relativePath:baseSha256). */
export function snapshotIdFor(
  workspaceId: string,
  relativePath: string,
  baseSha256: Sha256Hex,
): string {
  return `pr_${sha256Text(`${workspaceId}:${relativePath}:${baseSha256}`).slice(0, 32)}`;
}

/** Detect the line ending of raw bytes: `CRLF` if any CRLF sequence is present, else `LF`. */
export function detectLineEnding(bytes: Uint8Array): "LF" | "CRLF" {
  for (let i = 0; i + 1 < bytes.length; i++) {
    if (bytes[i] === 0x0d && bytes[i + 1] === 0x0a) return "CRLF";
  }
  return "LF";
}

/**
 * Capture the immutable base snapshot of a workspace file.
 *
 * Steps (in order, fail closed):
 * 1. T002 path policy validates the target (`validateTargetFile`).
 * 2. `workspace_id` is derived from `realpath(workspaceRoot)`.
 * 3. Raw bytes are read once; their SHA-256 is the version identity.
 * 4. File identity (device/inode/mtime_ns/ctime_ns) is read with a
 *    bigint stat for exact nanosecond diagnostics — never a freshness test.
 *
 * @throws SnapshotError on any policy rejection, unreadable workspace, or
 *   read/size inconsistency. No partial snapshot is returned.
 */
export async function captureSnapshot(
  workspaceRoot: string,
  inputPath: string,
): Promise<CapturedSnapshot> {
  const validated = await validateTargetFile(workspaceRoot, inputPath);
  if (!validated.ok) {
    throw new SnapshotError(
      validated.code,
      `cannot capture snapshot of "${inputPath}": ${validated.reason}`,
    );
  }
  const { absolutePath, relativePath } = validated;

  const workspaceId = await computeWorkspaceId(workspaceRoot);

  let bytes: Buffer;
  try {
    bytes = await readFile(absolutePath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    throw new SnapshotError(
      "READ_ERROR",
      `cannot read target file "${relativePath}" (${code ?? "unknown error"})`,
    );
  }

  // Bigint stat gives exact nanosecond mtime/ctime (plain stat has no
  // `mtimeNs` field on this Node version) and exact device/inode values.
  const st = await stat(absolutePath, { bigint: true });
  if (BigInt(bytes.length) !== st.size) {
    throw new SnapshotError(
      "SIZE_MISMATCH",
      `target file "${relativePath}" changed size while being read (${bytes.length} bytes read, ${st.size} on disk); refusing to capture a torn snapshot`,
    );
  }

  const baseSha256 = sha256Bytes(bytes);
  const record: SnapshotRecord = {
    schema: SCHEMA_SNAPSHOT,
    snapshotId: snapshotIdFor(workspaceId, relativePath, baseSha256),
    workspaceId,
    relativePath,
    baseSha256,
    sizeBytes: bytes.length,
    fileIdentity: {
      device: st.dev.toString(),
      inodeOrFileId: st.ino.toString(),
      mtimeNs: st.mtimeNs.toString(),
      ctimeNs: st.ctimeNs.toString(),
    },
    encoding: "utf-8",
    lineEnding: detectLineEnding(bytes),
    capturedAt: new Date().toISOString(),
  };
  // Deep-freeze the record so a later write cannot quietly mutate it.
  Object.freeze(record.fileIdentity);
  Object.freeze(record);
  // Return a private copy of the bytes: the caller's buffer is theirs to
  // mutate, and it is never aliased to anything the store keeps.
  return { record, bytes: Buffer.from(bytes) };
}

/**
 * True iff `currentBytes` no longer match the snapshot's base hash — i.e.
 * the base is stale. This is the only freshness test: mtime, ctime, and
 * inode are never consulted here (book §5.1 / threat model T-PATH-09).
 * A single changed byte makes the snapshot stale.
 */
export function isSnapshotStale(record: SnapshotRecord, currentBytes: Uint8Array): boolean {
  return !sha256Equal(sha256Bytes(currentBytes), record.baseSha256);
}

/**
 * True iff `bytes` are exactly the snapshot's captured bytes: same length
 * and same SHA-256. Use after reading a stored `base.bin` back from the
 * store to prove the stored snapshot was not tampered with or torn.
 */
export function verifySnapshotBytes(record: SnapshotRecord, bytes: Uint8Array): boolean {
  return bytes.length === record.sizeBytes && sha256Equal(sha256Bytes(bytes), record.baseSha256);
}

/**
 * Validate a snapshot record's workspace-relative path against the frozen
 * T002 policy without touching disk. Used by the store (T003 legacy item):
 * a snapshot whose `relativePath` does not pass `resolveWorkspacePath`
 * must never be stored — its landing point cannot be trusted.
 */
export function validateSnapshotPath(
  workspaceRoot: string,
  record: SnapshotRecord,
): { ok: true; relativePath: string } | { ok: false; code: PathRejectionCode; reason: string } {
  const resolved = resolveWorkspacePath(workspaceRoot, record.relativePath);
  if (!resolved.ok) {
    return { ok: false, code: resolved.code, reason: resolved.reason };
  }
  return { ok: true, relativePath: resolved.relativePath };
}
