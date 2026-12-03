/**
 * P037-T004 — unified diff validation and staged apply unit tests (Vitest).
 *
 * Coverage required by plan §5 T004 + task card:
 * normal diff, error hunk (context mismatch / truncated / malformed),
 * path traversal, double-file patch, binary patch, empty patch,
 * rename/delete/mode-change, plus snapshot-mismatch and the core safety
 * invariant: the original target file is byte-for-byte unchanged after
 * every prepare — success or failure — because prepare only ever writes
 * to a temp dir and stages through the T003 store (`proposed.bin`).
 *
 * All fixtures are synthetic files in fresh temp directories; no real
 * user data, no network.
 */
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { sha256Bytes, sha256Text } from "../../src/core/hash.js";
import {
  parseUnifiedDiff,
  patchIdFor,
  preparePatch,
  PatchError,
} from "../../src/core/patch.js";
import { captureSnapshot } from "../../src/core/snapshot.js";
import { PatchStore } from "../../src/storage/store.js";
import { SCHEMA_PATCH } from "../../src/core/types.js";

const tmpDirs: string[] = [];

afterEach(async () => {
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop() as string;
    await rm(dir, { recursive: true, force: true });
  }
});

async function freshWorkspace(): Promise<string> {
  const ws = await mkdtemp(join(tmpdir(), "patchrace-t004-ws-"));
  tmpDirs.push(ws);
  await mkdir(join(ws, "src"), { recursive: true });
  return ws;
}

async function freshStateRoot(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "patchrace-t004-state-"));
  tmpDirs.push(dir);
  return dir;
}

// Project book §8.1 base + §8.2 agent patch.
const BASE_TEXT =
  "export function total(items: number[]) {\n  return items.reduce((sum, item) => sum + item, 0);\n}\n";
const PROPOSED_TEXT =
  "export function total(items: number[]) {\n  return items.reduce((sum, item) => sum + Math.max(0, item), 0);\n}\n";
const GOOD_PATCH =
  "--- a/src/total.ts\n" +
  "+++ b/src/total.ts\n" +
  "@@ -1,3 +1,3 @@\n" +
  " export function total(items: number[]) {\n" +
  "-  return items.reduce((sum, item) => sum + item, 0);\n" +
  "+  return items.reduce((sum, item) => sum + Math.max(0, item), 0);\n" +
  " }\n";

async function writeBase(ws: string, content: string = BASE_TEXT): Promise<string> {
  const rel = "src/total.ts";
  await writeFile(join(ws, rel), content);
  return rel;
}

async function targetHash(ws: string): Promise<string> {
  return sha256Bytes(await readFile(join(ws, "src/total.ts")));
}

describe("parseUnifiedDiff — normal diff", () => {
  it("parses the book §8.2 patch: one file, one hunk, correct spans and hash", async () => {
    const ws = await freshWorkspace();
    const parsed = parseUnifiedDiff(ws, GOOD_PATCH);
    expect(parsed.relativePath).toBe("src/total.ts");
    expect(parsed.hunks).toHaveLength(1);
    expect(parsed.hunks[0]).toMatchObject({ oldStart: 1, oldCount: 3, newStart: 1, newCount: 3 });
    expect(parsed.patchSha256).toBe(sha256Text(GOOD_PATCH));
  });

  it("accepts a git-style diff with a diff --git / index header", async () => {
    const ws = await freshWorkspace();
    const withGitHeader =
      "diff --git a/src/total.ts b/src/total.ts\n" +
      "index 1111111..2222222 100644\n" +
      GOOD_PATCH;
    const parsed = parseUnifiedDiff(ws, withGitHeader);
    expect(parsed.relativePath).toBe("src/total.ts");
    expect(parsed.hunks).toHaveLength(1);
  });

  it("accepts a patch that only appends at end of file", async () => {
    const ws = await freshWorkspace();
    const append =
      "--- a/src/total.ts\n+++ b/src/total.ts\n@@ -3,0 +4 @@\n+// appended\n";
    const parsed = parseUnifiedDiff(ws, append);
    expect(parsed.hunks[0]).toMatchObject({ oldStart: 3, oldCount: 0, newStart: 4, newCount: 1 });
  });

  it("accepts the T013 P1-01 repro: deleting / adding a line starting with `-- ` / `++ `", async () => {
    const ws = await freshWorkspace();
    const delComment =
      "--- a/src/x.ts\n+++ b/src/x.ts\n@@ -1,3 +1,2 @@\n line1\n--- comment line\n line3\n";
    const parsedDel = parseUnifiedDiff(ws, delComment);
    expect(parsedDel.relativePath).toBe("src/x.ts");
    expect(parsedDel.hunks).toHaveLength(1);
    const addPlus =
      "--- a/src/x.ts\n+++ b/src/x.ts\n@@ -1,2 +1,3 @@\n line1\n+++ added line\n line3\n";
    const parsedAdd = parseUnifiedDiff(ws, addPlus);
    expect(parsedAdd.relativePath).toBe("src/x.ts");
    expect(parsedAdd.hunks).toHaveLength(1);
  });
});

