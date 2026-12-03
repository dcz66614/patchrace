/**
 * P037-T003 — storage unit tests (Vitest).
 *
 * Coverage required by plan §5 T003 + task card and project book §12:
 * - per-patch layout (§3.3: base.bin, patch.diff, proposed.bin,
 *   current.bin, merged.bin, witness.json, receipt.json, recovery/);
 * - directory permissions (0700) and file permissions (0600);
 * - write-then-verify (stored bytes hash to what was supplied; a tampered
 *   stored base.bin is detected on read);
 * - delete by patch id (explicit confirmation required) and clear by
 *   workspace (explicit confirmation required);
 * - out-of-bounds landing rejection (T002 leftover T-PATH-05): unsafe
 *   patch ids and workspace-external snapshot paths are refused;
 * - recovery material is never auto-deleted by normal store operations;
 * - nothing is written into the workspace and `.gitignore` is untouched.
 *
 * The store under test uses a temp state root (test-only override) so no
 * test ever writes to the real `~/.local/state`. All fixtures are
 * synthetic; no real user data, no network.
 */
import { lstat, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { sha256Bytes } from "../../src/core/hash.js";
import { captureSnapshot } from "../../src/core/snapshot.js";
import { PatchStore, StoreError, resolveStateBaseDir, stateDirForWorkspace } from "../../src/storage/store.js";

const tmpDirs: string[] = [];

afterEach(async () => {
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop() as string;
    await rm(dir, { recursive: true, force: true });
  }
});

async function freshWorkspace(): Promise<string> {
  const ws = await mkdtemp(join(tmpdir(), "patchrace-t003-ws-"));
  tmpDirs.push(ws);
  await writeFile(join(ws, "total.ts"), "export const x = 1;\n");
  return ws;
}

async function freshStore(): Promise<{ ws: string; store: PatchStore; stateRoot: string }> {
  const ws = await freshWorkspace();
  const stateRoot = await mkdtemp(join(tmpdir(), "patchrace-t003-state-"));
  tmpDirs.push(stateRoot);
  const store = await PatchStore.create(ws, { stateRoot });
  return { ws, store, stateRoot };
}

const PATCH_ID = "pr_test_patch_001";

describe("state dir resolution (plan §2)", () => {
  it("derives the per-workspace dir from XDG_STATE_HOME when set", async () => {
    const ws = await freshWorkspace();
    const xdg = await mkdtemp(join(tmpdir(), "patchrace-t003-xdg-"));
    tmpDirs.push(xdg);
    const previous = process.env.XDG_STATE_HOME;
    process.env.XDG_STATE_HOME = xdg;
    try {
      const dir = await stateDirForWorkspace(ws);
      expect(dir.startsWith(join(xdg, "patchrace") + "/")).toBe(true);
      // The leaf is the workspace hash (64 hex chars).
      expect(dir.slice(-64)).toMatch(/^[0-9a-f]{64}$/);
    } finally {
      if (previous === undefined) delete process.env.XDG_STATE_HOME;
      else process.env.XDG_STATE_HOME = previous;
    }
  });

  it("falls back to ~/.local/state/patchrace when XDG_STATE_HOME is unset", async () => {
    const ws = await freshWorkspace();
    const previous = process.env.XDG_STATE_HOME;
    delete process.env.XDG_STATE_HOME;
    try {
      const dir = await stateDirForWorkspace(ws);
      expect(dir.startsWith(join(resolveStateBaseDir()))).toBe(true);
      expect(resolveStateBaseDir()).toContain(".local/state/patchrace");
    } finally {
      if (previous !== undefined) process.env.XDG_STATE_HOME = previous;
    }
  });
});

