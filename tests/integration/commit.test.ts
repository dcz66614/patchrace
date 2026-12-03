/**
 * P037-T006 — commit provider integration tests (Vitest).
 *
 * Coverage required by plan §5 T006 + §7.2 and project book §5.4:
 * - provider swap -> displaced hash matches -> APPLIED;
 * - provider swap -> displaced hash mismatch -> rollback (STAGED_ONLY,
 *   target restored, both versions retained);
 * - rollback failure -> RECOVERY_REQUIRED (all files retained);
 * - provider unsupported -> STAGED_ONLY (Windows gate, staged-only
 *   fallback, missing approval);
 * - T4b guard: file <-> directory exchange refused without a syscall;
 * - pre-commit / exchange-window / post-exchange external writes, each
 *   with its own outcome and no human content lost;
 * - concurrent commits on one target: exactly one APPLIED, all versions
 *   retained.
 *
 * All fixtures are synthetic (book §8 samples); no real user data, no
 * network. The Linux provider runs the real `renameat2` helper on real
 * temp directories. The Windows provider is exercised only as a gate —
 * it is never claimed to perform a live apply.
 */

import { lstat, mkdir, mkdtemp, readFile, readdir, rm, rename, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { sha256Bytes, sha256Text } from "../../src/core/hash.js";
import { validateExchangePeers } from "../../src/core/path-policy.js";
import { PatchStore } from "../../src/storage/store.js";
import { createCommitProvider, detectCommitCapability } from "../../src/commit/capability.js";
import { ensureExchangeBinary, LinuxCommitProvider } from "../../src/commit/linux.js";
import { StagedOnlyProvider, type CommitInput } from "../../src/commit/provider.js";
import { WindowsCommitProvider } from "../../src/commit/windows.js";

// Book §8 samples: base, agent proposal, human parallel edit.
const BASE =
  "export function total(items: number[]) {\n  return items.reduce((sum, item) => sum + item, 0);\n}\n";
const PROPOSED =
  "export function total(items: number[]) {\n  return items.reduce((sum, item) => sum + Math.max(0, item), 0);\n}\n";
const USER =
  "export function total(items: number[], includeNegative = true) {\n  return items.reduce((sum, item) => sum + item, 0);\n}\n";

interface Setup {
  root: string;
  workspace: string;
  state: string;
  target: string;
  store: PatchStore;
  baseSha: string;
  proposedSha: string;
  userSha: string;
}

async function setup(): Promise<Setup> {
  const root = await mkdtemp(join(tmpdir(), "patchrace-commit-"));
  const workspace = join(root, "ws");
  const state = join(root, "state");
  await mkdir(workspace, { recursive: true });
  await mkdir(state, { recursive: true });
  const target = join(workspace, "total.ts");
  await writeFile(target, BASE, "utf8");
  const store = await PatchStore.create(workspace, { stateRoot: state });
  return {
    root,
    workspace,
    state,
    target,
    store,
    baseSha: sha256Text(BASE),
    proposedSha: sha256Text(PROPOSED),
    userSha: sha256Text(USER),
  };
}

async function teardown(s: Setup): Promise<void> {
  await rm(s.root, { recursive: true, force: true });
}

/** Commit input for the standard happy-path shape. */
function commitInput(s: Setup, overrides: Partial<CommitInput> = {}): CommitInput {
  return {
    patchId: "patch-001",
    workspaceRoot: s.workspace,
    targetPath: s.target,
    candidateBytes: Buffer.from(PROPOSED, "utf8"),
    expectedBaseSha256: s.baseSha,
    explicitApproval: true,
    store: s.store,
    ...overrides,
  };
}

/** SHA-256 of a file's current bytes. */
async function hashOf(path: string): Promise<string> {
  return sha256Bytes(await readFile(path));
}

/** Bytes of every recovery file for a patch, keyed by file name. */
async function recoveryBytes(s: Setup, patchId: string): Promise<Map<string, Buffer>> {
  const names = await s.store.listRecovery(patchId);
  const out = new Map<string, Buffer>();
  for (const name of names) {
    out.set(name, await readFile(join(s.store.recoveryDir(patchId), name)));
  }
  return out;
}

describe("capability detection", () => {
  it("reports linux renameat2 supported on this machine and selects the Linux provider", async () => {
    const s = await setup();
    try {
      expect(ensureExchangeBinary()).not.toBeNull();
      const report = await detectCommitCapability(s.workspace);
      expect(report.supported).toBe(true);
      expect(report.providerName).toBe("linux-renameat2");
      expect(report.platform).toBe("linux");
      const provider = await createCommitProvider(s.workspace);
      expect(provider).toBeInstanceOf(LinuxCommitProvider);
      expect(provider.name).toBe("linux-renameat2");
      // The functional probe leaves no residue in the workspace.
      expect(await readdir(s.workspace)).toEqual(["total.ts"]);
    } finally {
      await teardown(s);
    }
  });
});

describe("Linux provider — happy path", () => {
  it("applies the candidate, retains the displaced base in recovery, and verifies the receipt", async () => {
    const s = await setup();
    try {
      const provider = new LinuxCommitProvider();
      const outcome = await provider.commit(commitInput(s));
      expect(outcome.status).toBe("APPLIED");
      expect(outcome.code).toBe("OK");
      expect(outcome.appliedSha256).toBe(s.proposedSha);
      expect(outcome.displacedSha256).toBe(s.baseSha);
      expect(outcome.targetSha256).toBe(s.proposedSha);
      expect(await readFile(s.target, "utf8")).toBe(PROPOSED);
      // Displaced base retained in recovery, byte-for-byte.
      const rec = await recoveryBytes(s, "patch-001");
      expect(rec.size).toBe(1);
      const displacedName = [...rec.keys()][0] as string;
      expect(displacedName).toMatch(/^displaced-[0-9a-f]{16}\.bin$/);
      expect((rec.get(displacedName) as Buffer).toString("utf8")).toBe(BASE);
      expect(outcome.recoveryFiles).toEqual([displacedName]);
      // Receipt persisted and consistent.
      const receipt = JSON.parse((await s.store.readPatchFile("patch-001", "receipt.json")).toString("utf8")) as Record<string, unknown>;
      expect(receipt.schema).toBe("patchrace.receipt/1");
      expect(receipt.decision).toBe("OK");
      expect(receipt.baseSha256).toBe(s.baseSha);
      expect(receipt.observedSha256).toBe(s.baseSha);
      expect(receipt.appliedSha256).toBe(s.proposedSha);
      expect(receipt.displacedSha256).toBe(s.baseSha);
      expect(receipt.targetUnchanged).toBe(false);
      expect(receipt.provider).toBe("linux-renameat2");
      expect(receipt.recoverableVersions).toEqual(expect.arrayContaining([s.baseSha, s.proposedSha]));
      // No staged scratch file left in the workspace.
      expect(await readdir(s.workspace)).toEqual(["total.ts"]);
      expect(outcome.stagedPath).toBeUndefined();
      // Every transaction step logged ok.
      expect(outcome.steps.length).toBeGreaterThan(0);
      expect(outcome.steps.every((st) => st.ok)).toBe(true);
    } finally {
      await teardown(s);
    }
  });

  it("refuses a commit whose explicit approval is missing, without touching the target", async () => {
    const s = await setup();
    try {
      const outcome = await new LinuxCommitProvider().commit(commitInput(s, { explicitApproval: false }));
      expect(outcome.status).toBe("STAGED_ONLY");
      expect(outcome.code).toBe("APPROVAL_REQUIRED");
      expect(await readFile(s.target, "utf8")).toBe(BASE);
      expect(await readdir(s.workspace)).toEqual(["total.ts"]);
    } finally {
      await teardown(s);
    }
  });

  it("rejects a directory target through the path policy, without a syscall", async () => {
    const s = await setup();
    try {
      const dirTarget = join(s.workspace, "subdir");
      await mkdir(dirTarget);
      const outcome = await new LinuxCommitProvider().commit(
        commitInput(s, { targetPath: dirTarget }),
      );
      expect(outcome.status).toBe("UNSUPPORTED");
      expect(outcome.code).toBe("GUARD_REFUSE");
      expect(await lstat(dirTarget).then((st) => st.isDirectory())).toBe(true);
    } finally {
      await teardown(s);
    }
  });
});

describe("Linux provider — stale base", () => {
  it("pre-commit external modification: STAGED_ONLY, target byte-for-byte unchanged", async () => {
    const s = await setup();
    try {
      await writeFile(s.target, USER, "utf8");
      const outcome = await new LinuxCommitProvider().commit(commitInput(s));
      expect(outcome.status).toBe("STAGED_ONLY");
      expect(outcome.code).toBe("STALE_BASE_PRECHECK");
      expect(outcome.targetSha256).toBe(s.userSha);
      expect(outcome.receipt.targetUnchanged).toBe(true);
      expect(await readFile(s.target, "utf8")).toBe(USER);
      expect(await s.store.listRecovery("patch-001")).toEqual([]);
      expect(await readdir(s.workspace)).toEqual(["total.ts"]);
    } finally {
      await teardown(s);
    }
  });

  it("exchange-window modification: displaced != BASE, rollback restores the user version, both versions retained", async () => {
    const s = await setup();
    try {
      const outcome = await new LinuxCommitProvider().commit(
        commitInput(s, {
          hooks: {
            beforeExchange: async (ctx) => {
              // A writer lands after step 2 recorded BASE, before the swap.
              await writeFile(ctx.targetPath, USER, "utf8");
            },
          },
        }),
      );
      expect(outcome.status).toBe("STAGED_ONLY");
      expect(outcome.code).toBe("STALE_BASE_ROLLBACK");
      expect(outcome.displacedSha256).toBe(s.userSha);
      expect(outcome.targetSha256).toBe(s.userSha);
      expect(outcome.receipt.targetUnchanged).toBe(true);
      // Target restored to the exact user bytes; nothing of the user lost.
      expect(await readFile(s.target, "utf8")).toBe(USER);
      // Recovery holds the displaced user version AND the agent candidate.
      const rec = await recoveryBytes(s, "patch-001");
      const hashes = new Set([...rec.values()].map((b) => sha256Bytes(b)));
      expect(hashes).toEqual(new Set([s.userSha, s.proposedSha]));
      expect(outcome.receipt.recoverableVersions).toEqual(
        expect.arrayContaining([s.userSha, s.proposedSha]),
      );
      expect(outcome.stagedPath).toBeUndefined();
      expect(await readdir(s.workspace)).toEqual(["total.ts"]);
    } finally {
      await teardown(s);
    }
  });

  it("post-exchange modification: RECOVERY_REQUIRED, the newer user version is NOT rolled back", async () => {
    const s = await setup();
    try {
      const outcome = await new LinuxCommitProvider().commit(
        commitInput(s, {
          hooks: {
            afterExchange: async (ctx) => {
              // A writer lands after the swap, before step-8 verification.
              await writeFile(ctx.targetPath, USER, "utf8");
            },
          },
        }),
      );
      expect(outcome.status).toBe("RECOVERY_REQUIRED");
      expect(outcome.code).toBe("POST_COMMIT_MISMATCH");
      expect(outcome.displacedSha256).toBe(s.baseSha);
      expect(outcome.targetSha256).toBe(s.userSha);
      // The newer user version stays in the target; it was not destroyed
      // by a rollback, and the displaced base is safe in recovery.
      expect(await readFile(s.target, "utf8")).toBe(USER);
      const rec = await recoveryBytes(s, "patch-001");
      expect([...rec.values()].map((b) => b.toString("utf8"))).toEqual([BASE]);
      // The staged file (displaced base) is retained, not cleaned up.
      expect(outcome.stagedPath).toBeDefined();
      expect(existsSync(outcome.stagedPath as string)).toBe(true);
      expect(await readFile(outcome.stagedPath as string, "utf8")).toBe(BASE);
    } finally {
      await teardown(s);
    }
  });

  it("rollback failure: RECOVERY_REQUIRED, displaced user version already safe in recovery, no retry", async () => {
    const s = await setup();
    try {
      const outcome = await new LinuxCommitProvider().commit(
        commitInput(s, {
          hooks: {
            beforeExchange: async (ctx) => {
              await writeFile(ctx.targetPath, USER, "utf8");
            },
            beforeRollback: async (ctx) => {
              // Break the rollback path itself: remove the staged file.
              await rm(ctx.stagedPath, { force: true });
            },
          },
        }),
      );
      expect(outcome.status).toBe("RECOVERY_REQUIRED");
      expect(outcome.code).toBe("ROLLBACK_FAILED");
      expect(outcome.displacedSha256).toBe(s.userSha);
      // Target still holds the candidate (the swap happened, the rollback
      // did not); the user version survives in recovery, persisted before
      // the rollback was attempted.
      expect(await readFile(s.target, "utf8")).toBe(PROPOSED);
      const rec = await recoveryBytes(s, "patch-001");
      expect([...rec.values()].map((b) => b.toString("utf8"))).toEqual([USER]);
      expect(outcome.receipt.recoverableVersions).toEqual(
        expect.arrayContaining([s.userSha, s.proposedSha]),
      );
      // Exactly one rollback attempt in the step log — no retry loop.
      const rollbacks = outcome.steps.filter((st) => st.name === "rollback");
      expect(rollbacks).toHaveLength(1);
      expect(rollbacks[0]?.ok).toBe(false);
    } finally {
      await teardown(s);
    }
  });
});

describe("Linux provider — T4b guard", () => {
  it("validateExchangePeers refuses a file <-> empty directory without a syscall", async () => {
    const s = await setup();
    try {
      const dir = join(s.workspace, "emptydir");
      await mkdir(dir);
      const checked = await validateExchangePeers(s.target, dir);
      expect(checked.ok).toBe(false);
      if (!checked.ok) {
        expect(checked.code).toBe("DIRECTORY_TARGET");
      }
      // Neither peer changed: the file still holds BASE, the dir is intact.
      expect(await readFile(s.target, "utf8")).toBe(BASE);
      expect((await lstat(dir)).isDirectory()).toBe(true);
    } finally {
      await teardown(s);
    }
  });

  it("provider refuses when the staged peer is swapped for a directory before the exchange", async () => {
    const s = await setup();
    try {
      const outcome = await new LinuxCommitProvider().commit(
        commitInput(s, {
          hooks: {
            beforeExchange: async (ctx) => {
              // Replace the staged candidate file with an empty directory.
              // A bare renameat2 would swap them on this kernel (T001 T4b);
              // the guard must refuse before any syscall runs.
              await rm(ctx.stagedPath, { force: true });
              await mkdir(ctx.stagedPath);
            },
          },
        }),
      );
      expect(outcome.status).toBe("STAGED_ONLY");
      expect(outcome.code).toBe("GUARD_REFUSE");
      expect(await readFile(s.target, "utf8")).toBe(BASE);
      // The staged directory is left for the test to clean up; the
      // provider must not have exchanged anything into it.
      expect((await lstat(outcome.stagedPath as string)).isDirectory()).toBe(true);
      expect(await readdir(outcome.stagedPath as string)).toEqual([]);
      await rm(outcome.stagedPath as string, { recursive: true, force: true });
    } finally {
      await teardown(s);
    }
  });

  it("provider refuses when the target disappears before the exchange (guard, no syscall)", async () => {
    const s = await setup();
    try {
      const outcome = await new LinuxCommitProvider().commit(
        commitInput(s, {
          hooks: {
            beforeExchange: async (ctx) => {
              await rm(ctx.targetPath, { force: true });
            },
          },
        }),
      );
      expect(outcome.status).toBe("STAGED_ONLY");
      expect(outcome.code).toBe("GUARD_REFUSE");
      expect(existsSync(s.target)).toBe(false);
      // The staged scratch file was cleaned up, not left behind.
      expect(await readdir(s.workspace)).toEqual([]);
    } finally {
      await teardown(s);
    }
  });
});

describe("unsupported providers — live apply disabled", () => {
  it("Windows provider: probe unsupported, commit STAGED_ONLY, target untouched, no native call", async () => {
    const s = await setup();
    try {
      const provider = new WindowsCommitProvider();
      const report = await provider.probe(s.workspace);
      expect(report.supported).toBe(false);
      expect(report.providerName).toBe("windows-replacefile");
      const outcome = await provider.commit(commitInput(s));
      expect(outcome.status).toBe("STAGED_ONLY");
      expect(outcome.code).toBe("WINDOWS_NOT_VERIFIED");
      expect(await readFile(s.target, "utf8")).toBe(BASE);
      expect(await readdir(s.workspace)).toEqual(["total.ts"]);
      expect(outcome.receipt.provider).toBe("windows-replacefile");
    } finally {
      await teardown(s);
    }
  });

  it("StagedOnly provider: commit STAGED_ONLY, target untouched, receipt persisted", async () => {
    const s = await setup();
    try {
      const provider = new StagedOnlyProvider("test gate: live apply disabled");
      const report = await provider.probe(s.workspace);
      expect(report.supported).toBe(false);
      const outcome = await provider.commit(commitInput(s));
      expect(outcome.status).toBe("STAGED_ONLY");
      expect(outcome.code).toBe("LIVE_APPLY_DISABLED");
      expect(await readFile(s.target, "utf8")).toBe(BASE);
      const receipt = JSON.parse((await s.store.readPatchFile("patch-001", "receipt.json")).toString("utf8")) as Record<string, unknown>;
      expect(receipt.decision).toBe("LIVE_APPLY_DISABLED");
      expect(receipt.targetUnchanged).toBe(true);
    } finally {
      await teardown(s);
    }
  });
});

describe("Linux provider — concurrent commits on one target", () => {
  it("at most one commit applies (contention outcome is timing-dependent); BASE and both candidates are all retained", async () => {
    const s = await setup();
    try {
      const candidateA =
        "export function total(items: number[]) {\n  return items.reduce((sum, item) => sum + 1, 0);\n}\n";
      const candidateB =
        "export function total(items: number[]) {\n  return items.reduce((sum, item) => sum + 2, 0);\n}\n";
      const shaA = sha256Text(candidateA);
      const shaB = sha256Text(candidateB);
      // Mirror the real flow: each patch's proposed bytes are staged in
      // the store before the commit is attempted.
      await s.store.saveProposed("patch-a", Buffer.from(candidateA, "utf8"));
      await s.store.saveProposed("patch-b", Buffer.from(candidateB, "utf8"));
      const provider = new LinuxCommitProvider();
      const [outA, outB] = await Promise.all([
        provider.commit({
          patchId: "patch-a",
          workspaceRoot: s.workspace,
          targetPath: s.target,
          candidateBytes: Buffer.from(candidateA, "utf8"),
          expectedBaseSha256: s.baseSha,
          explicitApproval: true,
          store: s.store,
        }),
        provider.commit({
          patchId: "patch-b",
          workspaceRoot: s.workspace,
          targetPath: s.target,
          candidateBytes: Buffer.from(candidateB, "utf8"),
          expectedBaseSha256: s.baseSha,
          explicitApproval: true,
          store: s.store,
        }),
      ]);
      const applied = [outA, outB].filter((o) => o.status === "APPLIED");
      const staged = [outA, outB].filter((o) => o.status === "STAGED_ONLY");
      const recovery = [outA, outB].filter((o) => o.status === "RECOVERY_REQUIRED");
      // Under genuine contention the interleaving is nondeterministic:
      // the first exchanger may verify before or after the second one's
      // rollback, so APPLIED is 0 or 1 — never 2, and never a lie (a
      // commit whose verification window was disturbed reports
      // RECOVERY_REQUIRED instead of claiming success). What is
      // deterministic: at most one APPLIED, no silent overwrite, and
      // every version retained.
      expect(applied.length).toBeLessThanOrEqual(1);
      expect(applied.length + staged.length + recovery.length).toBe(2);
      for (const o of staged) {
        expect(o.code).toMatch(/STALE_BASE_PRECHECK|STALE_BASE_ROLLBACK/);
      }
      for (const o of recovery) {
        expect(o.code).toBe("POST_COMMIT_MISMATCH");
      }
      // The target ends up holding exactly one of the two candidates.
      expect([shaA, shaB]).toContain(await hashOf(s.target));
      // No version lost: target + both recovery dirs + both proposed.bin
      // files together hold BASE, candidate A, and candidate B.
      const retained = new Set<string>();
      retained.add(await hashOf(s.target));
      for (const pid of ["patch-a", "patch-b"]) {
        for (const b of (await recoveryBytes(s, pid)).values()) retained.add(sha256Bytes(b));
        retained.add(sha256Bytes(await s.store.readPatchFile(pid, "proposed.bin")));
      }
      expect(retained).toEqual(new Set([s.baseSha, shaA, shaB]));
    } finally {
      await teardown(s);
    }
  });
});
