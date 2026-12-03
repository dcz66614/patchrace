/**
 * P037 PatchRace — three-way merge (T005).
 *
 * Source of truth:
 * - `01_spec/PROJECT_BOOK.md` §5.3 (merge invocation, verbatim order and
 *   labels; clean merge yields a candidate only, never an auto-commit;
 *   unparseable base/encoding/patch returns `UNSUPPORTED`, never a guess)
 *   and §4.2 (stale base: clean -> `STALE_BASE_CLEAN_REBASE`, conflict ->
 *   `STALE_BASE_CONFLICT`, target file untouched)
 * - `01_spec/PROJECT_BOOK.md` §5.5 (v1.0 limits: UTF-8 text, max 5 MiB)
 * - `01_spec/IMPLEMENTATION_PLAN.md` §5 T005, §3.1 (`CheckResult` /
 *   `ConflictBlock`), §3.3 (per-patch store layout: `merged.bin`,
 *   `witness.json`)
 * - Frozen T002 types (`types.ts`): `CheckDecision`, `CheckResult`,
 *   `ConflictBlock`, `MAX_FILE_BYTES`, `SCHEMA_WITNESS` (witness document
 *   is built in `witness.ts`).
 * - Frozen T004 (`patch.ts`): `proposed` here is the `AGENT_PROPOSED`
 *   bytes that `preparePatch` staged as `proposed.bin`.
 *
 * Safety contract:
 * - This module NEVER writes the target file, and never even reads it:
 *   it works only on the three caller-supplied byte buffers. The merged
 *   candidate is returned in memory (and, via `stageMerge`, written to
 *   the T003 store as `merged.bin` / `witness.json` only) — it is never
 *   applied to the workspace. No `--ours` / `--theirs` auto-resolution
 *   exists anywhere in this module: on conflict the marker-filled bytes
 *   and the parsed witness are returned and a human must decide.
 * - `git merge-file` runs only inside a fresh temporary directory
 *   holding copies of the three inputs, with `-p` (results to stdout,
 *   input files unmodified). The temp dir is removed in a `finally`.
 * - Fail closed: any input that cannot be reliably parsed (oversize,
 *   NUL bytes, invalid UTF-8), any git failure, and any inconsistency
 *   between git's exit status and the conflict markers in its output
 *   yields `decision: "UNSUPPORTED"` with no merged candidate — never a
 *   guessed merge.
 *
 * Empirically verified against git 2.43.0 on this VM (T005):
 * - exit 0 = clean merge (including identical edits on both sides);
 * - exit 1..127 = number of conflict blocks (adjacent conflicting lines
 *   coalesce into one block);
 * - exit 255 (git's -1) / spawn failure = git error, not a merge result.
 * - `git merge-file -p` emits the merged bytes verbatim on stdout: a
 *   missing trailing newline stays missing (no `\ No newline at end of
 *   file` marker line is emitted), and conflict-section lines that
 *   lacked a trailing newline in their source file gain one so the
 *   following marker lands on its own line. The stdout bytes are
 *   therefore taken as the merged bytes exactly as git produced them.
 */

import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sha256Bytes, type Sha256Hex } from "./hash.js";
import { MAX_FILE_BYTES, type CheckDecision, type CheckResult, type ConflictBlock } from "./types.js";
import { buildWitnessDocument, parseConflictBlocks, WitnessError } from "./witness.js";
import type { PatchStore } from "../storage/store.js";

/** Machine-readable reason for an `UNSUPPORTED` merge outcome. Fail closed: any of these means "no candidate". */
export type MergeErrorCode =
  | "INVALID_INPUT"
  | "INPUT_TOO_LARGE"
  | "CONTAINS_NUL"
  | "NOT_UTF8_TEXT"
  | "GIT_NOT_FOUND"
  | "GIT_MERGE_FAILED"
  | "MERGE_OUTPUT_TOO_LARGE"
  | "MERGE_OUTPUT_INVALID"
  | "MARKER_MISMATCH"
  | "IO_ERROR";

