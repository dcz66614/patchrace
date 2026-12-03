/**
 * P037 PatchRace — Linux commit provider (T006).
 *
 * Source of truth:
 * - `01_spec/PROJECT_BOOK.md` §5.4 (the 8-step conditional-commit
 *   transaction, implemented here step for step; plain
 *   `hash -> fs.writeFile` is forbidden)
 * - `evidence/T001_COMMIT_PROVIDER.md` (T001: `renameat2(RENAME_EXCHANGE)`
 *   PASS on this VM's overlayfs; the native helper is
 *   `native/linux/exchange.c`, reused as-is — this module builds it on
 *   demand with the same `cc` command and never re-implements the syscall)
 * - `evidence/T001_COMMIT_PROVIDER.md` T4b (mandatory guard: before any
 *   exchange, `stat` both peers and require both to be regular files in
 *   the same directory — a bare exchange of a file with an empty directory
 *   SUCCEEDS on this kernel, so the guard is the only protection)
 * - Frozen T002 (`path-policy.ts`): `validateTargetFile` for the target,
 *   `validateExchangePeers` for every exchange call (first swap and
 *   rollback alike)
 * - Frozen T003 (`store.ts`): displaced / candidate versions are
 *   persisted through `saveRecovery` (hash-verified writes) and the
 *   receipt through `saveReceipt`; recovery material is never deleted by
 *   this module except the staged scratch file, and only after its
 *   content is verified in recovery
 *
 * Transaction (book §5.4), with the two fail-closed additions this
 * module makes explicit:
 * 1. Stage the full candidate in the target's own directory and flush
 *    (fsync the candidate file, read it back and re-hash it, fsync the
 *    directory). A staged candidate whose on-disk bytes do not hash to
 *    the proposed hash is refused before any exchange.
 * 2. Record the target's identity (device/inode) and hash. If the
 *    observed hash already differs from the expected base, refuse
 *    (`STALE_BASE_PRECHECK`) — the CHECK phase should have caught this,
 *    but the provider is the last line of defence for the check/commit
 *    window, and it must never exchange on a stale observation.
 * 3. T4b guard, then one atomic `renameat2(RENAME_EXCHANGE)` of target
 *    and staged candidate. The displaced (old target) version now sits
 *    at the staged path; nothing has been overwritten.
 * 4. Read the displaced version and hash it. Then IMMEDIATELY persist a
 *    verified copy to `<patch>/recovery/displaced-<hash16>.bin` — before
 *    any rollback is attempted — so the displaced version survives even
 *    if the rollback exchange itself fails or the staged file is later
 *    removed by an external actor.
 * 5. Displaced == BASE: the exchange was clean; continue to step 8.
 * 6. Displaced != BASE: a writer landed in the window. Roll back with
 *    one guarded exchange (target <-> staged), verify the restored
 *    target hashes to the displaced version, persist the agent candidate
 *    to recovery, and return `STAGED_ONLY` — the target is byte-for-byte
 *    the user's version again.
 * 7. Rollback failure: `RECOVERY_REQUIRED`. Retain every existing file
 *    (target, staged path, recovery copies), clean up nothing, and never
 *    retry the exchange — a second swap attempt could destroy the one
 *    remaining copy of a version.
 * 8. Post-commit verification: re-read the target (it must hash to the
 *    applied candidate) and the recovery copy (it must hash to the
 *    displaced base). Only then remove the staged scratch file and
 *    return `APPLIED` with the receipt. If the target no longer matches
 *    — an external write landed after the exchange — do NOT roll back:
 *    that would destroy the newer version. Return `RECOVERY_REQUIRED`
 *    with all versions retained instead (book §3.3).
 */

import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { open, readFile, rm, stat } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { sha256Bytes, sha256Equal } from "../core/hash.js";
import { validateExchangePeers, validateTargetFile } from "../core/path-policy.js";
import { MAX_FILE_BYTES } from "../core/types.js";
import {
  isSafePatchId,
  makeReceipt,
  type CapabilityReport,
  type CommitCode,
  type CommitHookContext,
  type CommitInput,
  type CommitOutcome,
  type CommitProvider,
  type CommitStatus,
  type CommitStepLog,
} from "./provider.js";

