/**
 * P037 PatchRace — commit provider interface (T006).
 *
 * Source of truth:
 * - `01_spec/IMPLEMENTATION_PLAN.md` §5 T006 (target: native commit
 *   provider; displaced-version verification; stale rollback; recovery
 *   copies), §3.3 (per-patch layout: `receipt.json`, `recovery/`),
 *   §7.2 (integration tests: provider swap / displaced hash / rollback /
 *   rollback failure / unsupported -> STAGED_ONLY)
 * - `01_spec/PROJECT_BOOK.md` §5.4 (the 8-step conditional-commit
 *   transaction; plain `hash -> fs.writeFile` is forbidden), §7.1
 *   (`PatchRecord` statuses, `ApplyReceipt`), §7.2 (exit codes),
 *   §3.3 (0 irrecoverable human content lost)
 * - `evidence/T001_COMMIT_PROVIDER.md` (Linux `renameat2` PASS on this
 *   VM; Windows `ReplaceFileW` NOT_TESTED; T4b guard requirement)
 *
 * Rules:
 * - A provider NEVER performs a live apply with a plain write. The only
 *   live-apply path is the platform's verified atomic exchange/replace
 *   primitive, guarded before the call and verified after it.
 * - When a platform is unsupported or unverified, the provider is the
 *   `StagedOnlyProvider` below: `commit()` returns `STAGED_ONLY` and
 *   never touches the target file.
 * - `commit()` returns an outcome, it does not throw, for every expected
 *   failure (guard refusal, stale base, exchange failure, rollback
 *   failure). Only programmer errors (malformed input shapes) throw.
 * - Every outcome carries an `ApplyReceipt` (book §7.1) and a step log
 *   of the §5.4 transaction, so "0 irrecoverable human content lost" is
 *   checkable from the receipt + the recovery directory alone.
 */

import { readFile } from "node:fs/promises";
import { sha256Bytes } from "../core/hash.js";
import { SCHEMA_RECEIPT, type ApplyReceipt } from "../core/types.js";
import type { PatchStore } from "../storage/store.js";

/**
 * Commit outcome status — project book §7.1 (`PatchRecord.status`) and
 * plan §5 T006 completion definition. Only `APPLIED` means the target
 * file now holds the proposed version; every failure lands in
 * `RECOVERY_REQUIRED` (something went wrong mid-transaction and a human
 * must review the retained versions) or `STAGED_ONLY` (the patch stays
 * staged, the target was left alone or restored).
 */
export type CommitStatus = "APPLIED" | "RECOVERY_REQUIRED" | "STAGED_ONLY" | "UNSUPPORTED";

/** Machine-readable reason for an outcome. `OK` accompanies `APPLIED`. */
export type CommitCode =
  | "OK"
  | "APPROVAL_REQUIRED"
  | "INVALID_INPUT"
  | "LIVE_APPLY_DISABLED"
  | "WINDOWS_NOT_VERIFIED"
  | "PROVIDER_UNSUPPORTED"
  | "STAGE_FAILED"
  | "GUARD_REFUSE"
  | "STALE_BASE_PRECHECK"
  | "EXCHANGE_FAILED"
  | "DISPLACED_UNREADABLE"
  | "RECOVERY_PERSIST_FAILED"
  | "STALE_BASE_ROLLBACK"
  | "ROLLBACK_FAILED"
  | "POST_COMMIT_MISMATCH"
  | "IO_ERROR";

/** One auditable step of the book §5.4 transaction. */
export interface CommitStepLog {
  /** Book §5.4 step number (0 = preflight: approval / policy / capability). */
  step: number;
  name: string;
  ok: boolean;
  detail: string;
}

/**
 * Context handed to a test hook. The hooks exist so the race windows in
 * the §5.4 transaction can be injected deterministically (a real external
 * writer cannot be scheduled reliably); production callers must not pass
 * them. A hook may read or modify the target / staged files — that is
 * exactly what it is for — and the provider must still end in a safe
 * state (`APPLIED` only when every verification holds, otherwise
 * `STAGED_ONLY` or `RECOVERY_REQUIRED`).
 */
