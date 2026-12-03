/**
 * P037 PatchRace — Windows commit provider: capability gate only (T006).
 *
 * Source of truth:
 * - `evidence/T001_COMMIT_PROVIDER.md` (Windows `ReplaceFileW`:
 *   NOT_TESTED — this environment has no Windows host, so the API was
 *   never exercised here, and no claim about it is made)
 * - `01_spec/PROJECT_BOOK.md` §5.4 (Windows: use `ReplaceFileW` with a
 *   unique backup path and verify the backup contents and API status),
 *   §13.2 (unverified filesystem -> fail closed), §14 (an untested
 *   platform must be labelled as such at release)
 * - Task card P037-T006: "本环境无 Windows，不可实测，不得伪装可用"
 *
 * This provider NEVER performs a live apply. `probe()` always reports
 * unsupported and `commit()` always returns `STAGED_ONLY` with code
 * `WINDOWS_NOT_VERIFIED`; it calls no native API, writes no file, and
 * never touches the target (it only reads the target to record its hash
 * for the receipt).
 *
 * Enabling live apply on Windows requires, in order:
 * 1. A native helper (`native/windows/replace.c`, which does not exist
 *    yet) that calls `ReplaceFileW` with a caller-supplied backup path.
 * 2. A T001-style probe run on a real Windows host proving replace,
 *    backup-content verification, and rollback on the target filesystem.
 * 3. This file updated to call the verified helper — and to keep failing
 *    closed (`STAGED_ONLY`) whenever that helper is absent or unproven.
 *
 * Do NOT add an untested `ReplaceFileW` call path to "complete" this
 * file. An untested call path is worse than an explicit gate: it would
 * let a commit claim a guarantee nobody has measured.
 */

import { readFile } from "node:fs/promises";
import { sha256Bytes } from "../core/hash.js";
import {
  makeReceipt,
  type CapabilityReport,
  type CommitInput,
  type CommitOutcome,
  type CommitProvider,
} from "./provider.js";

export class WindowsCommitProvider implements CommitProvider {
  readonly name = "windows-replacefile";

  constructor(
    private readonly gateReason: string =
      "ReplaceFileW has not been verified on a real Windows host in this environment; live apply is disabled until a Windows run verifies it",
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
    // Read-only observation for the receipt; the target is never written.
    let observed = input.expectedBaseSha256;
    try {
      observed = sha256Bytes(await readFile(input.targetPath));
    } catch {
      // Unreadable target: keep the expected base as the observation and
      // say so in the reason; nothing was changed either way.
    }
    const receipt = makeReceipt({
      patchId: input.patchId,
      decision: "WINDOWS_NOT_VERIFIED",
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
      code: "WINDOWS_NOT_VERIFIED",
      reason: this.gateReason,
      receipt,
      targetSha256: observed,
      recoveryFiles: [],
      steps: [{ step: 0, name: "windows-gate", ok: false, detail: this.gateReason }],
    };
  }
}