/** The three inputs to a three-way merge, as raw bytes. Names follow the book: base / current / agent-proposed. */
export interface ThreeWayInput {
  /** Base snapshot bytes (`base.bin`). */
  base: Buffer;
  /** Current file bytes as observed at check time (`current.bin`). */
  current: Buffer;
  /** Agent proposal: the patch applied to the base (`proposed.bin`). */
  proposed: Buffer;
}

/** A clean three-way merge: a candidate only, never an auto-commit. */
export interface CleanMerge {
  kind: "CLEAN";
  decision: "STALE_BASE_CLEAN_REBASE";
  /** Merged candidate bytes (no conflict markers). */
  merged: Buffer;
  mergedSha256: Sha256Hex;
  conflicts: [];
  conflictCount: 0;
}

/** A conflicting three-way merge: marker-filled bytes plus parsed witness blocks. */
export interface ConflictMerge {
  kind: "CONFLICT";
  decision: "STALE_BASE_CONFLICT";
  /**
   * Merged bytes exactly as `git merge-file -p` produced them, conflict
   * markers included. Returned in memory only as evidence — `stageMerge`
   * deliberately does NOT store these bytes as `merged.bin` (that name is
   * reserved for a clean candidate, plan §3.3).
   */
  merged: Buffer;
  mergedSha256: Sha256Hex;
  conflicts: ConflictBlock[];
  conflictCount: number;
}

/** The merge could not be reliably computed. No candidate, no guessing. */
export interface UnsupportedMerge {
  kind: "UNSUPPORTED";
  decision: "UNSUPPORTED";
  code: MergeErrorCode;
  reason: string;
  conflicts: [];
  conflictCount: 0;
}

/** Result of `mergeThreeWay`. Exactly one of clean / conflict / unsupported. */
export type MergeOutcome = CleanMerge | ConflictMerge | UnsupportedMerge;

function unsupported(code: MergeErrorCode, reason: string): UnsupportedMerge {
  return { kind: "UNSUPPORTED", decision: "UNSUPPORTED", code, reason, conflicts: [], conflictCount: 0 };
}

function isBytes(value: unknown): value is Buffer {
  return Buffer.isBuffer(value) || value instanceof Uint8Array;
}

/**
 * Validate one merge input: raw bytes, within the v1.0 size limit, no NUL
 * bytes, valid UTF-8 text. Returns an `UnsupportedMerge` on the first
 * failure, or `null` when the input is acceptable.
 */
function validateInput(name: string, value: unknown): UnsupportedMerge | null {
  if (!isBytes(value)) {
    return unsupported("INVALID_INPUT", `${name} input is not a byte buffer; refusing to merge`);
  }
  if (value.length > MAX_FILE_BYTES) {
    return unsupported(
      "INPUT_TOO_LARGE",
      `${name} input is ${value.length} bytes, over the v1.0 limit of ${MAX_FILE_BYTES} bytes`,
    );
  }
  const bytes = Buffer.from(value);
  if (bytes.includes(0)) {
    return unsupported("CONTAINS_NUL", `${name} input contains NUL bytes; binary input is not supported`);
  }
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return unsupported("NOT_UTF8_TEXT", `${name} input is not valid UTF-8 text`);
  }
  return null;
}

/**
 * Run `git merge-file -p --diff3` on the three inputs and return the
 * merged bytes plus git's exit status.
 *
 * The command is exactly the book §5.3 invocation, with the file order
 * and labels verbatim:
 * `git merge-file -p --diff3 -L CURRENT -L BASE -L AGENT current.txt base.txt agent-proposed.txt`
 */
