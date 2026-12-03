/**
 * P037 PatchRace — core types (frozen by T002).
 *
 * Source of truth:
 * - `01_spec/IMPLEMENTATION_PLAN.md` §3.1 (unified requests), §3.2 (state machine)
 * - `01_spec/PROJECT_BOOK.md` §5.1 (snapshot record), §7.1 (PatchRecord,
 *   ApplyReceipt), §7.2 (exit codes)
 *
 * Rules:
 * - Interfaces copied from the plan/book are reproduced verbatim; no field
 *   may be added, removed, or re-typed without a spec amendment.
 * - Everything that leaves the process (JSON receipts, CLI output) carries a
 *   `schema` literal so consumers can pin the version (see SCHEMA_* below).
 * - Fail-closed: any internal error, unsupported capability, or failed
 *   rollback must never produce a state that can transition to `APPLIED`.
 *   See `STATE_TRANSITIONS` and `isValidTransition`.
 */

/** Schema version literals. A consumer must reject an unknown schema. */
export const SCHEMA_SNAPSHOT = "patchrace.snapshot/1" as const;
export const SCHEMA_PATCH = "patchrace.patch/1" as const;
export const SCHEMA_RECEIPT = "patchrace.receipt/1" as const;
export const SCHEMA_CHECK = "patchrace.check/1" as const;
export const SCHEMA_WITNESS = "patchrace.witness/1" as const;

/** Which tool captured the snapshot / submitted the patch. */
export type SourceTool = "cli" | "claude-code" | "opencode-v2";

/**
 * Prepare request — plan §3.1, verbatim.
 * `patchText` is a single-file unified diff; multi-file, binary, rename,
 * delete, or mode-change diffs are rejected by the patch validator (T004)
 * after the path policy in `path-policy.ts` has already rejected unsafe
 * diff target paths.
 */
export interface PrepareRequest {
  snapshotId: string;
  patchText: string;
  sourceTool: SourceTool;
}

/**
 * The five check decisions — plan §3.1, verbatim.
 * - `READY`: current bytes still equal the base snapshot; commit may proceed.
 * - `STALE_BASE`: base is stale and no merge analysis was requested/possible
 *   yet; the target file must be left byte-for-byte unchanged.
 * - `STALE_BASE_CLEAN_REBASE`: base is stale but the three-way merge is
 *   conflict-free; only a merge *candidate* is produced, never an auto-commit.
 * - `STALE_BASE_CONFLICT`: base is stale and the merge conflicts; a witness
 *   is produced and a human must review.
 * - `UNSUPPORTED`: the file, filesystem, patch, or encoding is outside the
 *   v1.0 support range; fail closed, never guess a merge.
 */
export type CheckDecision =
  | "READY"
  | "STALE_BASE"
  | "STALE_BASE_CLEAN_REBASE"
  | "STALE_BASE_CONFLICT"
  | "UNSUPPORTED";

/**
 * Check result — plan §3.1, verbatim.
 * `targetUnchanged` is true whenever the check itself wrote nothing to the
 * target file (which is always: check never writes the target).
 */
export interface CheckResult {
  decision: CheckDecision;
  baseSha256: string;
  currentSha256?: string;
  proposedSha256?: string;
  targetUnchanged: boolean;
  conflicts: ConflictBlock[];
}

/**
 * Commit request — plan §3.1, verbatim.
 * `explicitApproval` must be true for a live apply; a clean-rebase candidate
 * additionally requires the user to have accepted the merged candidate and
 * re-captured a fresh base (see the state machine below).
 */
export interface CommitRequest {
  patchId: string;
  expectedBaseSha256: string;
  explicitApproval: boolean;
}

/** One three-way conflict block — plan §3.1, verbatim. */
export interface ConflictBlock {
  id: string;
  startLine: number;
  endLine: number;
  base: string[];
  current: string[];
  agent: string[];
}

/**
 * Snapshot record — project book §5.1.
 * SHA-256 is the authoritative version test. `file_identity` fields
 * (device/inode/mtime/ctime) are diagnostic only: they may flag ABA risk
 * (same hash after a delete+recreate, or same mtime with different content)
 * but must never substitute for the content hash.
 */
export interface SnapshotRecord {
  schema: typeof SCHEMA_SNAPSHOT;
  snapshotId: string;
  workspaceId: string;
  relativePath: string;
  baseSha256: string;
  sizeBytes: number;
  fileIdentity: {
    device: string;
    inodeOrFileId: string;
    /** Diagnostic only — never a freshness test. */
    mtimeNs: string;
    /** Diagnostic only — never a freshness test. */
    ctimeNs: string;
  };
  encoding: "utf-8";
  lineEnding: "LF" | "CRLF";
  capturedAt: string;
}

/**
 * Patch record — project book §7.1, verbatim.
 * `status` is the durable form of the state machine (see below); the
 * transient states CAPTURED / PREPARED / CHECK / COMMIT / VERIFY are not
 * stored as patch statuses — only their outcomes are.
 */
export interface PatchRecord {
  schema: typeof SCHEMA_PATCH;
  patchId: string;
  snapshotId: string;
  relativePath: string;
  baseSha256: string;
  patchSha256: string;
  proposedSha256: string;
  status:
    | "PREPARED"
    | "READY"
    | "STALE_BASE"
    | "STALE_BASE_CLEAN_REBASE"
    | "STALE_BASE_CONFLICT"
    | "APPLIED"
    | "RECOVERY_REQUIRED"
    | "STAGED_ONLY"
    | "UNSUPPORTED";
  createdAt: string;
}

/**
 * Apply receipt — project book §7.1, verbatim.
 * `recoverableVersions` lists every version that remains retrievable after
 * the operation (target file and/or recovery area), so "0 irrecoverable
 * human content lost" is checkable from the receipt alone.
 */
