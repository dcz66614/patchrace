/**
 * P037 PatchRace — unified diff validation and staged apply (T004).
 *
 * Source of truth:
 * - `01_spec/PROJECT_BOOK.md` §5.2 (prepare steps 1–7), §5.5 (diff ≤ 1 MiB,
 *   single ordinary UTF-8 text file, no binary/symlink/hardlink), §7.1
 *   (`PatchRecord`, schema `patchrace.patch/1`), §7.2 (exit codes)
 * - `01_spec/IMPLEMENTATION_PLAN.md` §5 T004 (target never written during
 *   prepare; every illegal diff rejected), §3.3 (per-patch store layout:
 *   `patch.diff`, `proposed.bin`)
 * - Frozen T002 policy (`path-policy.ts` `validateDiffTargets`): absolute
 *   paths, `..` traversal, NUL, multi-file, binary patch,
 *   rename/delete/new-file/mode-change are rejected before hunk parsing.
 * - Frozen T003 (`snapshot.ts`, `store.ts`): the base comes from a captured
 *   snapshot; the staged result is written through the store API only
 *   (`savePatchDiff` / `saveProposed` → `proposed.bin`), never by a new
 *   storage path.
 *
 * Safety contract:
 * - The original target file is NEVER opened for writing, and never even
 *   read, by this module: the base bytes come from the caller-supplied
 *   `CapturedSnapshot`. Any failure therefore leaves the target untouched.
 * - `git apply` runs only inside a fresh temporary directory holding a
 *   copy of the base bytes, and only after `git apply --check` passes.
 * - `git apply --reject` is NEVER used: a partially-applied hunk set
 *   must not be written anywhere.
 * - Hunk bodies are parsed and count-checked in this module first, so a
 *   malformed/truncated hunk is rejected with a local error before git
 *   ever sees it; git's own `--check` is the second, independent gate.
 * - The temporary directory is removed in a `finally` block on every
 *   path, success or failure.
 */

import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { sha256Bytes, sha256Text, type Sha256Hex } from "./hash.js";
import { validateDiffTargets, type PathRejectionCode } from "./path-policy.js";
import { verifySnapshotBytes, type CapturedSnapshot } from "./snapshot.js";
import type { PatchStore } from "../storage/store.js";
import {
  MAX_DIFF_BYTES,
  MAX_FILE_BYTES,
  SCHEMA_PATCH,
  type PatchRecord,
} from "./types.js";

/** Machine-readable reason for a patch rejection. Fail closed: any of these means "do not touch the target". */
export type PatchErrorCode =
  | PathRejectionCode
  | "EMPTY_PATCH"
  | "INVALID_HUNK"
  | "HUNK_MISMATCH"
  | "GIT_APPLY_FAILED"
  | "GIT_NOT_FOUND"
  | "INVALID_PATCH_ID"
  | "SNAPSHOT_MISMATCH"
  | "PROPOSED_TOO_LARGE"
  | "PROPOSED_NOT_UTF8_TEXT"
  | "IO_ERROR";

/** Error thrown when a patch cannot be prepared. No partial result is returned. */
export class PatchError extends Error {
  readonly code: PatchErrorCode;
  constructor(code: PatchErrorCode, message: string) {
    super(message);
    this.name = "PatchError";
    this.code = code;
  }
}

/** One parsed unified-diff hunk, with its declared and counted line spans. */
export interface ParsedHunk {
  /** 1-based old-file start line (0 when the hunk adds at the top). */
  oldStart: number;
  /** Number of old-file lines the hunk covers. */
  oldCount: number;
  /** 1-based new-file start line (0 when the hunk deletes to empty). */
  newStart: number;
  /** Number of new-file lines the hunk covers. */
  newCount: number;
  /** Raw body lines of the hunk, including their leading ` ` / `-` / `+` / `\` markers. */
  lines: string[];
}

/** Result of parsing and validating a single-file unified diff. */
export interface ParsedPatch {
  /** Workspace-relative path of the single file the diff targets. */
  relativePath: string;
  /** Parsed hunks, in file order. At least one hunk, and at least one `+`/`-` line overall. */
  hunks: ParsedHunk[];
  /** SHA-256 of the patch text as UTF-8 bytes. */
  patchSha256: Sha256Hex;
}

const HUNK_HEADER =
  /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(?: .*)?$/;