describe("preparePatch — normal diff, staged through the T003 store", () => {
  it("applies the book §8.2 patch to the base only, stages proposed.bin + patch.diff, target unchanged", async () => {
    const ws = await freshWorkspace();
    const rel = await writeBase(ws);
    const snapshot = await captureSnapshot(ws, rel);
    const store = await PatchStore.create(ws, { stateRoot: await freshStateRoot() });
    const beforeHash = await targetHash(ws);

    const prepared = await preparePatch({
      workspaceRoot: ws,
      snapshot,
      patchText: GOOD_PATCH,
      sourceTool: "cli",
      store,
    });

    expect(prepared.proposedBytes.toString("utf8")).toBe(PROPOSED_TEXT);
    expect(prepared.proposedSha256).toBe(sha256Bytes(Buffer.from(PROPOSED_TEXT, "utf8")));
    expect(prepared.patchSha256).toBe(sha256Text(GOOD_PATCH));
    expect(prepared.relativePath).toBe("src/total.ts");
    expect(prepared.record.schema).toBe(SCHEMA_PATCH);
    expect(prepared.record.status).toBe("PREPARED");
    expect(prepared.record.snapshotId).toBe(snapshot.record.snapshotId);
    expect(prepared.record.baseSha256).toBe(snapshot.record.baseSha256);
    expect(prepared.record.proposedSha256).toBe(prepared.proposedSha256);
    expect(prepared.record.patchId).toBe(patchIdFor(snapshot.record.snapshotId, prepared.patchSha256));
    // Staged through the store API: patch.diff + proposed.bin, hash-verified on write.
    const stagedProposed = await store.readPatchFile(prepared.record.patchId, "proposed.bin");
    expect(stagedProposed.toString("utf8")).toBe(PROPOSED_TEXT);
    const stagedDiff = await store.readPatchFile(prepared.record.patchId, "patch.diff");
    expect(stagedDiff.toString("utf8")).toBe(GOOD_PATCH);
    // The original target file was never written during prepare.
    expect(await targetHash(ws)).toBe(beforeHash);
    expect(await readFile(join(ws, rel), "utf8")).toBe(BASE_TEXT);
  });

  it("works without a store: proposed bytes are returned in memory only", async () => {
    const ws = await freshWorkspace();
    const rel = await writeBase(ws);
    const snapshot = await captureSnapshot(ws, rel);
    const beforeHash = await targetHash(ws);
    const prepared = await preparePatch({ workspaceRoot: ws, snapshot, patchText: GOOD_PATCH, sourceTool: "cli" });
    expect(prepared.proposedBytes.toString("utf8")).toBe(PROPOSED_TEXT);
    expect(await targetHash(ws)).toBe(beforeHash);
  });

  it("prepares the T013 P1-01 repro: deleting a `-- ` line applies cleanly, target unchanged", async () => {
    const ws = await freshWorkspace();
    const base = "line1\n-- comment line\nline3\n";
    const rel = await writeBase(ws, base);
    const snapshot = await captureSnapshot(ws, rel);
    const beforeHash = await targetHash(ws);
    const delComment =
      "--- a/src/total.ts\n+++ b/src/total.ts\n@@ -1,3 +1,2 @@\n line1\n--- comment line\n line3\n";
    const prepared = await preparePatch({ workspaceRoot: ws, snapshot, patchText: delComment, sourceTool: "cli" });
    expect(prepared.proposedBytes.toString("utf8")).toBe("line1\nline3\n");
    expect(prepared.relativePath).toBe("src/total.ts");
    expect(await targetHash(ws)).toBe(beforeHash);
    expect(await readFile(join(ws, rel), "utf8")).toBe(base);
  });

  it("rejects a caller-supplied unsafe patch id", async () => {
    const ws = await freshWorkspace();
    const rel = await writeBase(ws);
    const snapshot = await captureSnapshot(ws, rel);
    await expect(
      preparePatch({ workspaceRoot: ws, snapshot, patchText: GOOD_PATCH, sourceTool: "cli", patchId: "../escape" }),
    ).rejects.toMatchObject({ code: "INVALID_PATCH_ID" });
    expect(await targetHash(ws)).toBe(sha256Bytes(Buffer.from(BASE_TEXT, "utf8")));
  });
});