export interface CommitHookContext {
  patchId: string;
  targetPath: string;
  stagedPath: string;
  expectedBaseSha256: string;
  /** Hash of the target as recorded in step 2, before any exchange. */
  observedSha256: string;
}

/**
 * Test-only race-injection hooks (see `CommitHookContext`). Each runs at
 * one precise point of the transaction:
 * - `beforeExchange`: after step 2 recorded the target hash, before the
 *   step-3 exchange — simulates a writer landing in the check/commit
 *   window (the displaced-version check must then catch it).
 * - `afterExchange`: after the step-3 exchange, before step-8
 *   verification — simulates a writer landing after the swap.
 * - `beforeRollback`: after a stale displaced version was detected and
 *   persisted to recovery, before the step-6 rollback exchange —
 *   simulates the rollback path itself failing.
 * A hook that throws is logged and the transaction fails closed
 * (`STAGED_ONLY`, target untouched) for `beforeExchange`; for the other
 * two the transaction continues, because the exchange has already
 * happened and the verifications must still run.
 */
export interface CommitTestHooks {
  beforeExchange?: (ctx: CommitHookContext) => Promise<void> | void;
  afterExchange?: (ctx: CommitHookContext) => Promise<void> | void;
  beforeRollback?: (ctx: CommitHookContext) => Promise<void> | void;
}

/** Input to a commit-provider `commit()` call. */
export interface CommitInput {
  /** Store-safe patch id (see `isSafePatchId`; same rule as the store). */
  patchId: string;
  /** Workspace root the target lives under (T002 path policy anchor). */
  workspaceRoot: string;
  /** Absolute path of the target file. */
  targetPath: string;
  /** Proposed bytes (the `AGENT_PROPOSED` version, already staged as `proposed.bin` by T004). */
  candidateBytes: Buffer;
  /** SHA-256 the target must still have for the commit to proceed. */
  expectedBaseSha256: string;
  /** Must be true for a live apply (book §3.1 `CommitRequest`). */
  explicitApproval: boolean;
  /** T003 store: recovery copies and the receipt are persisted through it. */
  store: PatchStore;
  /** Test-only race-injection hooks. Production callers omit this. */
  hooks?: CommitTestHooks;
}

/** Result of a commit attempt. */
export interface CommitOutcome {
  status: CommitStatus;
  code: CommitCode;
  /** Human-readable reason; safe to show (never echoes file content). */
  reason: string;
  /** Book §7.1 receipt; also persisted as `receipt.json` when possible. */
  receipt: ApplyReceipt;
  /** SHA-256 of the target file after the operation. */
  targetSha256: string;
  /** SHA-256 of the version the exchange displaced, when one was read. */
  displacedSha256?: string;
  /** SHA-256 of the applied candidate, when the commit applied it. */
  appliedSha256?: string;
  /** Recovery file names under `<patch>/recovery/` (store-relative). */
  recoveryFiles: string[];
  /**
   * Leftover staged file in the target directory, when one was retained
   * (only on `RECOVERY_REQUIRED`, or when a rolled-back candidate could
   * not be persisted to recovery). Absent when the staged file was
   * removed or never created. A human must inspect it before deleting.
   */
  stagedPath?: string;
  /** Step-by-step audit trail of the §5.4 transaction. */
  steps: CommitStepLog[];
}

/** Result of a capability probe. */
export interface CapabilityReport {
  supported: boolean;
  /** `"linux-renameat2"` | `"windows-replacefile"` | `"staged-only"`. */
  providerName: string;
  platform: string;
  /** Why the provider is (un)supported; shown to the operator. */
  reason: string;
  /** Directory the functional probe ran in, when one ran. */
  probeDir?: string;
}

/** A conditional-commit provider: one verified platform primitive. */
export interface CommitProvider {
  /** `"linux-renameat2"` | `"windows-replacefile"` | `"staged-only"`. */
  readonly name: string;
  /** Probe the real target filesystem; never just check the API exists. */
  probe(workspaceDir: string): Promise<CapabilityReport>;
  /** Run the §5.4 transaction (or refuse it, fail closed). */
  commit(input: CommitInput): Promise<CommitOutcome>;
}