export interface ApplyReceipt {
  schema: typeof SCHEMA_RECEIPT;
  patchId: string;
  decision: string;
  baseSha256: string;
  observedSha256: string;
  appliedSha256?: string;
  displacedSha256?: string;
  targetUnchanged: boolean;
  recoverableVersions: string[];
  provider: string;
  createdAt: string;
}

/**
 * State machine — plan §3.2.
 *
 * ```
 * CAPTURED -> PREPARED -> CHECK -> READY -> COMMIT -> VERIFY -> APPLIED
 *                              \-> STALE_BASE_ANALYSIS -> CLEAN_REBASE
 *                                                        -> CONFLICT
 *                         CLEAN_REBASE -> USER_ACCEPT -> NEW_BASE_CAPTURE
 *                                        -> CHECK (re-enter, fresh base)
 * ```
 *
 * Terminal states: APPLIED, CONFLICT (awaits human action outside the
 * machine), RECOVERY_REQUIRED, STAGED_ONLY, UNSUPPORTED.
 *
 * Fail-closed invariants (enforced by `STATE_TRANSITIONS` + `isValidTransition`):
 * 1. APPLIED is reachable only from VERIFY, and VERIFY only from COMMIT.
 * 2. No transition leads to APPLIED from any error/unsupported/recovery
 *    state, and no transition leads out of RECOVERY_REQUIRED into COMMIT
 *    or VERIFY — a failed rollback is terminal until a human recovers.
 * 3. A stale base can never reach COMMIT directly; it must go through
 *    USER_ACCEPT + NEW_BASE_CAPTURE + a fresh CHECK that yields READY.
 * 4. CONFLICT never auto-advances; only a human decision outside the
 *    machine may start a new CAPTURED snapshot.
 */
export type PatchState =
  | "CAPTURED"
  | "PREPARED"
  | "CHECK"
  | "READY"
  | "COMMIT"
  | "VERIFY"
  | "APPLIED"
  | "STALE_BASE_ANALYSIS"
  | "CLEAN_REBASE"
  | "CONFLICT"
  | "USER_ACCEPT"
  | "NEW_BASE_CAPTURE"
  | "RECOVERY_REQUIRED"
  | "STAGED_ONLY"
  | "UNSUPPORTED";

/** Allowed transitions. Any pair not listed here is forbidden. */
export const STATE_TRANSITIONS: Readonly<Record<PatchState, readonly PatchState[]>> = {
  CAPTURED: ["PREPARED", "UNSUPPORTED"],
  PREPARED: ["CHECK", "UNSUPPORTED"],
  CHECK: ["READY", "STALE_BASE_ANALYSIS", "UNSUPPORTED"],
  READY: ["COMMIT", "UNSUPPORTED"],
  COMMIT: ["VERIFY", "RECOVERY_REQUIRED", "UNSUPPORTED"],
  VERIFY: ["APPLIED", "RECOVERY_REQUIRED", "UNSUPPORTED"],
  APPLIED: [],
  STALE_BASE_ANALYSIS: ["CLEAN_REBASE", "CONFLICT", "UNSUPPORTED"],
  CLEAN_REBASE: ["USER_ACCEPT", "UNSUPPORTED"],
  CONFLICT: [],
  USER_ACCEPT: ["NEW_BASE_CAPTURE", "UNSUPPORTED"],
  NEW_BASE_CAPTURE: ["CHECK", "UNSUPPORTED"],
  RECOVERY_REQUIRED: [],
  STAGED_ONLY: [],
  UNSUPPORTED: [],
} as const;

/** States from which no further automatic transition exists. */
export const TERMINAL_STATES: ReadonlySet<PatchState> = new Set([
  "APPLIED",
  "CONFLICT",
  "RECOVERY_REQUIRED",
  "STAGED_ONLY",
  "UNSUPPORTED",
]);

/** True iff `to` is an allowed successor of `from`. Fail closed: unknown pairs are false. */
export function isValidTransition(from: PatchState, to: PatchState): boolean {
  const allowed: readonly PatchState[] | undefined = STATE_TRANSITIONS[from];
  return allowed !== undefined && (allowed as readonly PatchState[]).includes(to);
}

/**
 * Exit codes — project book §7.2, verbatim.
 * The CLI exit code must never depend on UI formatting; stdout carries the
 * stable JSON schema, diagnostics go to stderr.
 */
export const EXIT_CODES = {
  APPLIED: 0,
  STALE_BASE: 10,
  CONFLICT: 11,
  UNSUPPORTED: 12,
  PATH_REJECTED: 13,
  RECOVERY_REQUIRED: 14,
  INTERNAL_ERROR: 20,
} as const;

export type ExitCodeName = keyof typeof EXIT_CODES;
export type ExitCodeValue = (typeof EXIT_CODES)[ExitCodeName];

/** Map a check decision to its CLI exit code. */
export function exitCodeForDecision(decision: CheckDecision): ExitCodeValue {
  switch (decision) {
    case "READY":
      return EXIT_CODES.APPLIED;
    case "STALE_BASE":
      return EXIT_CODES.STALE_BASE;
    case "STALE_BASE_CLEAN_REBASE":
      // A clean rebase is still a stale base: nothing was applied.
      return EXIT_CODES.STALE_BASE;
    case "STALE_BASE_CONFLICT":
      return EXIT_CODES.CONFLICT;
    case "UNSUPPORTED":
      return EXIT_CODES.UNSUPPORTED;
  }
}

/** v1.0 hard limits — project book §5.5. */
export const MAX_FILE_BYTES = 5 * 1024 * 1024;
export const MAX_DIFF_BYTES = 1 * 1024 * 1024;