/** A patch id: `pp_` + 32 lowercase hex chars (store-safe name, see store.ts). */
export function patchIdFor(snapshotId: string, patchSha256: Sha256Hex): string {
  return `pp_${sha256Text(`${snapshotId}:${patchSha256}`).slice(0, 32)}`;
}

function patchErrorFromRejection(
  rejection: { code: PathRejectionCode; reason: string },
): PatchError {
  // validateDiffTargets reports an empty patch as INVALID_DIFF; surface it
  // as EMPTY_PATCH so callers/tests can tell "nothing was supplied" apart
  // from "a patch was supplied but is malformed".
  const code: PatchErrorCode =
    rejection.code === "INVALID_DIFF" && rejection.reason === "patch is empty"
      ? "EMPTY_PATCH"
      : rejection.code;
  return new PatchError(code, rejection.reason);
}

/**
 * Parse and strictly validate a single-file unified diff.
 *
 * Checks, in order (fail closed — the first failure throws, nothing is applied):
 * 1. T002 `validateDiffTargets`: empty, NUL, > 1 MiB, multi-file, binary,
 *    rename/delete/new-file/mode-change, absolute/`..` target paths, and
 *    missing/mismatched `---`/`+++` headers.
 * 2. At least one `@@` hunk header, and the diff contains nothing but
 *    (optional) `diff --git` / `index` / `---` / `+++` headers followed by
 *    hunks — any stray line outside a hunk body is rejected.
 * 3. Every hunk header is well-formed (`@@ -a[,b] +c[,d] @@` with
 *    non-negative counts) and its body contains exactly the declared
 *    number of old lines (` ` + `-`) and new lines (` ` + `+`).
 *    A `\ No newline at end of file` marker is allowed only directly
 *    after a `-` or `+` line, and only once per side: once a side has
 *    its marker, no further line counting toward that side may follow
 *    (the marked line is the last line of its side in the hunk). A
 *    marker after a context line, as the first body line, or after
 *    another marker is rejected. The marker consumes no old/new line,
 *    so it is also consumed when it is the hunk's final line, after
 *    the declared counts are already met (T004-FIX01: the previous
 *    loop stopped at count satisfaction and misread a hunk-final
 *    marker as the next hunk header).
 * 4. At least one `+` or `-` line overall: a diff that changes nothing
 *    is an empty patch, not a valid no-op.
 *
 * The patch is never executed here; `git apply --check` (in `preparePatch`)
 * is the second gate. This parser exists so malformed hunks are rejected
 * with a local, deterministic error before git ever sees the input.
 *
 * @throws PatchError on any validation failure.
 */