describe("preparePatch — error hunks are rejected, target unchanged", () => {
  it("rejects a hunk whose context does not match the base (git apply --check fails)", async () => {
    const ws = await freshWorkspace();
    const rel = await writeBase(ws);
    const snapshot = await captureSnapshot(ws, rel);
    const badContext =
      "--- a/src/total.ts\n+++ b/src/total.ts\n@@ -1,3 +1,3 @@\n export function total(items: number[]) {\n-  return items.reduce((sum, item) => sum + item, 999);\n+  return items.reduce((sum, item) => sum + Math.max(0, item), 0);\n }\n";
    await expect(
      preparePatch({ workspaceRoot: ws, snapshot, patchText: badContext, sourceTool: "cli" }),
    ).rejects.toBeInstanceOf(PatchError);
    await expect(
      preparePatch({ workspaceRoot: ws, snapshot, patchText: badContext, sourceTool: "cli" }),
    ).rejects.toMatchObject({ code: "HUNK_MISMATCH" });
    expect(await targetHash(ws)).toBe(sha256Bytes(Buffer.from(BASE_TEXT, "utf8")));
  });

  it("rejects a truncated hunk (declared counts exceed the body lines)", async () => {
    const ws = await freshWorkspace();
    const truncated =
      "--- a/src/total.ts\n+++ b/src/total.ts\n@@ -1,3 +1,3 @@\n export function total(items: number[]) {\n-  return items.reduce((sum, item) => sum + item, 0);\n";
    expect(() => parseUnifiedDiff(ws, truncated)).toThrow(PatchError);
    expect(() => parseUnifiedDiff(ws, truncated)).toThrowError(/truncated/);
    const rel = await writeBase(ws);
    const snapshot = await captureSnapshot(ws, rel);
    await expect(
      preparePatch({ workspaceRoot: ws, snapshot, patchText: truncated, sourceTool: "cli" }),
    ).rejects.toMatchObject({ code: "INVALID_HUNK" });
    expect(await targetHash(ws)).toBe(sha256Bytes(Buffer.from(BASE_TEXT, "utf8")));
  });

  it("rejects a malformed hunk header and a stray body line", async () => {
    const ws = await freshWorkspace();
    const badHeader =
      "--- a/src/total.ts\n+++ b/src/total.ts\n@@ -x +y @@\n context\n";
    expect(() => parseUnifiedDiff(ws, badHeader)).toThrow(PatchError);
    const stray =
      "--- a/src/total.ts\n+++ b/src/total.ts\n@@ -1,1 +1,1 @@\n? stray line\n";
    expect(() => parseUnifiedDiff(ws, stray)).toThrow(PatchError);
  });

  it("rejects a patch for a different file than the snapshot (snapshot mismatch)", async () => {
    const ws = await freshWorkspace();
    const rel = await writeBase(ws);
    const snapshot = await captureSnapshot(ws, rel);
    const otherFilePatch = GOOD_PATCH.replaceAll("src/total.ts", "src/other.ts");
    await expect(
      preparePatch({ workspaceRoot: ws, snapshot, patchText: otherFilePatch, sourceTool: "cli" }),
    ).rejects.toMatchObject({ code: "SNAPSHOT_MISMATCH" });
    expect(await targetHash(ws)).toBe(sha256Bytes(Buffer.from(BASE_TEXT, "utf8")));
  });
});