describe("saveSnapshot / readSnapshot — round-trip with hash verification", () => {
  it("stores base.bin + snapshot.json and reads them back verified", async () => {
    const { ws, store } = await freshStore();
    const captured = await captureSnapshot(ws, "total.ts");
    await store.saveSnapshot(PATCH_ID, captured);

    const entries = (await readdir(join(store.stateRoot, PATCH_ID))).sort();
    expect(entries).toContain("base.bin");
    expect(entries).toContain("snapshot.json");

    const storedBase = await readFile(join(store.stateRoot, PATCH_ID, "base.bin"));
    expect(storedBase.equals(captured.bytes)).toBe(true);
    expect(sha256Bytes(storedBase)).toBe(captured.record.baseSha256);

    const roundTripped = await store.readSnapshot(PATCH_ID);
    expect(roundTripped.record).toEqual(captured.record);
    expect(roundTripped.bytes.equals(captured.bytes)).toBe(true);
  });

  it("detects a tampered stored base.bin on read (hash mismatch)", async () => {
    const { ws, store } = await freshStore();
    const captured = await captureSnapshot(ws, "total.ts");
    await store.saveSnapshot(PATCH_ID, captured);
    await writeFile(join(store.stateRoot, PATCH_ID, "base.bin"), "tampered\n");
    await expect(store.readSnapshot(PATCH_ID)).rejects.toBeInstanceOf(StoreError);
    await expect(store.readSnapshot(PATCH_ID)).rejects.toMatchObject({ code: "HASH_MISMATCH" });
  });

  it("refuses a snapshot whose relative path escapes the workspace (T-PATH-05)", async () => {
    const { store } = await freshStore();
    const captured = await captureSnapshot(store.workspaceRoot, "total.ts");
    const forged = {
      record: { ...captured.record, relativePath: "../evil.ts" },
      bytes: captured.bytes,
    };
    await expect(store.saveSnapshot(PATCH_ID, forged)).rejects.toMatchObject({
      code: "PATH_REJECTED",
    });
    // Nothing was stored for the forged snapshot.
    await expect(store.readSnapshot(PATCH_ID)).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("refuses a snapshot from a different workspace (workspace_id mismatch)", async () => {
    const { store } = await freshStore();
    const otherWs = await freshWorkspace();
    const foreign = await captureSnapshot(otherWs, "total.ts");
    await expect(store.saveSnapshot(PATCH_ID, foreign)).rejects.toMatchObject({
      code: "WORKSPACE_MISMATCH",
    });
  });
});

describe("readSnapshot — stored record field validation (T013-FIX06, review P2-05)", () => {
  /** Rewrite the stored snapshot.json with `mutate` applied to the parsed record. */
  async function tamperRecord(
    store: PatchStore,
    mutate: (record: Record<string, unknown>) => void,
  ): Promise<void> {
    const path = join(store.stateRoot, PATCH_ID, "snapshot.json");
    const record = JSON.parse(await readFile(path, "utf8")) as Record<string, unknown>;
    mutate(record);
    await writeFile(path, `${JSON.stringify(record, null, 2)}\n`, "utf8");
  }

  it("rejects a stored record whose schema literal was tampered", async () => {
    const { ws, store } = await freshStore();
    const captured = await captureSnapshot(ws, "total.ts");
    await store.saveSnapshot(PATCH_ID, captured);
    await tamperRecord(store, (record) => {
      record.schema = "patchrace.snapshot/2";
    });
    await expect(store.readSnapshot(PATCH_ID)).rejects.toBeInstanceOf(StoreError);
    await expect(store.readSnapshot(PATCH_ID)).rejects.toMatchObject({
      code: "INVALID_SNAPSHOT_SCHEMA",
    });
  });

  it("rejects a stored record whose workspaceId was tampered", async () => {
    const { ws, store } = await freshStore();
    const captured = await captureSnapshot(ws, "total.ts");
    await store.saveSnapshot(PATCH_ID, captured);
    await tamperRecord(store, (record) => {
      record.workspaceId = "0".repeat(64);
    });
    await expect(store.readSnapshot(PATCH_ID)).rejects.toBeInstanceOf(StoreError);
    await expect(store.readSnapshot(PATCH_ID)).rejects.toMatchObject({
      code: "WORKSPACE_MISMATCH",
    });
  });

  it("rejects a stored record whose relativePath escapes the workspace", async () => {
    const { ws, store } = await freshStore();
    const captured = await captureSnapshot(ws, "total.ts");
    await store.saveSnapshot(PATCH_ID, captured);
    for (const badPath of ["../evil.ts", "/etc/passwd"]) {
      await tamperRecord(store, (record) => {
        record.relativePath = badPath;
      });
      await expect(store.readSnapshot(PATCH_ID)).rejects.toBeInstanceOf(StoreError);
      await expect(store.readSnapshot(PATCH_ID)).rejects.toMatchObject({
        code: "PATH_REJECTED",
      });
    }
  });

  it("still reads an untampered stored record (all three fields intact)", async () => {
    const { ws, store } = await freshStore();
    const captured = await captureSnapshot(ws, "total.ts");
    await store.saveSnapshot(PATCH_ID, captured);
    const roundTripped = await store.readSnapshot(PATCH_ID);
    expect(roundTripped.record).toEqual(captured.record);
    expect(roundTripped.record.schema).toBe("patchrace.snapshot/1");
    expect(roundTripped.record.workspaceId).toBe(store.workspaceId);
    expect(roundTripped.record.relativePath).toBe("total.ts");
    expect(roundTripped.bytes.equals(captured.bytes)).toBe(true);
  });
});

describe("per-patch layout (plan §3.3) and permissions (book §12)", () => {
  it("writes every §3.3 artefact and reads it back byte-identical", async () => {
    const { ws, store } = await freshStore();
    const captured = await captureSnapshot(ws, "total.ts");
    await store.saveSnapshot(PATCH_ID, captured);
    await store.savePatchDiff(PATCH_ID, "--- a/total.ts\n+++ b/total.ts\n@@\n-x\n+y\n");
    await store.saveProposed(PATCH_ID, Buffer.from("export const x = 2;\n"));
    await store.saveCurrent(PATCH_ID, Buffer.from("export const x = 3;\n"));
    await store.saveMerged(PATCH_ID, Buffer.from("export const x = 4;\n"));
    await store.saveWitness(PATCH_ID, { schema: "patchrace.witness/1", conflicts: [] });
    await store.saveReceipt(PATCH_ID, { schema: "patchrace.receipt/1", patchId: PATCH_ID });

    for (const name of ["base.bin", "patch.diff", "proposed.bin", "current.bin", "merged.bin", "witness.json", "receipt.json"] as const) {
      expect(await store.hasPatchFile(PATCH_ID, name)).toBe(true);
    }
    expect((await store.readPatchFile(PATCH_ID, "proposed.bin")).toString("utf8")).toBe(
      "export const x = 2;\n",
    );
    expect(JSON.parse((await store.readPatchFile(PATCH_ID, "witness.json")).toString("utf8"))).toEqual({
      schema: "patchrace.witness/1",
      conflicts: [],
    });
    expect(await store.verifyPatch(PATCH_ID)).toEqual({
      ok: true,
      baseSha256: captured.record.baseSha256,
    });
  });

  it("creates directories 0700 and files 0600 (current user only)", async () => {
    const { ws, store } = await freshStore();
    const captured = await captureSnapshot(ws, "total.ts");
    await store.saveSnapshot(PATCH_ID, captured);
    await store.savePatchDiff(PATCH_ID, "diff\n");
    await store.saveRecovery(PATCH_ID, "displaced.bin", Buffer.from("old\n"));

    const stateMode = (await stat(store.stateRoot)).mode & 0o777;
    expect(stateMode).toBe(0o700);
    const patchMode = (await stat(join(store.stateRoot, PATCH_ID))).mode & 0o777;
    expect(patchMode).toBe(0o700);
    const recoveryMode = (await stat(join(store.stateRoot, PATCH_ID, "recovery"))).mode & 0o777;
    expect(recoveryMode).toBe(0o700);
    for (const file of ["base.bin", "snapshot.json", "patch.diff"]) {
      const mode = (await stat(join(store.stateRoot, PATCH_ID, file))).mode & 0o777;
      expect(mode).toBe(0o600);
    }
    const recoveryMode2 = (await stat(join(store.stateRoot, PATCH_ID, "recovery", "displaced.bin"))).mode & 0o777;
    expect(recoveryMode2).toBe(0o600);
    // No stray temp files are left behind after verified writes.
    const leftovers = (await readdir(join(store.stateRoot, PATCH_ID))).filter((n) => n.includes(".tmp-"));
    expect(leftovers).toEqual([]);
  });

  it("writes nothing into the workspace and never touches .gitignore", async () => {
    const { ws, store } = await freshStore();
    await writeFile(join(ws, ".gitignore"), "node_modules\n");
    const before = await readFile(join(ws, ".gitignore"), "utf8");
    const captured = await captureSnapshot(ws, "total.ts");
    await store.saveSnapshot(PATCH_ID, captured);
    await store.savePatchDiff(PATCH_ID, "diff\n");
    await store.saveRecovery(PATCH_ID, "displaced.bin", Buffer.from("old\n"));

    expect(await readFile(join(ws, ".gitignore"), "utf8")).toBe(before);
    const wsEntries = (await readdir(ws)).sort();
    expect(wsEntries).toEqual([".gitignore", "total.ts"]);
    // The store lives outside the workspace.
    expect(store.stateRoot.startsWith(ws + "/")).toBe(false);
  });
});

describe("out-of-bounds landing rejection (T002 leftover, T-PATH-05)", () => {
  it("rejects unsafe patch ids that would escape the patch directory", async () => {
    const { store } = await freshStore();
    for (const badId of ["../evil", "a/b", "/abs", "..", ".hidden", "a\\b", "a b", ""]) {
      expect(() => store.patchDir(badId)).toThrow(StoreError);
      await expect(store.writePatchFile(badId, "patch.diff", "x")).rejects.toMatchObject({
        code: "INVALID_PATCH_ID",
      });
    }
    // No directory outside the state root was created by the attempts.
    const outside = join(store.stateRoot, "..", "evil");
    await expect(lstat(outside)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("rejects unsafe recovery file names", async () => {
    const { store } = await freshStore();
    for (const badName of ["../escape", "a/b", "..", ""]) {
      await expect(store.saveRecovery(PATCH_ID, badName, Buffer.from("x"))).rejects.toThrow(StoreError);
    }
  });

  it("refuses to store a snapshot whose path is absolute", async () => {
    const { store } = await freshStore();
    const captured = await captureSnapshot(store.workspaceRoot, "total.ts");
    const forged = {
      record: { ...captured.record, relativePath: "/etc/passwd" },
      bytes: captured.bytes,
    };
    await expect(store.saveSnapshot(PATCH_ID, forged)).rejects.toMatchObject({
      code: "PATH_REJECTED",
    });
  });
});

describe("recovery material is never auto-deleted", () => {
  it("saving proposed/current/merged/witness/receipt does not remove recovery files", async () => {
    const { ws, store } = await freshStore();
    const captured = await captureSnapshot(ws, "total.ts");
    await store.saveSnapshot(PATCH_ID, captured);
    await store.saveRecovery(PATCH_ID, "displaced.bin", Buffer.from("user version\n"));
    await store.saveProposed(PATCH_ID, Buffer.from("agent version\n"));
    await store.saveCurrent(PATCH_ID, Buffer.from("current version\n"));
    await store.saveMerged(PATCH_ID, Buffer.from("merged version\n"));
    await store.saveWitness(PATCH_ID, { conflicts: [] });
    await store.saveReceipt(PATCH_ID, { decision: "READY" });
    expect(await store.listRecovery(PATCH_ID)).toEqual(["displaced.bin"]);
    const displaced = await readFile(join(store.stateRoot, PATCH_ID, "recovery", "displaced.bin"));
    expect(displaced.toString("utf8")).toBe("user version\n");
  });

  it("re-saving the snapshot does not remove recovery files", async () => {
    const { ws, store } = await freshStore();
    const captured = await captureSnapshot(ws, "total.ts");
    await store.saveSnapshot(PATCH_ID, captured);
    await store.saveRecovery(PATCH_ID, "displaced.bin", Buffer.from("user version\n"));
    await store.saveSnapshot(PATCH_ID, captured);
    expect(await store.listRecovery(PATCH_ID)).toEqual(["displaced.bin"]);
  });
});

describe("delete by patch id and clear by workspace (explicit confirmation)", () => {
  it("deletePatch requires confirm:true and then removes the patch dir", async () => {
    const { ws, store } = await freshStore();
    const captured = await captureSnapshot(ws, "total.ts");
    await store.saveSnapshot(PATCH_ID, captured);
    await store.saveSnapshot("pr_other_002", captured);
    expect((await store.listPatches()).sort()).toEqual(["pr_other_002", PATCH_ID].sort());

    await expect(store.deletePatch(PATCH_ID, { confirm: false })).rejects.toMatchObject({
      code: "CONFIRM_REQUIRED",
    });
    expect(await store.hasPatchFile(PATCH_ID, "base.bin")).toBe(true);

    await store.deletePatch(PATCH_ID, { confirm: true });
    await expect(store.readSnapshot(PATCH_ID)).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(await store.listPatches()).toEqual(["pr_other_002"]);
    // Deleting one patch leaves the other patch untouched.
    expect(await store.hasPatchFile("pr_other_002", "base.bin")).toBe(true);
  });

  it("clearWorkspace requires confirm:true and then removes the whole workspace state dir", async () => {
    const { ws, store, stateRoot } = await freshStore();
    const captured = await captureSnapshot(ws, "total.ts");
    await store.saveSnapshot(PATCH_ID, captured);

    await expect(store.clearWorkspace({ confirm: false })).rejects.toMatchObject({
      code: "CONFIRM_REQUIRED",
    });
    expect(await store.hasPatchFile(PATCH_ID, "base.bin")).toBe(true);

    await store.clearWorkspace({ confirm: true });
    await expect(lstat(stateRoot)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await store.listPatches()).toEqual([]);
  });

  it("deleting a non-existent patch with confirmation is a no-op, not an error", async () => {
    const { store } = await freshStore();
    await store.deletePatch("pr_never_existed", { confirm: true });
    expect(await store.listPatches()).toEqual([]);
  });
});

describe("deleteStaleMergeArtifacts (T013-FIX02, review P1-02)", () => {
  it("removes only witness.json and merged.bin, never base/proposed/receipt/recovery", async () => {
    const { ws, store } = await freshStore();
    const captured = await captureSnapshot(ws, "total.ts");
    await store.saveSnapshot(PATCH_ID, captured);
    await store.saveProposed(PATCH_ID, Buffer.from("proposed\n"));
    await store.saveWitness(PATCH_ID, { schema: "patchrace.witness/1" });
    await store.saveMerged(PATCH_ID, Buffer.from("merged\n"));
    await store.saveReceipt(PATCH_ID, { schema: "patchrace.receipt/1" });
    await store.saveRecovery(PATCH_ID, "displaced-aaaa.bin", Buffer.from("old\n"));

    await store.deleteStaleMergeArtifacts(PATCH_ID);

    expect(await store.hasPatchFile(PATCH_ID, "witness.json")).toBe(false);
    expect(await store.hasPatchFile(PATCH_ID, "merged.bin")).toBe(false);
    expect(await store.hasPatchFile(PATCH_ID, "base.bin")).toBe(true);
    expect(await store.hasPatchFile(PATCH_ID, "proposed.bin")).toBe(true);
    expect(await store.hasPatchFile(PATCH_ID, "receipt.json")).toBe(true);
    expect(await store.listRecovery(PATCH_ID)).toEqual(["displaced-aaaa.bin"]);
  });

  it("is a no-op when no merge artefacts were staged", async () => {
    const { ws, store } = await freshStore();
    const captured = await captureSnapshot(ws, "total.ts");
    await store.saveSnapshot(PATCH_ID, captured);
    await store.deleteStaleMergeArtifacts(PATCH_ID);
    expect(await store.hasPatchFile(PATCH_ID, "base.bin")).toBe(true);
  });

  it("refuses an unsafe patch id", async () => {
    const { store } = await freshStore();
    await expect(store.deleteStaleMergeArtifacts("../escape")).rejects.toMatchObject({
      code: "INVALID_PATCH_ID",
    });
  });
});