export function parseUnifiedDiff(workspaceRoot: string, patchText: string): ParsedPatch {
  if (typeof patchText !== "string" || patchText === "") {
    throw new PatchError("EMPTY_PATCH", "patch is empty");
  }
  if (patchText.includes("\0")) {
    throw new PatchError("NUL_BYTE", "patch contains a NUL byte");
  }
  if (Buffer.byteLength(patchText, "utf8") > MAX_DIFF_BYTES) {
    throw new PatchError(
      "PATH_TOO_LARGE",
      `patch is over the v1.0 limit of ${MAX_DIFF_BYTES} bytes`,
    );
  }
  const targets = validateDiffTargets(workspaceRoot, patchText);
  if (!targets.ok) throw patchErrorFromRejection(targets);
  const relativePath = targets.relativePath;

  // Split on \n; a trailing newline produces a final "" element, which is
  // the file terminator, not a content line. A patch whose last line has
  // no trailing newline is accepted (git emits that form).
  const lines = patchText.split("\n");
  if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();

  const hunks: ParsedHunk[] = [];
  let changedLines = 0;
  let i = 0;
  // Skip the header block: `diff --git ...`, `index ...`, `--- ...`,
  // `+++ ...`. Anything else before the first hunk is rejected.
  while (i < lines.length) {
    const line = lines[i] as string;
    if (
      line.startsWith("diff --git ") ||
      line.startsWith("index ") ||
      line.startsWith("--- ") ||
      line.startsWith("+++ ")
    ) {
      i += 1;
      continue;
    }
    break;
  }
  if (i >= lines.length) {
    throw new PatchError("INVALID_DIFF", "patch has headers but no hunks");
  }

  while (i < lines.length) {
    const headerLine = lines[i] as string;
    const match = HUNK_HEADER.exec(headerLine);
    if (match === null) {
      throw new PatchError(
        "INVALID_HUNK",
        `expected a "@@ -a[,b] +c[,d] @@" hunk header but found: ${headerLine.slice(0, 80)}`,
      );
    }
    const oldStart = Number(match[1]);
    const oldCount = match[2] === undefined ? 1 : Number(match[2]);
    const newStart = Number(match[3]);
    const newCount = match[4] === undefined ? 1 : Number(match[4]);
    if (!Number.isSafeInteger(oldStart) || !Number.isSafeInteger(oldCount) ||
        !Number.isSafeInteger(newStart) || !Number.isSafeInteger(newCount)) {
      throw new PatchError("INVALID_HUNK", `hunk header has non-numeric ranges: ${headerLine.slice(0, 80)}`);
    }
    i += 1;
    const body: string[] = [];
    let oldSeen = 0;
    let newSeen = 0;
    // Marker of the most recent content line in this hunk (` ` / `-` /
    // `+`), or null at the hunk start / right after a marker line. A
    // `\ No newline` marker is only valid directly after a `-` or `+`
    // line — never after a context line, never as the first body line,
    // never after another marker.
    let lastContentMarker: " " | "-" | "+" | null = null;
    // Once a side has its no-newline marker, the marked line must be
    // the last line of that side in the hunk: any further line counting
    // toward the side is rejected, so a marker in the middle of a hunk
    // (more `-` / `+` lines of the same side follow) cannot slip through.
    let oldNoNewline = false;
    let newNoNewline = false;
    while (i < lines.length) {
      const line = lines[i] as string;
      if (line.startsWith("\\")) {
        // "\ No newline at end of file" — it consumes no old/new line,
        // so it is accepted even after the declared counts are already
        // met, i.e. as the hunk's final line (T004-FIX01). The
        // counts-met break below must therefore not run before this
        // check.
        if (
          (lastContentMarker !== "-" && lastContentMarker !== "+") ||
          !line.startsWith("\\ No newline")
        ) {
          throw new PatchError(
            "INVALID_HUNK",
            `stray "\\" marker line in hunk body: ${line.slice(0, 80)}`,
          );
        }
        if (lastContentMarker === "-") {
          oldNoNewline = true;
        } else {
          newNoNewline = true;
        }
        body.push(line);
        lastContentMarker = null;
        i += 1;
        continue;
      }
      // Counts met and the next line is not a marker: the hunk body is
      // done; the outer loop expects the next hunk header (or end).
      if (oldSeen >= oldCount && newSeen >= newCount) break;
      const marker = line.charAt(0);
      if (marker === " ") {
        if (oldNoNewline || newNoNewline) {
          throw new PatchError(
            "INVALID_HUNK",
            `context line after a "\\ No newline at end of file" marker in hunk @@ -${oldStart},${oldCount} +${newStart},${newCount} @@: the marked line must be the last line of its side`,
          );
        }
        oldSeen += 1;
        newSeen += 1;
      } else if (marker === "-") {
        if (oldNoNewline) {
          throw new PatchError(
            "INVALID_HUNK",
            `removed line after a "\\ No newline at end of file" marker in hunk @@ -${oldStart},${oldCount} +${newStart},${newCount} @@: the marked line must be the last old line`,
          );
        }
        oldSeen += 1;
        changedLines += 1;
      } else if (marker === "+") {
        if (newNoNewline) {
          throw new PatchError(
            "INVALID_HUNK",
            `added line after a "\\ No newline at end of file" marker in hunk @@ -${oldStart},${oldCount} +${newStart},${newCount} @@: the marked line must be the last new line`,
          );
        }
        newSeen += 1;
        changedLines += 1;
      } else {
        throw new PatchError(
          "INVALID_HUNK",
          `invalid hunk body line (must start with " ", "-", "+" or "\\"): ${line.slice(0, 80)}`,
        );
      }
      body.push(line);
      lastContentMarker = marker;
      i += 1;
    }
    if (oldSeen !== oldCount || newSeen !== newCount) {
      throw new PatchError(
        "INVALID_HUNK",
        `hunk @@ -${oldStart},${oldCount} +${newStart},${newCount} @@ is truncated: ` +
          `declared ${oldCount} old / ${newCount} new lines, found ${oldSeen} old / ${newSeen} new`,
      );
    }
    hunks.push({ oldStart, oldCount, newStart, newCount, lines: body });
  }

  if (hunks.length === 0) {
    throw new PatchError("INVALID_DIFF", "patch has headers but no hunks");
  }
  if (changedLines === 0) {
    throw new PatchError("EMPTY_PATCH", "patch contains no added or removed lines; it changes nothing");
  }
  return { relativePath, hunks, patchSha256: sha256Text(patchText) };
}