describe("parseUnifiedDiff — path traversal is rejected", () => {
  it.each([
    ["../escape.ts", "--- a/../escape.ts\n+++ b/../escape.ts\n@@ -1,1 +1,1 @@\n-a\n+b\n"],
    ["absolute path", "--- a//etc/passwd\n+++ b//etc/passwd\n@@ -1,1 +1,1 @@\n-a\n+b\n"],
    ["dotdot inside a path", "--- a/src/../../escape.ts\n+++ b/src/../../escape.ts\n@@ -1,1 +1,1 @@\n-a\n+b\n"],
    ["Windows traversal", "--- a/..\\escape.ts\n+++ b/..\\escape.ts\n@@ -1,1 +1,1 @@\n-a\n+b\n"],
  ])("rejects %s", async (_label, patch) => {
    const ws = await freshWorkspace();
    expect(() => parseUnifiedDiff(ws, patch)).toThrow(PatchError);
  });

  it("rejects a patch containing a NUL byte", async () => {
    const ws = await freshWorkspace();
    const nulPatch = GOOD_PATCH.replace("total", "tot\0al");
    expect(() => parseUnifiedDiff(ws, nulPatch)).toThrow(PatchError);
    await expect(
      (async () => {
        const rel = await writeBase(ws);
        const snapshot = await captureSnapshot(ws, rel);
        await preparePatch({ workspaceRoot: ws, snapshot, patchText: nulPatch, sourceTool: "cli" });
      })(),
    ).rejects.toMatchObject({ code: "NUL_BYTE" });
  });
});