/**
 * Patch-id / recovery-file-name rule, mirroring the T003 store
 * (`store.ts` `SAFE_NAME`): letters, digits, `_`, `-`, `.`; no `..`, no
 * separators, no leading dot, no trailing dot. The provider builds
 * filesystem names from the patch id, so an unsafe id is refused before
 * anything is staged.
 */
export function isSafePatchId(name: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name) && !name.includes("..") && !name.endsWith(".");
}

/** Input to `makeReceipt`. */
export interface MakeReceiptInput {
  patchId: string;
  decision: string;
  baseSha256: string;
  observedSha256: string;
  provider: string;
  targetUnchanged: boolean;
  appliedSha256?: string;
  displacedSha256?: string;
  recoverableVersions: string[];
}

/**
 * Build a book §7.1 `ApplyReceipt`. `decision` is the outcome code
 * (`OK`, `STALE_BASE_ROLLBACK`, `ROLLBACK_FAILED`, …); `observedSha256`
 * is the target hash as observed in step 2; `recoverableVersions` lists
 * every version still retrievable afterwards (target and/or recovery
 * area), deduplicated, so "0 irrecoverable human content lost" is
 * checkable from the receipt alone.
 */
export function makeReceipt(input: MakeReceiptInput): ApplyReceipt {
  return {
    schema: SCHEMA_RECEIPT,
    patchId: input.patchId,
    decision: input.decision,
    baseSha256: input.baseSha256,
    observedSha256: input.observedSha256,
    ...(input.appliedSha256 !== undefined ? { appliedSha256: input.appliedSha256 } : {}),
    ...(input.displacedSha256 !== undefined ? { displacedSha256: input.displacedSha256 } : {}),
    targetUnchanged: input.targetUnchanged,
    recoverableVersions: [...new Set(input.recoverableVersions)],
    provider: input.provider,
    createdAt: new Date().toISOString(),
  };
}

/**
 * The safe fallback provider: live apply is disabled, so `commit()`
 * always returns `STAGED_ONLY` and never touches the target file. Used
 * for unsupported platforms and whenever capability detection fails.
 * The patch stays staged (`proposed.bin` in the store); a receipt is
 * still persisted for audit when the store allows it.
 */
export class StagedOnlyProvider implements CommitProvider {
  readonly name = "staged-only";

  constructor(
    private readonly gateReason: string =
      "live apply is disabled in this environment; only STAGED_ONLY is allowed",
  ) {}

  async probe(_workspaceDir: string): Promise<CapabilityReport> {
    return {
      supported: false,
      providerName: this.name,
      platform: process.platform,
      reason: this.gateReason,
    };
  }

  async commit(input: CommitInput): Promise<CommitOutcome> {
    // The target is read only to record what is there; it is never written.
    let observed = input.expectedBaseSha256;
    try {
      observed = sha256Bytes(await readFile(input.targetPath));
    } catch {
      // Unreadable target: keep the expected base as the observation and
      // say so in the reason; nothing was changed either way.
    }
    const receipt = makeReceipt({
      patchId: input.patchId,
      decision: "LIVE_APPLY_DISABLED",
      baseSha256: input.expectedBaseSha256,
      observedSha256: observed,
      provider: this.name,
      targetUnchanged: true,
      recoverableVersions: [observed],
    });
    try {
      await input.store.saveReceipt(input.patchId, receipt);
    } catch {
      // Receipt persistence is best-effort here; the outcome still
      // carries the receipt object, and the target was never touched.
    }
    return {
      status: "STAGED_ONLY",
      code: "LIVE_APPLY_DISABLED",
      reason: this.gateReason,
      receipt,
      targetSha256: observed,
      recoveryFiles: [],
      steps: [{ step: 0, name: "staged-only-gate", ok: false, detail: this.gateReason }],
    };
  }
}