/** Input to `preparePatch`. The base bytes come from the snapshot, never from disk. */
export interface PreparePatchInput {
  workspaceRoot: string;
  /** Captured base snapshot; its bytes are the only base `preparePatch` ever sees. */
  snapshot: CapturedSnapshot;
  patchText: string;
  sourceTool: "cli" | "claude-code" | "opencode-v2";
  /**
   * Patch id to stage under. Defaults to the deterministic
   * `patchIdFor(snapshotId, patchSha256)`. Must be a store-safe name
   * (letters/digits/`_`/`-`/`.`, no `..`, no separators, no leading dot).
   */
  patchId?: string;
  /**
   * T003 store. When supplied, the raw diff is staged as `patch.diff`
   * and the applied result as `proposed.bin` through the store API
   * (`savePatchDiff` / `saveProposed`) — no other storage path is used.
   * When omitted, the proposed bytes are returned only in memory.
   */
  store?: PatchStore;
}

/** Result of a successful prepare: the staged proposal and its record. */
export interface PreparedPatch {
  record: PatchRecord;
  /** Private copy of the proposed bytes (`AGENT_PROPOSED`); mutating it does not affect the store. */
  proposedBytes: Buffer;
  proposedSha256: Sha256Hex;
  patchSha256: Sha256Hex;
  relativePath: string;
  hunks: ParsedHunk[];
}

const SAFE_PATCH_ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** Run git with the given args in `cwd`; returns stdout/stderr/exit status. Never throws for a git failure. */
function runGit(
  args: string[],
  cwd: string,
): { status: number | null; stdout: string; stderr: string; error: Error | undefined } {
  const result = spawnSync("git", args, { cwd, encoding: "utf8", timeout: 30_000 });
  return {
    status: result.status,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
    error: result.error,
  };
}

/**
 * Validate a single-file unified diff and apply it — in a temporary
 * directory only — to the base snapshot.
 *
 * Steps (project book §5.2, in order):
 * 1. Parse and validate the diff header and hunks (`parseUnifiedDiff`).
 * 2. The diff's target must be the snapshot's own file; a diff for any
 *    other path is rejected (`SNAPSHOT_MISMATCH`).
 * 3. The snapshot bytes must still hash to the snapshot record
 *    (`SNAPSHOT_MISMATCH` if the stored base was tampered with).
 * 4. Restore the base bytes to a fresh temp dir under the diff's
 *    relative path; write the patch text to a temp file there.
 * 5. `git apply --check` on the temp copy; any failure throws
 *    `GIT_APPLY_FAILED` (or `HUNK_MISMATCH` when git reports the patch
 *    does not apply) and nothing is written anywhere.
 * 6. `git apply` (never `--reject`) to the temp copy.
 * 7. Read back the proposed bytes, verify size (≤ 5 MiB), no NUL bytes,
 *    valid UTF-8, and compute its SHA-256.
 * 8. When a store is supplied, stage `patch.diff` and `proposed.bin`
 *    through the store API; the returned `PatchRecord` has status
 *    `PREPARED` (book §7.1).
 *
 * The original target file is never written — or even opened — at any
 * point. The temp dir is removed on every path.
 *
 * @throws PatchError on any validation / git / staging failure.
 */