/**
 * Directory holding `exchange.c` / the built `exchange` helper.
 *
 * The module runs from two layouts: `src/commit/` (vitest / typecheck)
 * and `dist/src/commit/` (compiled `npm run build` output, used by the
 * repro script). Both are resolved by probing for the directory that
 * actually contains `exchange.c`, so the helper is found in either case.
 */
function resolveNativeDir(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  for (const candidate of [
    resolve(here, "..", "..", "native", "linux"), // src/commit -> repo root
    resolve(here, "..", "..", "..", "native", "linux"), // dist/src/commit -> repo root
  ]) {
    if (existsSync(join(candidate, "exchange.c"))) return candidate;
  }
  return resolve(here, "..", "..", "native", "linux");
}

const NATIVE_DIR = resolveNativeDir();
const EXCHANGE_SRC = join(NATIVE_DIR, "exchange.c");
const EXCHANGE_BIN = join(NATIVE_DIR, "exchange");

/** Absolute path of the exchange helper binary (built or not). */
export function exchangeBinaryPath(): string {
  return EXCHANGE_BIN;
}

/**
 * Build the T001 exchange helper if it is missing or older than its
 * source, with the exact command from `native/linux/README.md`
 * (`cc -O2 -Wall -Wextra -o exchange exchange.c`). Returns the binary
 * path, or `null` when it cannot be built (no compiler, missing source).
 * The binary is a build artifact, never committed (see `.gitignore`).
 */
export function ensureExchangeBinary(): string | null {
  try {
    if (existsSync(EXCHANGE_BIN) && existsSync(EXCHANGE_SRC)) {
      if (statSync(EXCHANGE_BIN).mtimeMs >= statSync(EXCHANGE_SRC).mtimeMs) {
        return EXCHANGE_BIN;
      }
    }
  } catch {
    // Fall through to a rebuild attempt.
  }
  if (!existsSync(EXCHANGE_SRC)) return null;
  const build: SpawnSyncReturns<string> = spawnSync(
    "cc",
    ["-O2", "-Wall", "-Wextra", "-o", EXCHANGE_BIN, EXCHANGE_SRC],
    { encoding: "utf8", timeout: 60_000 },
  );
  if (build.status !== 0 || !existsSync(EXCHANGE_BIN)) return null;
  return EXCHANGE_BIN;
}

/** Result of one `exchange` helper invocation. */
export interface ExchangeResult {
  ok: boolean;
  stdout: string;
  stderr: string;
  /** Parsed errno from `EXCHANGE_FAIL errno=<n> (...)`, when present. */
  errno?: number;
}

/**
 * Run the T001 helper once: `exchange <pathA> <pathB>`. Exit 0 +
 * `EXCHANGE_OK` is the only success; anything else is a failure with
 * the helper's stderr preserved for the audit log.
 */
export function runExchange(binary: string, pathA: string, pathB: string): ExchangeResult {
  let result: SpawnSyncReturns<string>;
  try {
    result = spawnSync(binary, [pathA, pathB], { encoding: "utf8", timeout: 30_000 });
  } catch (err) {
    return { ok: false, stdout: "", stderr: `failed to spawn exchange helper: ${(err as Error).message}` };
  }
  if (result.error !== undefined) {
    return { ok: false, stdout: "", stderr: `failed to spawn exchange helper: ${result.error.message}` };
  }
  if (result.status === 0) {
    return { ok: true, stdout: result.stdout ?? "", stderr: "" };
  }
  const stderr = (result.stderr ?? "").trim();
  const match = /errno=(\d+)/.exec(stderr);
  return {
    ok: false,
    stdout: result.stdout ?? "",
    stderr,
    ...(match?.[1] !== undefined ? { errno: Number(match[1]) } : {}),
  };
}

/** Outcome of a guarded exchange (guard refusal vs syscall failure). */
interface GuardedExchange {
  ok: boolean;
  code?: "GUARD_REFUSE" | "EXCHANGE_FAILED";
  reason: string;
}

/**
 * One guarded atomic exchange: T4b guard first (`validateExchangePeers`
 * — both peers must be regular files in the same directory, no symlinks,
 * no hardlinks), and only then the syscall. A guard refusal never
 * reaches the syscall. Used for the step-3 swap and the step-6 rollback
 * alike, because a peer can change between the two calls.
 */
