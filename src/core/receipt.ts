/**
 * P037 PatchRace — apply receipt construction (T007).
 *
 * Source of truth:
 * - `01_spec/PROJECT_BOOK.md` §7.1 (`ApplyReceipt`, schema
 *   `patchrace.receipt/1`: patchId, decision, baseSha256, observedSha256,
 *   appliedSha256?, displacedSha256?, targetUnchanged,
 *   recoverableVersions, provider, createdAt)
 * - `01_spec/IMPLEMENTATION_PLAN.md` §3.3 (per-patch layout: `receipt.json`
 *   holds the submit/reject receipt) and §5 T007 (CLI flow ends in a
 *   receipt; JSON schema stable)
 * - Frozen T002 types (`types.ts`): `ApplyReceipt`, `SCHEMA_RECEIPT`,
 *   `CheckResult`, `CheckDecision`.
 *
 * Scope: this module builds receipts for the CLI layer (check refusals
 * and other CLI-side decisions). The commit provider (T006, frozen)
 * keeps its own `makeReceipt` in `src/commit/provider.ts` for the §5.4
 * transaction outcomes; the two builders produce the same frozen shape
 * and this module never changes the provider's receipts.
 *
 * `decision` is the outcome code as a plain string (the check decision
 * for check receipts — `READY`, `STALE_BASE`, `STALE_BASE_CLEAN_REBASE`,
 * `STALE_BASE_CONFLICT`, `UNSUPPORTED` — or the provider outcome code
 * for commit receipts). `observedSha256` is the target hash as observed
 * when the decision was made. `recoverableVersions` lists every version
 * still retrievable afterwards (target file and/or recovery area),
 * deduplicated, so "0 irrecoverable human content lost" is checkable
 * from the receipt alone.
 */

import { isSha256Hex } from "./hash.js";
import { SCHEMA_RECEIPT, type ApplyReceipt, type CheckResult } from "./types.js";

/** Input to `buildReceipt`. Mirrors `MakeReceiptInput` in `commit/provider.ts`. */
export interface BuildReceiptInput {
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
 * Build a book §7.1 `ApplyReceipt`.
 *
 * - `schema` is always the frozen `patchrace.receipt/1` literal.
 * - `recoverableVersions` is deduplicated, preserving first-seen order.
 * - `createdAt` is an ISO-8601 timestamp of when the receipt was built.
 * - Optional hash fields are present only when supplied
 *   (`exactOptionalPropertyTypes`).
 */
export function buildReceipt(input: BuildReceiptInput): ApplyReceipt {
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
 * Build the audit receipt for a `check` outcome (plan §3.3: `receipt.json`
 * is the submit/reject receipt). The check itself never writes the target,
 * so `targetUnchanged` comes straight from the `CheckResult`; the observed
 * hash is the current hash when one was read, else the base hash. The
 * recoverable versions are the base, current, and proposed hashes that
 * remain retrievable afterwards (store `base.bin` / `proposed.bin` /
 * `current.bin` and/or the target file).
 *
 * `provider` is `"cli"` here: no commit provider acted during a check.
 * Commit receipts (from `provider.commit`) carry the real provider name.
 */
export function receiptForCheck(
  patchId: string,
  check: CheckResult,
  provider = "cli",
): ApplyReceipt {
  const observedSha256 = check.currentSha256 ?? check.baseSha256;
  const recoverableVersions: string[] = [check.baseSha256];
  if (check.currentSha256 !== undefined) recoverableVersions.push(check.currentSha256);
  if (check.proposedSha256 !== undefined) recoverableVersions.push(check.proposedSha256);
  return buildReceipt({
    patchId,
    decision: check.decision,
    baseSha256: check.baseSha256,
    observedSha256,
    provider,
    targetUnchanged: check.targetUnchanged,
    recoverableVersions,
  });
}

/**
 * Validate a parsed JSON value as an `ApplyReceipt`, fail closed.
 * Checks the schema literal, the required string fields, the optional
 * hash fields (when present they must be lowercase 64-hex SHA-256), and
 * that `recoverableVersions` is an array of SHA-256 digests. A value
 * that fails any check is not a receipt — it is a refusal, never a guess.
 */
export function isValidReceipt(value: unknown): value is ApplyReceipt {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Record<string, unknown>;
  if (v.schema !== SCHEMA_RECEIPT) return false;
  if (typeof v.patchId !== "string" || v.patchId === "") return false;
  if (typeof v.decision !== "string" || v.decision === "") return false;
  if (!isSha256Hex(v.baseSha256)) return false;
  if (!isSha256Hex(v.observedSha256)) return false;
  if (v.appliedSha256 !== undefined && !isSha256Hex(v.appliedSha256)) return false;
  if (v.displacedSha256 !== undefined && !isSha256Hex(v.displacedSha256)) return false;
  if (typeof v.targetUnchanged !== "boolean") return false;
  if (!Array.isArray(v.recoverableVersions)) return false;
  if (!v.recoverableVersions.every((h) => isSha256Hex(h))) return false;
  if (typeof v.provider !== "string" || v.provider === "") return false;
  if (typeof v.createdAt !== "string" || Number.isNaN(Date.parse(v.createdAt))) return false;
  return true;
}