describe("parseUnifiedDiff — multi-file, binary, empty, rename/delete/mode-change", () => {
  it("rejects a patch touching two files", async () => {
    const ws = await freshWorkspace();
    const twoFiles =
      "diff --git a/src/total.ts b/src/total.ts\n" +
      GOOD_PATCH +
      "diff --git a/src/other.ts b/src/other.ts\n" +
      "--- a/src/other.ts\n+++ b/src/other.ts\n@@ -1,1 +1,1 @@\n-a\n+b\n";
    expect(() => parseUnifiedDiff(ws, twoFiles)).toThrow(PatchError);
    const rel = await writeBase(ws);
    const snapshot = await captureSnapshot(ws, rel);
    await expect(
      preparePatch({ workspaceRoot: ws, snapshot, patchText: twoFiles, sourceTool: "cli" }),
    ).rejects.toMatchObject({ code: "MULTI_FILE_DIFF" });
    expect(await targetHash(ws)).toBe(sha256Bytes(Buffer.from(BASE_TEXT, "utf8")));
  });

  it("rejects a binary patch (GIT binary patch and Binary files differ)", async () => {
    const ws = await freshWorkspace();
    const gitBinary =
      "diff --git a/src/total.ts b/src/total.ts\nGIT binary patch\nliteral 4\nabcd\n";
    expect(() => parseUnifiedDiff(ws, gitBinary)).toThrow(PatchError);
    const binaryFiles = "Binary files a/src/total.ts and b/src/total.ts differ\n";
    expect(() => parseUnifiedDiff(ws, binaryFiles)).toThrow(PatchError);
    const rel = await writeBase(ws);
    const snapshot = await captureSnapshot(ws, rel);
    await expect(
      preparePatch({ workspaceRoot: ws, snapshot, patchText: gitBinary, sourceTool: "cli" }),
    ).rejects.toMatchObject({ code: "BINARY_INPUT" });
    expect(await targetHash(ws)).toBe(sha256Bytes(Buffer.from(BASE_TEXT, "utf8")));
  });

  it("rejects an empty patch", async () => {
    const ws = await freshWorkspace();
    expect(() => parseUnifiedDiff(ws, "")).toThrow(PatchError);
    const rel = await writeBase(ws);
    const snapshot = await captureSnapshot(ws, rel);
    await expect(
      preparePatch({ workspaceRoot: ws, snapshot, patchText: "", sourceTool: "cli" }),
    ).rejects.toMatchObject({ code: "EMPTY_PATCH" });
    expect(await targetHash(ws)).toBe(sha256Bytes(Buffer.from(BASE_TEXT, "utf8")));
  });

  it("rejects a header-only diff with no hunks and a diff with no ---/+++ headers", async () => {
    const ws = await freshWorkspace();
    expect(() => parseUnifiedDiff(ws, "--- a/src/total.ts\n+++ b/src/total.ts\n")).toThrow(PatchError);
    expect(() => parseUnifiedDiff(ws, "@@ -1,1 +1,1 @@\n-a\n+b\n")).toThrow(PatchError);
  });

  it("rejects a patch that changes nothing (no + / - lines)", async () => {
    const ws = await freshWorkspace();
    const noChange =
      "--- a/src/total.ts\n+++ b/src/total.ts\n@@ -1,1 +1,1 @@\n export function total(items: number[]) {\n";
    expect(() => parseUnifiedDiff(ws, noChange)).toThrow(PatchError);
    const rel = await writeBase(ws);
    const snapshot = await captureSnapshot(ws, rel);
    await expect(
      preparePatch({ workspaceRoot: ws, snapshot, patchText: noChange, sourceTool: "cli" }),
    ).rejects.toMatchObject({ code: "EMPTY_PATCH" });
  });

  it.each([
    ["rename", "diff --git a/src/total.ts b/src/other.ts\nrename from src/total.ts\nrename to src/other.ts\n--- a/src/total.ts\n+++ b/src/other.ts\n@@ -1,1 +1,1 @@\n-a\n+b\n"],
    ["delete", "diff --git a/src/total.ts b/src/total.ts\ndeleted file mode 100644\n--- a/src/total.ts\n+++ /dev/null\n@@ -1,1 +1,0 @@\n-a\n"],
    ["new file", "diff --git a/src/total.ts b/src/total.ts\nnew file mode 100644\n--- /dev/null\n+++ b/src/total.ts\n@@ -0,0 +1 @@\n+a\n"],
    ["mode change", "diff --git a/src/total.ts b/src/total.ts\nold mode 100644\nnew mode 100755\n--- a/src/total.ts\n+++ b/src/total.ts\n@@ -1,1 +1,1 @@\n-a\n+b\n"],
  ])("rejects a %s patch", async (_label, patch) => {
    const ws = await freshWorkspace();
    const rel = await writeBase(ws);
    const snapshot = await captureSnapshot(ws, rel);
    await expect(
      preparePatch({ workspaceRoot: ws, snapshot, patchText: patch, sourceTool: "cli" }),
    ).rejects.toBeInstanceOf(PatchError);
    expect(await targetHash(ws)).toBe(sha256Bytes(Buffer.from(BASE_TEXT, "utf8")));
  });
});

describe("preparePatch — target file is never written, on any path", () => {
  it("leaves the target byte-for-byte unchanged across a batch of rejected patches", async () => {
    const ws = await freshWorkspace();
    const rel = await writeBase(ws);
    const snapshot = await captureSnapshot(ws, rel);
    const store = await PatchStore.create(ws, { stateRoot: await freshStateRoot() });
    const before = await readFile(join(ws, rel));
    const rejected = [
      "",
      // Context line does not match the base: git apply --check fails.
      GOOD_PATCH.replace("sum + item, 0", "sum + item, 999"),
      "not a diff at all\n",
    ];
    for (const patch of rejected) {
      await expect(
        preparePatch({ workspaceRoot: ws, snapshot, patchText: patch, sourceTool: "cli", store }),
      ).rejects.toBeInstanceOf(PatchError);
    }
    const after = await readFile(join(ws, rel));
    expect(after.equals(before)).toBe(true);
    // No staged artefacts were left behind by the failed prepares.
    expect(await store.listPatches()).toEqual([]);
  });
});