async function guardedExchange(binary: string, pathA: string, pathB: string): Promise<GuardedExchange> {
  const guard = await validateExchangePeers(pathA, pathB);
  if (!guard.ok) {
    return {
      ok: false,
      code: "GUARD_REFUSE",
      reason: `exchange guard refused (${guard.code}): ${guard.reason}; syscall not called`,
    };
  }
  const run = runExchange(binary, pathA, pathB);
  if (!run.ok) {
    return {
      ok: false,
      code: "EXCHANGE_FAILED",
      reason: `exchange failed${run.errno !== undefined ? ` (errno=${run.errno})` : ""}: ${run.stderr}`,
    };
  }
  return { ok: true, reason: `EXCHANGE_OK ${pathA} <-> ${pathB}` };
}

/** fsync an openable file path (opened read-only; content already written and closed). */
async function fsyncFile(path: string): Promise<void> {
  const handle = await open(path, "r");
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

/** fsync a directory (opened read-only; the standard Linux pattern for dir fsync). */
async function fsyncDir(path: string): Promise<void> {
  const handle = await open(path, "r");
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

/** Validate a candidate buffer the way T005 validates merge inputs: raw bytes, size limit, no NUL, valid UTF-8. */
function validateCandidate(bytes: unknown): string | null {
  if (!Buffer.isBuffer(bytes)) return "candidate is not a byte buffer";
  if (bytes.length > MAX_FILE_BYTES) {
    return `candidate is ${bytes.length} bytes, over the v1.0 limit of ${MAX_FILE_BYTES} bytes`;
  }
  if (bytes.includes(0)) return "candidate contains NUL bytes; binary files are not supported";
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return "candidate is not valid UTF-8 text";
  }
  return null;
}

export class LinuxCommitProvider implements CommitProvider {
  readonly name = "linux-renameat2";

  async probe(workspaceDir: string): Promise<CapabilityReport> {
    // The functional probe lives in capability.ts (it needs a workspace
    // directory to create its test files in); this is the same check, so
    // the two can never drift apart.
    const { detectLinuxCapability } = await import("./capability.js");
    return detectLinuxCapability(workspaceDir);
  }

  async commit(input: CommitInput): Promise<CommitOutcome> {
    const steps: CommitStepLog[] = [];
    const log = (step: number, name: string, ok: boolean, detail: string): void => {
      steps.push({ step, name, ok, detail });
    };
    const patchId = input.patchId;
    const providerName = this.name;
    const recoverable: string[] = [];
    let observedSha256 = input.expectedBaseSha256;
    let displacedSha256: string | undefined;
    let appliedSha256: string | undefined;
    let stagedPath: string | undefined;

    const targetHashNow = async (): Promise<string | null> => {
      try {
        return sha256Bytes(await readFile(canonicalTarget));
      } catch {
        return null;
      }
    };

    // `canonicalTarget` is set once the path policy has accepted the
    // target; until then it is the caller-supplied path, resolved.
    let canonicalTarget = resolve(input.targetPath);

    /**
     * Finish an outcome. When `keepStaged` is false, a leftover staged
     * scratch file is removed here (central cleanup, so no path can leak
     * one); when true it is retained and reported in `stagedPath` — only
     * `RECOVERY_REQUIRED` paths and the rolled-back-but-unpersisted
     * candidate case keep it. The receipt is persisted best-effort: a
     * store failure is logged in the steps but never changes the status
     * (the receipt object is still returned in the outcome).
     */
    const finish = async (
      status: CommitStatus,
      code: CommitCode,
      reason: string,
      targetSha256: string,
      targetUnchanged: boolean,
      keepStaged: boolean,
    ): Promise<CommitOutcome> => {
      if (!keepStaged && stagedPath !== undefined) {
        try {
          await rm(stagedPath, { force: true });
          stagedPath = undefined;
        } catch {
          // Removal failed — e.g. the staged path is now a directory an
          // external actor created (`rm` without `recursive` refuses
          // directories, and this module never deletes one recursively):
          // keep reporting the path so a human can inspect it instead of
          // silently dropping the pointer to a leftover.
        }
      }
      if (keepStaged && stagedPath !== undefined && !existsSync(stagedPath)) {
        // The staged file is gone (an external actor removed it); do not
        // report a path that does not exist.
        stagedPath = undefined;
      }
      let recoveryFiles: string[] = [];
      try {
        recoveryFiles = await input.store.listRecovery(patchId);
      } catch {
        recoveryFiles = [];
      }
      const receipt = makeReceipt({
        patchId,
        decision: code,
        baseSha256: input.expectedBaseSha256,
        observedSha256,
        provider: providerName,
        targetUnchanged,
        ...(appliedSha256 !== undefined ? { appliedSha256 } : {}),
        ...(displacedSha256 !== undefined ? { displacedSha256 } : {}),
        recoverableVersions: recoverable,
      });
      try {
        await input.store.saveReceipt(patchId, receipt);
      } catch (err) {
        log(8, "save-receipt", false, `receipt could not be persisted: ${(err as Error).message}`);
      }
      return {
        status,
        code,
        reason,
        receipt,
        targetSha256,
        ...(displacedSha256 !== undefined ? { displacedSha256 } : {}),
        ...(appliedSha256 !== undefined ? { appliedSha256 } : {}),
        recoveryFiles,
        ...(stagedPath !== undefined ? { stagedPath } : {}),
        steps,
      };
    };

    // ---- Step 0 (preflight): approval, input shape, capability. ----
    if (input.explicitApproval !== true) {
      log(0, "approval", false, "explicitApproval is false; live apply requires explicit approval");
      const now = await targetHashNow();
      return finish(
        "STAGED_ONLY",
        "APPROVAL_REQUIRED",
        "live apply requires explicitApproval=true; patch stays staged, target untouched",
        now ?? observedSha256,
        true,
        false,
      );
    }
    if (!isSafePatchId(patchId)) {
      log(0, "patch-id", false, `patch id "${patchId}" is not store-safe`);
      const now = await targetHashNow();
      return finish(
        "UNSUPPORTED",
        "INVALID_INPUT",
        `patch id "${patchId}" is not allowed (letters, digits, "_", "-", "." only; no "..")`,
        now ?? observedSha256,
        true,
        false,
      );
    }
    const candidateProblem = validateCandidate(input.candidateBytes);
    if (candidateProblem !== null) {
      log(0, "candidate", false, candidateProblem);
      const now = await targetHashNow();
      return finish("UNSUPPORTED", "INVALID_INPUT", `candidate rejected: ${candidateProblem}`, now ?? observedSha256, true, false);
    }
    const binary = ensureExchangeBinary();
    if (binary === null) {
      log(0, "capability", false, "exchange helper could not be built or found; live apply disabled");
      const now = await targetHashNow();
      return finish(
        "STAGED_ONLY",
        "LIVE_APPLY_DISABLED",
        "linux exchange helper (native/linux/exchange) is unavailable; live apply disabled, patch stays staged",
        now ?? observedSha256,
        true,
        false,
      );
    }
    log(0, "capability", true, `exchange helper ready at ${binary}`);

    // ---- Step 0 (path policy): the target must be a regular file. ----
    const rel = relative(resolve(input.workspaceRoot), canonicalTarget);
    const validated = await validateTargetFile(input.workspaceRoot, rel);
    if (!validated.ok) {
      log(0, "path-policy", false, `${validated.code}: ${validated.reason}`);
      const now = await targetHashNow();
      return finish(
        "UNSUPPORTED",
        "GUARD_REFUSE",
        `target rejected by path policy (${validated.code}): ${validated.reason}`,
        now ?? observedSha256,
        true,
        false,
      );
    }
    canonicalTarget = validated.absolutePath;
    log(0, "path-policy", true, `target is a regular file (${validated.sizeBytes} bytes, nlink ${validated.hardlinkCount})`);

    const dir = dirname(canonicalTarget);
    const hookCtx = (): CommitHookContext => ({
      patchId,
      targetPath: canonicalTarget,
      // `stagedPath` is set after staging; hooks run after that point.
      stagedPath: stagedPath as string,
      expectedBaseSha256: input.expectedBaseSha256,
      observedSha256,
    });

    // ---- Step 1: stage the full candidate in the target directory and flush. ----
    const stagedName = `.patchrace-candidate-${patchId}-${randomBytes(8).toString("hex")}`;
    stagedPath = join(dir, stagedName);
    const candidateHash = sha256Bytes(input.candidateBytes);
    try {
      const handle = await open(stagedPath, "wx", 0o600);
      try {
        await handle.writeFile(input.candidateBytes);
        await handle.sync();
      } finally {
        await handle.close();
      }
      // Read back and re-hash: the staged bytes on disk must be the
      // candidate, exactly (same rule as the T003 store's verified write).
      const stagedOnDisk = sha256Bytes(await readFile(stagedPath));
      if (!sha256Equal(stagedOnDisk, candidateHash)) {
        throw new Error(
          `staged candidate hash mismatch after write (disk ${stagedOnDisk.slice(0, 16)}… != candidate ${candidateHash.slice(0, 16)}…)`,
        );
      }
      await fsyncDir(dir);
    } catch (err) {
      log(1, "stage-candidate", false, `cannot stage candidate: ${(err as Error).message}`);
      return finish(
        "STAGED_ONLY",
        "STAGE_FAILED",
        `could not stage the candidate in the target directory: ${(err as Error).message}; target untouched`,
        observedSha256,
        true,
        false,
      );
    }
    log(1, "stage-candidate", true, `candidate staged at ${stagedName}, sha256 ${candidateHash.slice(0, 16)}…, fsynced file + directory`);

    // ---- Step 2: record current path identity and hash. ----
    let observedBytes: Buffer;
    try {
      observedBytes = await readFile(canonicalTarget);
    } catch (err) {
      log(2, "record-current", false, `cannot read target: ${(err as Error).message}`);
      return finish(
        "STAGED_ONLY",
        "IO_ERROR",
        `cannot read target to record its current hash: ${(err as Error).message}; target untouched`,
        observedSha256,
        true,
        false,
      );
    }
    observedSha256 = sha256Bytes(observedBytes);
    recoverable.push(observedSha256);
    let identityDetail = "";
    try {
      const st = await stat(canonicalTarget, { bigint: true });
      identityDetail = `dev=${st.dev} ino=${st.ino} size=${st.size}`;
    } catch {
      identityDetail = "identity stat unavailable";
    }
    log(2, "record-current", true, `target ${identityDetail} sha256 ${observedSha256.slice(0, 16)}…`);
    if (!sha256Equal(observedSha256, input.expectedBaseSha256)) {
      log(2, "record-current", false, `observed ${observedSha256.slice(0, 16)}… != expected base ${input.expectedBaseSha256.slice(0, 16)}…; refusing before any exchange`);
      return finish(
        "STAGED_ONLY",
        "STALE_BASE_PRECHECK",
        "target changed before commit (observed hash != expected base); stale base refused, target untouched",
        observedSha256,
        true,
        false,
      );
    }

    // Test-only hook: a writer landing between the step-2 record and the
    // step-3 exchange. A throwing hook fails closed before the exchange.
    if (input.hooks?.beforeExchange !== undefined) {
      try {
        await input.hooks.beforeExchange(hookCtx());
      } catch (err) {
        log(2, "before-exchange-hook", false, `hook failed: ${(err as Error).message}; refusing before any exchange`);
        return finish(
          "STAGED_ONLY",
          "IO_ERROR",
          `beforeExchange hook failed: ${(err as Error).message}; target untouched`,
          observedSha256,
          true,
          false,
        );
      }
    }

    // ---- Step 3: guarded atomic exchange, displaced version retained. ----
    const swap = await guardedExchange(binary, canonicalTarget, stagedPath);
    if (!swap.ok) {
      log(3, "exchange", false, swap.reason);
      const now = await targetHashNow();
      return finish(
        "STAGED_ONLY",
        swap.code ?? "EXCHANGE_FAILED",
        swap.reason,
        now ?? observedSha256,
        true,
        false,
      );
    }
    log(3, "exchange", true, swap.reason);
    await fsyncDir(dir).catch(() => {
      log(3, "exchange-fsync", false, "directory fsync after exchange failed (best effort; the swap itself succeeded)");
    });

    // ---- Step 4: read the displaced version, hash it, persist it to recovery FIRST. ----
    let displacedBytes: Buffer;
    try {
      displacedBytes = await readFile(stagedPath);
    } catch (err) {
      log(4, "read-displaced", false, `cannot read displaced version at staged path: ${(err as Error).message}`);
      // The exchange already happened and the displaced version cannot be
      // proven. Attempt one guarded rollback, but the status stays
      // RECOVERY_REQUIRED either way — the restore cannot be verified.
      const rb = await guardedExchange(binary, canonicalTarget, stagedPath);
      log(7, "rollback-attempt", rb.ok, rb.ok ? "rollback exchange succeeded (restore unverified)" : `rollback exchange failed: ${rb.reason}`);
      const now = await targetHashNow();
      if (now !== null) recoverable.push(now);
      return finish(
        "RECOVERY_REQUIRED",
        "DISPLACED_UNREADABLE",
        `displaced version could not be read back after the exchange (${(err as Error).message}); all existing files retained, no further writes attempted`,
        now ?? observedSha256,
        false,
        true,
      );
    }
    displacedSha256 = sha256Bytes(displacedBytes);
    log(4, "read-displaced", true, `displaced sha256 ${displacedSha256.slice(0, 16)}…`);
    recoverable.push(displacedSha256);
    const displacedName = `displaced-${displacedSha256.slice(0, 16)}.bin`;
    try {
      await input.store.saveRecovery(patchId, displacedName, displacedBytes);
    } catch (err) {
      log(4, "persist-displaced", false, `cannot persist displaced version to recovery: ${(err as Error).message}`);
      // The displaced bytes still exist at the staged path. Try one
      // guarded rollback so the target is restored; if that succeeds and
      // verifies, the outcome is STAGED_ONLY with the candidate retained
      // at the staged path. If it fails, RECOVERY_REQUIRED.
      const rb = await guardedExchange(binary, canonicalTarget, stagedPath);
      if (!rb.ok) {
        log(6, "rollback", false, rb.reason);
        const now = await targetHashNow();
        if (now !== null) recoverable.push(now);
        return finish(
          "RECOVERY_REQUIRED",
          "ROLLBACK_FAILED",
          `recovery persist failed and the rollback exchange also failed (${rb.reason}); all existing files retained, no cleanup, no retry`,
          now ?? observedSha256,
          false,
          true,
        );
      }
      const restored = await targetHashNow();
      if (restored !== displacedSha256) {
        log(6, "rollback-verify", false, `target after rollback hashes ${restored} != displaced ${displacedSha256}; restore unproven`);
        return finish(
          "RECOVERY_REQUIRED",
          "ROLLBACK_FAILED",
          "rollback exchange returned success but the restored target hash does not match the displaced version; all files retained",
          restored ?? observedSha256,
          false,
          true,
        );
      }
      log(6, "rollback", true, "target restored to the displaced version after recovery-persist failure");
      recoverable.push(candidateHash);
      return finish(
        "STAGED_ONLY",
        "RECOVERY_PERSIST_FAILED",
        "displaced version could not be persisted to recovery, so the commit was rolled back; agent candidate retained at the staged path, target restored",
        restored,
        true,
        true,
      );
    }
    log(4, "persist-displaced", true, `displaced version persisted to recovery/${displacedName} (hash-verified by the store)`);

    // Test-only hook: a writer landing after the exchange, before step-8
    // verification. A throwing hook is logged and ignored — the exchange
    // has happened, so the verifications must still run.
    if (input.hooks?.afterExchange !== undefined) {
      try {
        await input.hooks.afterExchange(hookCtx());
      } catch (err) {
        log(4, "after-exchange-hook", false, `hook failed (ignored, verification proceeds): ${(err as Error).message}`);
      }
    }

    // ---- Steps 5–6: displaced == BASE -> success path; else roll back. ----
    if (!sha256Equal(displacedSha256, input.expectedBaseSha256)) {
      log(5, "displaced-check", false, `displaced ${displacedSha256.slice(0, 16)}… != expected base ${input.expectedBaseSha256.slice(0, 16)}…; a writer landed in the window — rolling back`);
      // Test-only hook: break the rollback path itself (e.g. remove the
      // staged file). The displaced version is already safe in recovery.
      if (input.hooks?.beforeRollback !== undefined) {
        try {
          await input.hooks.beforeRollback(hookCtx());
        } catch (err) {
          log(6, "before-rollback-hook", false, `hook failed (ignored, rollback proceeds): ${(err as Error).message}`);
        }
      }
      const rb = await guardedExchange(binary, canonicalTarget, stagedPath);
      if (!rb.ok) {
        log(6, "rollback", false, rb.reason);
        const now = await targetHashNow();
        if (now !== null) recoverable.push(now);
        return finish(
          "RECOVERY_REQUIRED",
          "ROLLBACK_FAILED",
          `stale displaced version detected, but the rollback exchange failed (${rb.reason}); all existing files retained, no cleanup, no retry`,
          now ?? observedSha256,
          false,
          true,
        );
      }
      const restored = await targetHashNow();
      if (restored !== displacedSha256) {
        log(6, "rollback-verify", false, `target after rollback hashes ${restored} != displaced ${displacedSha256}; restore unproven`);
        return finish(
          "RECOVERY_REQUIRED",
          "ROLLBACK_FAILED",
          "rollback exchange returned success but the restored target hash does not match the displaced version; all files retained",
          restored ?? observedSha256,
          false,
          true,
        );
      }
      log(6, "rollback", true, "target restored to the displaced user version");
      // Preserve the agent candidate (now back at the staged path) in
      // recovery. If that fails, the staged file itself is retained.
      const candidateName = `candidate-${candidateHash.slice(0, 16)}.bin`;
      let candidatePreserved = false;
      try {
        const candBytes = await readFile(stagedPath);
        if (sha256Equal(sha256Bytes(candBytes), candidateHash)) {
          await input.store.saveRecovery(patchId, candidateName, candBytes);
          candidatePreserved = true;
          log(6, "preserve-candidate", true, `agent candidate persisted to recovery/${candidateName}`);
        } else {
          log(6, "preserve-candidate", false, "staged candidate hash changed; refusing to persist a corrupt copy");
        }
      } catch (err) {
        log(6, "preserve-candidate", false, `cannot persist agent candidate: ${(err as Error).message}`);
      }
      recoverable.push(candidateHash);
      if (candidatePreserved) {
        await rm(stagedPath, { force: true }).catch(() => undefined);
        stagedPath = undefined;
      }
      return finish(
        "STAGED_ONLY",
        "STALE_BASE_ROLLBACK",
        "displaced version was not the expected base; commit rolled back, target restored to the user version, agent candidate retained",
        restored,
        true,
        !candidatePreserved,
      );
    }
    log(5, "displaced-check", true, "displaced version equals the expected base; entering success verification");

    // ---- Step 8: post-commit verification (target + recovery hashes). ----
    appliedSha256 = candidateHash;
    const targetNow = await targetHashNow();
    if (targetNow !== candidateHash) {
      log(8, "post-commit-verify", false, `target now hashes ${targetNow} != applied ${candidateHash.slice(0, 16)}…; an external write landed after the exchange — NOT rolling back, that would destroy the newer version`);
      if (targetNow !== null) recoverable.push(targetNow);
      return finish(
        "RECOVERY_REQUIRED",
        "POST_COMMIT_MISMATCH",
        "target changed after the atomic exchange; the commit itself was valid (displaced == base) but the target no longer holds the applied version — retained as-is for human review, no rollback attempted",
        targetNow ?? observedSha256,
        false,
        true,
      );
    }
    let recoveryHash: string | null = null;
    try {
      recoveryHash = sha256Bytes(await readFile(join(input.store.recoveryDir(patchId), displacedName)));
    } catch {
      recoveryHash = null;
    }
    if (recoveryHash !== displacedSha256) {
      log(8, "post-commit-verify", false, "recovery copy of the displaced version failed hash verification after commit");
      return finish(
        "RECOVERY_REQUIRED",
        "RECOVERY_PERSIST_FAILED",
        "recovery copy of the displaced version failed verification after commit; all files retained",
        targetNow,
        false,
        true,
      );
    }
    log(8, "post-commit-verify", true, `target == applied (${candidateHash.slice(0, 16)}…), recovery copy == displaced base (${displacedSha256.slice(0, 16)}…)`);
    recoverable.push(appliedSha256, displacedSha256);
    // Success: the staged scratch file's content is verified in recovery,
    // so it can go. `finish` removes it (keepStaged=false).
    return finish("APPLIED", "OK", "commit applied and verified: displaced == base, target == applied, recovery copy verified", targetNow, false, false);
  }
}
