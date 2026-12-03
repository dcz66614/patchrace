/**
 * P037 PatchRace — commit capability detection (T006).
 *
 * Source of truth:
 * - `01_spec/PROJECT_BOOK.md` §5.4 ("capability detection must be done
 *   on the real target filesystem; merely discovering that the system API
 *   exists does not prove the filesystem supports it. Fail closed when
 *   capability is unknown"), §3.3, §13.2 (unsupported filesystem -> P0,
 *   capability detection, otherwise `STAGED_ONLY`)
 * - `01_spec/IMPLEMENTATION_PLAN.md` §1.2 (S0 hard gate), §5 T006
 * - `evidence/T001_COMMIT_PROVIDER.md` (the T001 probe this reuses: the
 *   same `native/linux/exchange.c` helper, the same swap + rollback +
 *   hash-check sequence, the same fixed synthetic contents; T001 passed
 *   8/8 on this VM's overlayfs, Windows NOT_TESTED)
 *
 * Rules:
 * - Detection is functional, never declarative: on Linux the probe
 *   creates two real files in a temporary directory *inside the given
 *   workspace directory* (so it is the same filesystem the commits will
 *   run on), exchanges them with the real helper, verifies the contents
 *   swapped by SHA-256, exchanges them back, and verifies the restore.
 *   Any failure — missing compiler, helper build failure, exchange
 *   failure, hash mismatch — means `supported: false`.
 * - The probe directory is always removed afterwards (`finally`).
 * - `createCommitProvider` is the only way to obtain a live-apply
 *   provider: an unsupported report yields the `StagedOnlyProvider`
 *   (or the Windows gate provider on win32), never a live provider.
 */

import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { sha256Bytes } from "../core/hash.js";
import { ensureExchangeBinary, LinuxCommitProvider, runExchange } from "./linux.js";
import { StagedOnlyProvider, type CapabilityReport, type CommitProvider } from "./provider.js";
import { WindowsCommitProvider } from "./windows.js";

/** Fixed synthetic probe contents (same values as the T001 probe). */
const PROBE_BASE = Buffer.from("PATCHRACE-CAPABILITY-BASE\n", "utf8");
const PROBE_PROPOSED = Buffer.from("PATCHRACE-CAPABILITY-PROPOSED\n", "utf8");

/**
 * Functional Linux capability probe on the real target filesystem.
 *
 * `workspaceDir` must exist; the probe directory is created inside it so
 * the exchange runs on the same filesystem a commit would use. Steps:
 * write BASE/PROPOSED, exchange, verify the contents swapped by hash,
 * exchange back, verify the restore. Any deviation -> unsupported.
 */
export async function detectLinuxCapability(workspaceDir: string): Promise<CapabilityReport> {
  if (process.platform !== "linux") {
    return {
      supported: false,
      providerName: "linux-renameat2",
      platform: process.platform,
      reason: `platform is ${process.platform}, not linux; the renameat2 provider does not apply`,
    };
  }
  const binary = ensureExchangeBinary();
  if (binary === null) {
    return {
      supported: false,
      providerName: "linux-renameat2",
      platform: "linux",
      reason:
        "exchange helper (native/linux/exchange.c) could not be built with cc; no renameat2 path is available",
    };
  }
  let probeDir: string | undefined;
  try {
    probeDir = await mkdtemp(join(workspaceDir, ".patchrace-probe-"));
    const pathA = join(probeDir, "a.txt");
    const pathB = join(probeDir, "b.txt");
    await writeFile(pathA, PROBE_BASE);
    await writeFile(pathB, PROBE_PROPOSED);
    const baseHash = sha256Bytes(PROBE_BASE);
    const proposedHash = sha256Bytes(PROBE_PROPOSED);

    const first = runExchange(binary, pathA, pathB);
    if (!first.ok) {
      return {
        supported: false,
        providerName: "linux-renameat2",
        platform: "linux",
        reason: `exchange test failed: ${first.stderr}`,
        probeDir,
      };
    }
    if (
      sha256Bytes(await readFile(pathA)) !== proposedHash ||
      sha256Bytes(await readFile(pathB)) !== baseHash
    ) {
      return {
        supported: false,
        providerName: "linux-renameat2",
        platform: "linux",
        reason: "exchange test: contents did not swap as expected (hash mismatch after exchange)",
        probeDir,
      };
    }
    const back = runExchange(binary, pathA, pathB);
    if (!back.ok) {
      return {
        supported: false,
        providerName: "linux-renameat2",
        platform: "linux",
        reason: `rollback exchange test failed: ${back.stderr}`,
        probeDir,
      };
    }
    if (
      sha256Bytes(await readFile(pathA)) !== baseHash ||
      sha256Bytes(await readFile(pathB)) !== proposedHash
    ) {
      return {
        supported: false,
        providerName: "linux-renameat2",
        platform: "linux",
        reason: "rollback exchange test: contents did not restore as expected (hash mismatch after rollback)",
        probeDir,
      };
    }
    return {
      supported: true,
      providerName: "linux-renameat2",
      platform: "linux",
      reason:
        "renameat2(RENAME_EXCHANGE) verified on the target filesystem (swap + rollback + SHA-256 check)",
      probeDir,
    };
  } catch (err) {
    return {
      supported: false,
      providerName: "linux-renameat2",
      platform: "linux",
      reason: `capability probe failed: ${(err as Error).message}`,
      ...(probeDir !== undefined ? { probeDir } : {}),
    };
  } finally {
    if (probeDir !== undefined) {
      await rm(probeDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }
}

/** Windows capability: always unsupported in this environment (see `windows.ts`). */
export function detectWindowsCapability(): CapabilityReport {
  return {
    supported: false,
    providerName: "windows-replacefile",
    platform: process.platform,
    reason:
      "ReplaceFileW has not been verified on a real Windows host in this environment (T001: NOT_TESTED); live apply is disabled until a Windows run verifies it",
  };
}

/** Fallback for any other platform: no verified provider exists. */
export function detectUnsupportedCapability(): CapabilityReport {
  return {
    supported: false,
    providerName: "staged-only",
    platform: process.platform,
    reason: `no verified commit provider for platform ${process.platform}; only STAGED_ONLY is allowed`,
  };
}

/** Platform-dispatched capability detection for a workspace directory. */
export async function detectCommitCapability(workspaceDir: string): Promise<CapabilityReport> {
  if (process.platform === "linux") return detectLinuxCapability(workspaceDir);
  if (process.platform === "win32") return detectWindowsCapability();
  return detectUnsupportedCapability();
}

/**
 * Select the commit provider for a workspace: a live provider only when
 * the functional capability probe passed on that workspace's filesystem.
 * Anything else yields a gate provider whose `commit()` returns
 * `STAGED_ONLY` and never touches the target file.
 */
export async function createCommitProvider(workspaceDir: string): Promise<CommitProvider> {
  const report = await detectCommitCapability(workspaceDir);
  if (report.supported && process.platform === "linux") {
    return new LinuxCommitProvider();
  }
  if (process.platform === "win32") {
    return new WindowsCommitProvider(report.reason);
  }
  return new StagedOnlyProvider(report.reason);
}