describe("parseUnifiedDiff / preparePatch — no trailing newline (T004-FIX01)", () => {
  const HEADER = "--- a/src/total.ts\n+++ b/src/total.ts\n";
  // Proposed lacks a trailing newline (base has one): the marker is the
  // hunk's final line, after the last `+` line.
  const PROPOSED_NO_NL_PATCH =
    HEADER +
    "@@ -1,2 +1,2 @@\n" +
    " line one\n" +
    "-line two\n" +
    "+line TWO\n" +
    "\\ No newline at end of file\n";
  // Base lacks a trailing newline (proposed has one): the marker sits
  // mid-hunk, after the last `-` line, before the `+` lines.
  const BASE_NO_NL_PATCH =
    HEADER +
    "@@ -1,2 +1,2 @@\n" +
    " line one\n" +
    "-line two\n" +
    "\\ No newline at end of file\n" +
    "+line TWO\n";
  // Both lack a trailing newline: one marker after the last `-` line
  // and one after the last `+` line (git's canonical encoding).
  const BOTH_NO_NL_PATCH =
    HEADER +
    "@@ -1,2 +1,2 @@\n" +
    " line one\n" +
    "-line two\n" +
    "\\ No newline at end of file\n" +
    "+line TWO\n" +
    "\\ No newline at end of file\n";

  it("parses a hunk-final marker after the last `+` line (proposed without trailing newline)", async () => {
    const ws = await freshWorkspace();
    const parsed = parseUnifiedDiff(ws, PROPOSED_NO_NL_PATCH);
    expect(parsed.hunks).toHaveLength(1);
    expect(parsed.hunks[0]).toMatchObject({ oldStart: 1, oldCount: 2, newStart: 1, newCount: 2 });
    expect(parsed.hunks[0]?.lines).toContain("\\ No newline at end of file");
  });

  it("parses a mid-hunk marker after the last `-` line (base without trailing newline)", async () => {
    const ws = await freshWorkspace();
    const parsed = parseUnifiedDiff(ws, BASE_NO_NL_PATCH);
    expect(parsed.hunks).toHaveLength(1);
    expect(parsed.hunks[0]?.lines).toContain("\\ No newline at end of file");
  });

  it("parses two markers when neither side has a trailing newline", async () => {
    const ws = await freshWorkspace();
    const parsed = parseUnifiedDiff(ws, BOTH_NO_NL_PATCH);
    expect(parsed.hunks).toHaveLength(1);
    expect(parsed.hunks[0]?.lines.filter((l) => l.startsWith("\\"))).toHaveLength(2);
  });

  it("applies all three no-newline shapes byte-exact through preparePatch (no `\\n` added)", async () => {
    const cases: Array<{ base: string; proposed: string; patch: string }> = [
      { base: "line one\nline two\n", proposed: "line one\nline TWO", patch: PROPOSED_NO_NL_PATCH },
      { base: "line one\nline two", proposed: "line one\nline TWO\n", patch: BASE_NO_NL_PATCH },
      { base: "line one\nline two", proposed: "line one\nline TWO", patch: BOTH_NO_NL_PATCH },
    ];
    for (const { base, proposed, patch } of cases) {
      const ws = await freshWorkspace();
      const rel = await writeBase(ws, base);
      const snapshot = await captureSnapshot(ws, rel);
      const prepared = await preparePatch({ workspaceRoot: ws, snapshot, patchText: patch, sourceTool: "cli" });
      expect(prepared.proposedBytes.toString("utf8")).toBe(proposed);
      expect(prepared.proposedBytes.equals(Buffer.from(proposed, "utf8"))).toBe(true);
      expect(await targetHash(ws)).toBe(sha256Bytes(Buffer.from(base, "utf8")));
    }
  });

  it("applies an empty proposal when the base lacks a trailing newline (hunk-final `-` marker)", async () => {
    const ws = await freshWorkspace();
    const rel = await writeBase(ws, "line one");
    const snapshot = await captureSnapshot(ws, rel);
    const patch = HEADER + "@@ -1,1 +0,0 @@\n-line one\n\\ No newline at end of file\n";
    const prepared = await preparePatch({ workspaceRoot: ws, snapshot, patchText: patch, sourceTool: "cli" });
    expect(prepared.proposedBytes.length).toBe(0);
    expect(await targetHash(ws)).toBe(sha256Bytes(Buffer.from("line one", "utf8")));
  });

  it("rejects a marker in the middle of a hunk (more lines of the same side follow)", async () => {
    const ws = await freshWorkspace();
    // Marker after `-b` while `-c` (old side) still follows.
    const midMinus =
      HEADER +
      "@@ -1,3 +1,3 @@\n" +
      " a\n" +
      "-b\n" +
      "\\ No newline at end of file\n" +
      "-c\n" +
      "+B\n" +
      "+C\n";
    expect(() => parseUnifiedDiff(ws, midMinus)).toThrow(PatchError);
    expect(() => parseUnifiedDiff(ws, midMinus)).toThrowError(/INVALID_HUNK|No newline/);
    // Marker after `+B` while `+C` (new side) still follows.
    const midPlus =
      HEADER +
      "@@ -1,2 +1,3 @@\n" +
      " line one\n" +
      "+line TWO\n" +
      "\\ No newline at end of file\n" +
      "+line THREE\n" +
      "-line two\n";
    expect(() => parseUnifiedDiff(ws, midPlus)).toThrow(PatchError);
    expect(() => parseUnifiedDiff(ws, midPlus)).toThrowError(/INVALID_HUNK|No newline/);
  });

  it("rejects a marker as the first hunk body line (no preceding line)", async () => {
    const ws = await freshWorkspace();
    const firstLine =
      HEADER + "@@ -1,1 +1,1 @@\n\\ No newline at end of file\n-a\n+b\n";
    expect(() => parseUnifiedDiff(ws, firstLine)).toThrow(PatchError);
    expect(() => parseUnifiedDiff(ws, firstLine)).toThrowError(/stray "\\" marker/);
  });

  it("rejects a marker after a context line, mid-hunk and at hunk end", async () => {
    const ws = await freshWorkspace();
    const midContext =
      HEADER +
      "@@ -1,3 +1,3 @@\n" +
      " line one\n" +
      " line two\n" +
      "\\ No newline at end of file\n" +
      "-line three\n" +
      "+line THREE\n";
    expect(() => parseUnifiedDiff(ws, midContext)).toThrow(PatchError);
    expect(() => parseUnifiedDiff(ws, midContext)).toThrowError(/stray "\\" marker/);
    const endContext =
      HEADER +
      "@@ -1,3 +1,3 @@\n" +
      " line one\n" +
      "-line two\n" +
      "+line TWO\n" +
      " line three\n" +
      "\\ No newline at end of file\n";
    expect(() => parseUnifiedDiff(ws, endContext)).toThrow(PatchError);
    expect(() => parseUnifiedDiff(ws, endContext)).toThrowError(/stray "\\" marker/);
  });

  it("rejects a second marker directly after a marker (no corresponding line)", async () => {
    const ws = await freshWorkspace();
    const doubleMarker =
      HEADER +
      "@@ -1,1 +1,1 @@\n" +
      "-a\n" +
      "\\ No newline at end of file\n" +
      "\\ No newline at end of file\n" +
      "+b\n";
    expect(() => parseUnifiedDiff(ws, doubleMarker)).toThrow(PatchError);
    expect(() => parseUnifiedDiff(ws, doubleMarker)).toThrowError(/stray "\\" marker/);
  });

  it("leaves the target unchanged when a misplaced marker is rejected in preparePatch", async () => {
    const ws = await freshWorkspace();
    const rel = await writeBase(ws, "a\nb\nc\n");
    const snapshot = await captureSnapshot(ws, rel);
    const midMinus =
      HEADER +
      "@@ -1,3 +1,3 @@\n" +
      " a\n" +
      "-b\n" +
      "\\ No newline at end of file\n" +
      "-c\n" +
      "+B\n" +
      "+C\n";
    await expect(
      preparePatch({ workspaceRoot: ws, snapshot, patchText: midMinus, sourceTool: "cli" }),
    ).rejects.toMatchObject({ code: "INVALID_HUNK" });
    expect(await targetHash(ws)).toBe(sha256Bytes(Buffer.from("a\nb\nc\n", "utf8")));
  });
});