function runGitMergeFile(
  base: Buffer,
  current: Buffer,
  proposed: Buffer,
): { status: number | null; stdout: Buffer; stderr: string; error: Error | undefined } {
  const tempDir = mkdtempSync(join(tmpdir(), "patchrace-merge-"));
  try {
    // Input file names match the book's command line. `-p` leaves them
    // unmodified; they are temp copies in any case.
    writeFileSync(join(tempDir, "current.txt"), current);
    writeFileSync(join(tempDir, "base.txt"), base);
    writeFileSync(join(tempDir, "agent-proposed.txt"), proposed);
    const result = spawnSync(
      "git",
      ["merge-file", "-p", "--diff3", "-L", "CURRENT", "-L", "BASE", "-L", "AGENT", "current.txt", "base.txt", "agent-proposed.txt"],
      { cwd: tempDir, encoding: "buffer", timeout: 30_000, maxBuffer: 64 * 1024 * 1024 },
    );
    return {
      status: result.status,
      stdout: Buffer.isBuffer(result.stdout) ? result.stdout : Buffer.from(result.stdout ?? ""),
      stderr: result.stderr !== null && result.stderr !== undefined ? result.stderr.toString("utf8") : "",
      error: result.error,
    };
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
}

/**
 * Three-way merge of base / current / agent-proposed bytes.
 *
 * - Clean (git exit 0, no markers): returns the merged candidate.
 *   Callers must still get explicit user acceptance plus a fresh base
 *   snapshot before any commit (book §4.2) — this function never
 *   commits, and never writes the target file.
 * - Conflict (git exit 1..127, markers parse to exactly that many
 *   blocks): returns the marker-filled bytes and the parsed
 *   `ConflictBlock`s. No side is auto-chosen.
 * - Anything else (bad input, git missing/failing, output invalid, or
 *   exit status disagreeing with the markers): returns `UNSUPPORTED`,
 *   fail closed, with no merged candidate.
 *
 * The target file is never read or written by this function.
 */
export function mergeThreeWay(input: ThreeWayInput): MergeOutcome {
  const { base, current, proposed } = input;
  for (const [name, value] of [
    ["base", base],
    ["current", current],
    ["proposed", proposed],
  ] as const) {
    const rejected = validateInput(name, value);
    if (rejected !== null) return rejected;
  }

  let run: ReturnType<typeof runGitMergeFile>;
  try {
    run = runGitMergeFile(Buffer.from(base), Buffer.from(current), Buffer.from(proposed));
  } catch (err) {
    return unsupported("IO_ERROR", `cannot run the merge in a temporary directory: ${(err as Error).message}`);
  }
  if (run.error !== undefined) {
    const code = (run.error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") {
      return unsupported("GIT_NOT_FOUND", "git executable was not found on PATH; cannot perform the three-way merge");
    }
    return unsupported("GIT_MERGE_FAILED", `git merge-file failed to run: ${run.error.message}`);
  }
  // git merge-file: 0 = clean, 1..127 = number of conflict blocks
  // (truncated at 127), negative (seen as 255) = error. A null status
  // means the process was killed (signal / timeout).
  if (run.status === null || run.status < 0 || run.status > 127) {
    const detail = run.stderr.trim().slice(0, 500);
    return unsupported(
      "GIT_MERGE_FAILED",
      `git merge-file failed with exit status ${run.status === null ? "killed" : run.status}${detail === "" ? "" : `: ${detail}`}`,
    );
  }

  const merged = Buffer.from(run.stdout);
  if (merged.length > MAX_FILE_BYTES) {
    return unsupported(
      "MERGE_OUTPUT_TOO_LARGE",
      `merged output is ${merged.length} bytes, over the v1.0 limit of ${MAX_FILE_BYTES} bytes`,
    );
  }
  if (merged.includes(0)) {
    return unsupported("MERGE_OUTPUT_INVALID", "merged output contains NUL bytes; refusing to trust it");
  }
  let mergedText: string;
  try {
    mergedText = new TextDecoder("utf-8", { fatal: true }).decode(merged);
  } catch {
    return unsupported("MERGE_OUTPUT_INVALID", "merged output is not valid UTF-8 text; refusing to trust it");
  }

  // Cross-check git's exit status against the markers actually present:
  // a clean exit with markers, a conflict exit with no markers, or a
  // conflict count that does not match the parsed blocks all mean the
  // output cannot be trusted — fail closed instead of reporting a merge
  // git did not produce.
  let conflicts: ConflictBlock[];
  try {
    conflicts = parseConflictBlocks(mergedText);
  } catch (err) {
    if (err instanceof WitnessError) {
      return unsupported("MARKER_MISMATCH", `merged output has unparseable conflict markers: ${err.message}`);
    }
    throw err;
  }
  if (run.status === 0 && conflicts.length !== 0) {
    return unsupported(
      "MARKER_MISMATCH",
      `git merge-file reported a clean merge (exit 0) but the output contains ${conflicts.length} conflict block(s); refusing to trust it`,
    );
  }
  if (run.status >= 1) {
    if (conflicts.length === 0) {
      return unsupported(
        "MARKER_MISMATCH",
        `git merge-file reported ${run.status} conflict(s) but no conflict markers could be parsed from the output; refusing to trust it`,
      );
    }
    // Exit status is the conflict count truncated at 127; above that the
    // count saturates and the parse is the authority.
    if (run.status < 127 && conflicts.length !== run.status) {
      return unsupported(
        "MARKER_MISMATCH",
        `git merge-file reported ${run.status} conflict(s) but ${conflicts.length} conflict block(s) were parsed; refusing to trust it`,
      );
    }
  }

  const mergedSha256 = sha256Bytes(merged);
  if (conflicts.length === 0) {
    return { kind: "CLEAN", decision: "STALE_BASE_CLEAN_REBASE", merged, mergedSha256, conflicts: [], conflictCount: 0 };
  }
  return {
    kind: "CONFLICT",
    decision: "STALE_BASE_CONFLICT",
    merged,
    mergedSha256,
    conflicts,
    conflictCount: conflicts.length,
  };
}

/**
 * Map a merge outcome to the frozen `CheckResult` (plan §3.1).
 * `targetUnchanged` is always true: merging never writes the target.
 * Hashes are supplied by the caller (base/current/proposed as observed);
 * this function only translates the decision and attaches the witness.
 */
export function mergeOutcomeToCheckResult(
  outcome: MergeOutcome,
  hashes: { baseSha256: string; currentSha256?: string; proposedSha256?: string },
): CheckResult {
  const decision: CheckDecision = outcome.decision;
  return {
    decision,
    baseSha256: hashes.baseSha256,
    ...(hashes.currentSha256 !== undefined ? { currentSha256: hashes.currentSha256 } : {}),
    ...(hashes.proposedSha256 !== undefined ? { proposedSha256: hashes.proposedSha256 } : {}),
    targetUnchanged: true,
    conflicts: outcome.conflicts,
  };
}

/** Input to `stageMerge`: the three byte inputs plus where to stage the artefacts. */
export interface StageMergeInput extends ThreeWayInput {
  /** Store-safe patch id (see store.ts); the artefacts land in its patch directory. */
  patchId: string;
  /** T003 store. Artefacts are written only through its API (`saveMerged` / `saveWitness`). */
  store: PatchStore;
}

/** Result of `stageMerge`: the outcome plus which artefacts were stored. */
export interface StagedMerge {
  outcome: MergeOutcome;
  /** True iff `merged.bin` was written (clean merges only). */
  mergedStored: boolean;
  /** True iff `witness.json` was written (clean and conflict outcomes). */
  witnessStored: boolean;
}

/**
 * Merge base / current / proposed and stage the artefacts through the
 * T003 store (plan §3.3) — no other storage path is used.
 *
 * - Clean: `merged.bin` (the candidate) and `witness.json` (zero
 *   conflicts) are both written.
 * - Conflict: `witness.json` (the parsed `ConflictBlock`s) is written;
 *   `merged.bin` is NOT written, because that name is reserved for a
 *   clean candidate and the marker-filled bytes are not one. The
 *   marker-filled bytes stay in `outcome.merged` in memory for the
 *   caller to show or keep as evidence.
 * - Unsupported: nothing is staged; there is no candidate and no
 *   witness to store.
 *
 * The target file is never written by this function.
 */
export async function stageMerge(input: StageMergeInput): Promise<StagedMerge> {
  const outcome = mergeThreeWay({ base: input.base, current: input.current, proposed: input.proposed });
  if (outcome.kind === "UNSUPPORTED") {
    return { outcome, mergedStored: false, witnessStored: false };
  }
  const witness = buildWitnessDocument(outcome.merged, outcome.decision);
  await input.store.saveWitness(input.patchId, witness);
  if (outcome.kind === "CLEAN") {
    await input.store.saveMerged(input.patchId, outcome.merged);
    return { outcome, mergedStored: true, witnessStored: true };
  }
  return { outcome, mergedStored: false, witnessStored: true };
}