export async function preparePatch(input: PreparePatchInput): Promise<PreparedPatch> {
  const { workspaceRoot, snapshot, patchText } = input;
  const parsed = parseUnifiedDiff(workspaceRoot, patchText);

  if (parsed.relativePath !== snapshot.record.relativePath) {
    throw new PatchError(
      "SNAPSHOT_MISMATCH",
      `patch targets "${parsed.relativePath}" but the snapshot is for "${snapshot.record.relativePath}"; refusing to apply a patch to a different file than its base`,
    );
  }
  // The snapshot bytes must be exactly the captured base; a tampered or
  // torn in-memory snapshot fails closed instead of producing a proposal
  // from wrong base bytes.
  if (!verifySnapshotBytes(snapshot.record, snapshot.bytes)) {
    throw new PatchError(
      "SNAPSHOT_MISMATCH",
      `snapshot bytes do not match snapshot record hash for "${snapshot.record.relativePath}"; refusing to prepare from a corrupt base`,
    );
  }

  const patchId = input.patchId ?? patchIdFor(snapshot.record.snapshotId, parsed.patchSha256);
  if (!SAFE_PATCH_ID.test(patchId) || patchId.includes("..") || patchId.endsWith(".")) {
    throw new PatchError(
      "INVALID_PATCH_ID",
      `patch id "${patchId}" is not allowed: use only letters, digits, "_", "-" and "." with no "..", separators, or leading dot`,
    );
  }

  const tempDir = await mkdtemp(join(tmpdir(), "patchrace-prepare-"));
  try {
    // Restore the base snapshot under its workspace-relative path inside
    // the temp dir, so `git apply` resolves the diff's `a/`/`b/` paths
    // exactly as it would in the workspace — without touching the workspace.
    const tempTarget = join(tempDir, parsed.relativePath);
    await mkdir(dirname(tempTarget), { recursive: true });
    await writeFile(tempTarget, Buffer.from(snapshot.bytes));
    const patchFile = join(tempDir, "patch.diff");
    await writeFile(patchFile, patchText, "utf8");

    const check = runGit(["apply", "--check", patchFile], tempDir);
    if (check.error !== undefined) {
      const code = (check.error as NodeJS.ErrnoException).code;
      if (code === "ENOENT") {
        throw new PatchError("GIT_NOT_FOUND", "git executable was not found on PATH; cannot validate the patch");
      }
      throw new PatchError("GIT_APPLY_FAILED", `git apply --check failed to run: ${check.error.message}`);
    }
    if (check.status !== 0) {
      const detail = check.stderr.trim().slice(0, 500);
      const doesNotApply =
        /does not apply|corrupt patch|unrecognized input|invalid/i.test(detail);
      throw new PatchError(
        doesNotApply ? "HUNK_MISMATCH" : "GIT_APPLY_FAILED",
        `git apply --check rejected the patch${detail === "" ? "" : `: ${detail}`}`,
      );
    }

    // Never `--reject`: a partial hunk application must not be written.
    const apply = runGit(["apply", patchFile], tempDir);
    if (apply.error !== undefined) {
      throw new PatchError("GIT_APPLY_FAILED", `git apply failed to run: ${apply.error.message}`);
    }
    if (apply.status !== 0) {
      const detail = apply.stderr.trim().slice(0, 500);
      throw new PatchError(
        "GIT_APPLY_FAILED",
        `git apply failed after --check passed${detail === "" ? "" : `: ${detail}`}`,
      );
    }

    let proposedBytes: Buffer;
    try {
      proposedBytes = await readFile(tempTarget);
    } catch (err) {
      throw new PatchError(
        "IO_ERROR",
        `cannot read back the applied result: ${(err as Error).message}`,
      );
    }
    if (proposedBytes.length > MAX_FILE_BYTES) {
      throw new PatchError(
        "PROPOSED_TOO_LARGE",
        `proposed file is ${proposedBytes.length} bytes, over the v1.0 limit of ${MAX_FILE_BYTES} bytes`,
      );
    }
    if (proposedBytes.includes(0)) {
      throw new PatchError(
        "PROPOSED_NOT_UTF8_TEXT",
        "proposed file contains NUL bytes; binary output is not supported",
      );
    }
    try {
      new TextDecoder("utf-8", { fatal: true }).decode(proposedBytes);
    } catch {
      throw new PatchError(
        "PROPOSED_NOT_UTF8_TEXT",
        "proposed file is not valid UTF-8 text",
      );
    }
    const proposedSha256 = sha256Bytes(proposedBytes);

    const record: PatchRecord = {
      schema: SCHEMA_PATCH,
      patchId,
      snapshotId: snapshot.record.snapshotId,
      relativePath: parsed.relativePath,
      baseSha256: snapshot.record.baseSha256,
      patchSha256: parsed.patchSha256,
      proposedSha256,
      status: "PREPARED",
      createdAt: new Date().toISOString(),
    };

    if (input.store !== undefined) {
      // Stage through the T003 store only: raw diff -> patch.diff,
      // applied result -> proposed.bin (plan §3.3). No other storage path.
      await input.store.savePatchDiff(patchId, patchText);
      await input.store.saveProposed(patchId, proposedBytes);
    }

    return {
      record,
      proposedBytes: Buffer.from(proposedBytes),
      proposedSha256,
      patchSha256: parsed.patchSha256,
      relativePath: parsed.relativePath,
      hunks: parsed.hunks,
    };
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
}
