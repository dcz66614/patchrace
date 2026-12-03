/**
 * P037-T002 — path-policy unit tests (Vitest).
 *
 * Each test names the attack or invalid input it covers and asserts an
 * explicit rejection (a `PathRejectionCode`), never a silent pass.
 * Fixtures are synthetic files in a fresh temp directory per test file run;
 * no real user data, no network.
 *
 * Coverage required by plan §5 T002 + task card:
 * path traversal, absolute paths, symlink (file + directory escape),
 * hardlink, multi-file diff, binary input, directory target.
 */
import { link, lstat, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  isBinaryBuffer,
  resolveWorkspacePath,
  validateDiffTargets,
  validateExchangePeers,
  validateTargetFile,
} from "../../src/core/path-policy.js";
import { isValidTransition } from "../../src/core/types.js";

let workspace = "";

async function freshWorkspace(): Promise<string> {
  workspace = await mkdtemp(join(tmpdir(), "patchrace-t002-"));
  await writeFile(join(workspace, "src-total.ts"), "export function total(items: number[]) {\n  return items.reduce((s, i) => s + i, 0);\n}\n");
  return workspace;
}

function expectRejection(
  result: { ok: boolean; code?: string },
  code: string,
): void {
  expect(result.ok).toBe(false);
  if (!result.ok) {
    expect(result.code).toBe(code);
  }
}

describe("resolveWorkspacePath — lexical policy (no disk access)", () => {
  it("accepts a plain relative path inside the workspace", async () => {
    const ws = await freshWorkspace();
    const r = resolveWorkspacePath(ws, "src-total.ts");
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.relativePath).toBe("src-total.ts");
      expect(r.absolutePath).toBe(join(ws, "src-total.ts"));
    }
  });

  it("accepts a nested relative path and normalises ./ segments", async () => {
    const ws = await freshWorkspace();
    const r = resolveWorkspacePath(ws, "./src-total.ts");
    expect(r.ok).toBe(true);
  });

  it("rejects an absolute POSIX path", async () => {
    const ws = await freshWorkspace();
    expectRejection(resolveWorkspacePath(ws, "/etc/passwd"), "ABSOLUTE_PATH");
  });

  it("rejects a Windows drive-absolute path", async () => {
    const ws = await freshWorkspace();
    expectRejection(resolveWorkspacePath(ws, "C:\\Windows\\System32\\x.txt"), "ABSOLUTE_PATH");
  });

  it("rejects a UNC path", async () => {
    const ws = await freshWorkspace();
    expectRejection(resolveWorkspacePath(ws, "\\\\server\\share\\x.txt"), "ABSOLUTE_PATH");
  });

  it("rejects .. traversal escaping the workspace", async () => {
    const ws = await freshWorkspace();
    expectRejection(resolveWorkspacePath(ws, "../secret.txt"), "PATH_TRAVERSAL");
    expectRejection(resolveWorkspacePath(ws, "a/../../etc/passwd"), "PATH_TRAVERSAL");
  });

  it("rejects .. even when it would normalise back inside (fail closed)", async () => {
    const ws = await freshWorkspace();
    expectRejection(resolveWorkspacePath(ws, "sub/../src-total.ts"), "PATH_TRAVERSAL");
  });

  it("rejects Windows-style ..\\ traversal", async () => {
    const ws = await freshWorkspace();
    expectRejection(resolveWorkspacePath(ws, "..\\secret.txt"), "PATH_TRAVERSAL");
  });

  it("rejects a NUL byte in the path", async () => {
    const ws = await freshWorkspace();
    expectRejection(resolveWorkspacePath(ws, "a\0b.txt"), "NUL_BYTE");
  });

  it("rejects an empty path and the workspace root itself", async () => {
    const ws = await freshWorkspace();
    expectRejection(resolveWorkspacePath(ws, ""), "EMPTY_PATH");
    expectRejection(resolveWorkspacePath(ws, "."), "DIRECTORY_TARGET");
  });
});

describe("validateTargetFile — on-disk policy", () => {
  it("accepts an ordinary UTF-8 text file", async () => {
    const ws = await freshWorkspace();
    const r = await validateTargetFile(ws, "src-total.ts");
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.sizeBytes).toBeGreaterThan(0);
      expect(r.hardlinkCount).toBe(1);
    }
  });

  it("rejects a missing file", async () => {
    const ws = await freshWorkspace();
    expectRejection(await validateTargetFile(ws, "no-such-file.ts"), "MISSING_FILE");
  });

  it("rejects a directory target", async () => {
    const ws = await freshWorkspace();
    await mkdir(join(ws, "adir"));
    expectRejection(await validateTargetFile(ws, "adir"), "DIRECTORY_TARGET");
  });

  it("rejects a symlinked file (symlink escape)", async () => {
    const ws = await freshWorkspace();
    const outside = join(tmpdir(), "patchrace-t002-outside.txt");
    await writeFile(outside, "outside\n");
    await symlink(outside, join(ws, "linked.ts"));
    try {
      expectRejection(await validateTargetFile(ws, "linked.ts"), "SYMLINK");
    } finally {
      await rm(outside, { force: true });
    }
  });

  it("rejects a file reached through a symlinked directory (symlink escape)", async () => {
    const ws = await freshWorkspace();
    const outsideDir = await mkdtemp(join(tmpdir(), "patchrace-t002-outdir-"));
    await writeFile(join(outsideDir, "victim.ts"), "outside\n");
    await symlink(outsideDir, join(ws, "linkdir"));
    try {
      expectRejection(await validateTargetFile(ws, "linkdir/victim.ts"), "SYMLINK");
    } finally {
      await rm(outsideDir, { force: true, recursive: true });
    }
  });

  it("rejects a hardlinked file (nlink > 1)", async () => {
    const ws = await freshWorkspace();
    await link(join(ws, "src-total.ts"), join(ws, "alias.ts"));
    const st = await lstat(join(ws, "src-total.ts"));
    expect(st.nlink).toBe(2);
    expectRejection(await validateTargetFile(ws, "src-total.ts"), "HARDLINK");
    expectRejection(await validateTargetFile(ws, "alias.ts"), "HARDLINK");
  });

  it("rejects binary input (NUL bytes)", async () => {
    const ws = await freshWorkspace();
    await writeFile(join(ws, "blob.bin"), Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x00, 0x01]));
    expect(isBinaryBuffer(Buffer.from([0x61, 0x00]))).toBe(true);
    expect(isBinaryBuffer(Buffer.from("plain text"))).toBe(false);
    expectRejection(await validateTargetFile(ws, "blob.bin"), "BINARY_INPUT");
  });

  it("rejects a file that is not valid UTF-8", async () => {
    const ws = await freshWorkspace();
    await writeFile(join(ws, "latin1.txt"), Buffer.from([0x63, 0x61, 0x66, 0xe9]));
    expectRejection(await validateTargetFile(ws, "latin1.txt"), "NOT_UTF8_TEXT");
  });

  it("rejects a FIFO (non-regular file)", async () => {
    const ws = await freshWorkspace();
    const { execFile } = await import("node:child_process");
    await new Promise<void>((resolvePromise, rejectPromise) => {
      execFile("mkfifo", [join(ws, "pipe")], (err) => {
        if (err) rejectPromise(err);
        else resolvePromise();
      });
    });
    expectRejection(await validateTargetFile(ws, "pipe"), "NOT_REGULAR_FILE");
  });
});

describe("validateDiffTargets — diff header policy", () => {
  const singleFileDiff = [
    "diff --git a/src/total.ts b/src/total.ts",
    "--- a/src/total.ts",
    "+++ b/src/total.ts",
    "@@ -1,3 +1,3 @@",
    " export function total(items: number[]) {",
    "-  return items.reduce((sum, item) => sum + item, 0);",
    "+  return items.reduce((sum, item) => sum + Math.max(0, item), 0);",
    " }",
    "",
  ].join("\n");

  it("accepts a single-file in-place diff", async () => {
    const ws = await freshWorkspace();
    const r = validateDiffTargets(ws, singleFileDiff);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.relativePath).toBe("src/total.ts");
  });

  it("rejects a multi-file diff", async () => {
    const ws = await freshWorkspace();
    const multi = `${singleFileDiff}\ndiff --git a/src/other.ts b/src/other.ts\n--- a/src/other.ts\n+++ b/src/other.ts\n@@ -1 +1 @@\n-x\n+y\n`;
    expectRejection(validateDiffTargets(ws, multi), "MULTI_FILE_DIFF");
  });

  it("rejects a diff with two ---/+++ header pairs and no diff --git line", async () => {
    const ws = await freshWorkspace();
    const twoHeaders = [
      "--- a/src/a.ts",
      "+++ b/src/a.ts",
      "@@ -1 +1 @@",
      "-x",
      "+y",
      "--- a/src/b.ts",
      "+++ b/src/b.ts",
      "@@ -1 +1 @@",
      "-x",
      "+y",
      "",
    ].join("\n");
    expectRejection(validateDiffTargets(ws, twoHeaders), "MULTI_FILE_DIFF");
  });

  // T013 P1-01: a hunk-body deletion `-` + content `-- ...` spells `--- `
  // at column 0 (and a body addition `+` + `++ ...` spells `+++ `). Those
  // body lines are not file headers and must not be counted.
  it("accepts a diff deleting a line starting with `-- ` (T013 P1-01)", async () => {
    const ws = await freshWorkspace();
    const delComment = [
      "--- a/src/x.ts",
      "+++ b/src/x.ts",
      "@@ -1,3 +1,2 @@",
      " line1",
      "--- comment line",
      " line3",
      "",
    ].join("\n");
    const r = validateDiffTargets(ws, delComment);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.relativePath).toBe("src/x.ts");
  });

  it("accepts a diff adding a line starting with `++ ` (T013 P1-01)", async () => {
    const ws = await freshWorkspace();
    const addPlus = [
      "--- a/src/x.ts",
      "+++ b/src/x.ts",
      "@@ -1,2 +1,3 @@",
      " line1",
      "+++ added line",
      " line3",
      "",
    ].join("\n");
    const r = validateDiffTargets(ws, addPlus);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.relativePath).toBe("src/x.ts");
  });

  it("accepts `-- ` deletion and `++ ` addition across two hunks (T013 P1-01)", async () => {
    const ws = await freshWorkspace();
    const twoHunks = [
      "--- a/src/x.ts",
      "+++ b/src/x.ts",
      "@@ -1,3 +1,2 @@",
      " line1",
      "--- comment line",
      " line3",
      "@@ -5,2 +4,3 @@",
      " line5",
      "+++ added line",
      " line6",
      "",
    ].join("\n");
    const r = validateDiffTargets(ws, twoHunks);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.relativePath).toBe("src/x.ts");
  });

  it("still rejects a second file header after a hunk containing a `-- ` line (T013 P1-01)", async () => {
    const ws = await freshWorkspace();
    const secondFile = [
      "--- a/src/a.ts",
      "+++ b/src/a.ts",
      "@@ -1,3 +1,2 @@",
      " line1",
      "--- comment line",
      " line3",
      "--- a/src/b.ts",
      "+++ b/src/b.ts",
      "@@ -1 +1 @@",
      "-x",
      "+y",
      "",
    ].join("\n");
    expectRejection(validateDiffTargets(ws, secondFile), "MULTI_FILE_DIFF");
  });

  it("rejects mismatched ---/+++ headers (T013 P1-01)", async () => {
    const ws = await freshWorkspace();
    const mismatch = [
      "--- a/src/a.ts",
      "+++ b/src/b.ts",
      "@@ -1 +1 @@",
      "-x",
      "+y",
      "",
    ].join("\n");
    expectRejection(validateDiffTargets(ws, mismatch), "INVALID_DIFF");
  });

  it("rejects a binary patch", async () => {
    const ws = await freshWorkspace();
    const binary = [
      "diff --git a/img.png b/img.png",
      "index 1234567..89abcde 100644",
      "Binary files a/img.png and b/img.png differ",
      "",
    ].join("\n");
    expectRejection(validateDiffTargets(ws, binary), "BINARY_INPUT");
    const gitBinary = [
      "diff --git a/img.png b/img.png",
      "index 1234567..89abcde 100644",
      "GIT binary patch",
      "literal 4",
      "abcd",
      "",
    ].join("\n");
    expectRejection(validateDiffTargets(ws, gitBinary), "BINARY_INPUT");
  });

  it("rejects a diff whose target path traverses out of the workspace", async () => {
    const ws = await freshWorkspace();
    const traversal = [
      "diff --git a/../../etc/passwd b/../../etc/passwd",
      "--- a/../../etc/passwd",
      "+++ b/../../etc/passwd",
      "@@ -1 +1 @@",
      "-x",
      "+y",
      "",
    ].join("\n");
    expectRejection(validateDiffTargets(ws, traversal), "PATH_TRAVERSAL");
  });

  it("rejects a diff with an absolute target path", async () => {
    const ws = await freshWorkspace();
    const absolute = ["--- /etc/passwd", "+++ /etc/passwd", "@@ -1 +1 @@", "-x", "+y", ""].join("\n");
    expectRejection(validateDiffTargets(ws, absolute), "ABSOLUTE_PATH");
  });

  it("rejects rename / delete / new-file / mode-change diffs", async () => {
    const ws = await freshWorkspace();
    const rename = [
      "diff --git a/src/a.ts b/src/b.ts",
      "similarity index 90%",
      "rename from src/a.ts",
      "rename to src/b.ts",
      "--- a/src/a.ts",
      "+++ b/src/b.ts",
      "@@ -1 +1 @@",
      "-x",
      "+y",
      "",
    ].join("\n");
    expectRejection(validateDiffTargets(ws, rename), "INVALID_DIFF");
    const deleted = [
      "diff --git a/src/a.ts b/src/a.ts",
      "deleted file mode 100644",
      "--- a/src/a.ts",
      "+++ /dev/null",
      "@@ -1 +0,0 @@",
      "-x",
      "",
    ].join("\n");
    expectRejection(validateDiffTargets(ws, deleted), "INVALID_DIFF");
  });

  it("rejects an empty patch and a patch with no file headers", async () => {
    const ws = await freshWorkspace();
    expectRejection(validateDiffTargets(ws, ""), "INVALID_DIFF");
    expectRejection(validateDiffTargets(ws, "@@ -1 +1 @@\n-x\n+y\n"), "INVALID_DIFF");
  });
});

describe("validateExchangePeers — T4b guard (file ↔ directory must never reach renameat2)", () => {
  it("accepts two regular files in the same directory", async () => {
    const ws = await freshWorkspace();
    await writeFile(join(ws, "candidate.bin"), "candidate\n");
    const r = await validateExchangePeers(join(ws, "src-total.ts"), join(ws, "candidate.bin"));
    expect(r.ok).toBe(true);
  });

  it("rejects a file ↔ empty directory pair (the T4b case)", async () => {
    const ws = await freshWorkspace();
    await mkdir(join(ws, "emptydir"));
    expectRejection(
      await validateExchangePeers(join(ws, "src-total.ts"), join(ws, "emptydir")),
      "DIRECTORY_TARGET",
    );
    expectRejection(
      await validateExchangePeers(join(ws, "emptydir"), join(ws, "src-total.ts")),
      "DIRECTORY_TARGET",
    );
  });

  it("rejects a symlinked peer and a hardlinked peer", async () => {
    const ws = await freshWorkspace();
    await writeFile(join(ws, "candidate.bin"), "candidate\n");
    const outside = join(tmpdir(), "patchrace-t002-peer-outside.txt");
    await writeFile(outside, "outside\n");
    await symlink(outside, join(ws, "peer-link"));
    try {
      expectRejection(
        await validateExchangePeers(join(ws, "src-total.ts"), join(ws, "peer-link")),
        "SYMLINK",
      );
    } finally {
      await rm(outside, { force: true });
    }
    await link(join(ws, "candidate.bin"), join(ws, "candidate-alias"));
    expectRejection(
      await validateExchangePeers(join(ws, "src-total.ts"), join(ws, "candidate-alias")),
      "HARDLINK",
    );
  });

  it("rejects peers in different directories and a missing peer", async () => {
    const ws = await freshWorkspace();
    const otherDir = await mkdtemp(join(tmpdir(), "patchrace-t002-other-"));
    await writeFile(join(otherDir, "elsewhere.bin"), "elsewhere\n");
    try {
      expectRejection(
        await validateExchangePeers(join(ws, "src-total.ts"), join(otherDir, "elsewhere.bin")),
        "PATH_TRAVERSAL",
      );
    } finally {
      await rm(otherDir, { force: true, recursive: true });
    }
    expectRejection(
      await validateExchangePeers(join(ws, "src-total.ts"), join(ws, "missing.bin")),
      "MISSING_FILE",
    );
  });
});

describe("state machine — fail-closed transitions (plan §3.2)", () => {
  it("allows the happy path CAPTURED → PREPARED → CHECK → READY → COMMIT → VERIFY → APPLIED", () => {
    expect(isValidTransition("CAPTURED", "PREPARED")).toBe(true);
    expect(isValidTransition("PREPARED", "CHECK")).toBe(true);
    expect(isValidTransition("CHECK", "READY")).toBe(true);
    expect(isValidTransition("READY", "COMMIT")).toBe(true);
    expect(isValidTransition("COMMIT", "VERIFY")).toBe(true);
    expect(isValidTransition("VERIFY", "APPLIED")).toBe(true);
  });

  it("allows the stale clean-rebase loop back to CHECK via a new base capture", () => {
    expect(isValidTransition("CHECK", "STALE_BASE_ANALYSIS")).toBe(true);
    expect(isValidTransition("STALE_BASE_ANALYSIS", "CLEAN_REBASE")).toBe(true);
    expect(isValidTransition("CLEAN_REBASE", "USER_ACCEPT")).toBe(true);
    expect(isValidTransition("USER_ACCEPT", "NEW_BASE_CAPTURE")).toBe(true);
    expect(isValidTransition("NEW_BASE_CAPTURE", "CHECK")).toBe(true);
  });

  it("never lets an error, stale, conflict, or recovery state reach APPLIED", () => {
    const forbidden: Array<[Parameters<typeof isValidTransition>[0], Parameters<typeof isValidTransition>[1]]> = [
      ["CHECK", "APPLIED"],
      ["READY", "APPLIED"],
      ["COMMIT", "APPLIED"],
      ["STALE_BASE_ANALYSIS", "APPLIED"],
      ["CLEAN_REBASE", "APPLIED"],
      ["CONFLICT", "APPLIED"],
      ["USER_ACCEPT", "APPLIED"],
      ["RECOVERY_REQUIRED", "APPLIED"],
      ["RECOVERY_REQUIRED", "COMMIT"],
      ["RECOVERY_REQUIRED", "VERIFY"],
      ["UNSUPPORTED", "APPLIED"],
      ["STAGED_ONLY", "APPLIED"],
    ];
    for (const [from, to] of forbidden) {
      expect(isValidTransition(from, to)).toBe(false);
    }
  });

  it("never lets a stale base jump straight to COMMIT", () => {
    expect(isValidTransition("STALE_BASE_ANALYSIS", "COMMIT")).toBe(false);
    expect(isValidTransition("CLEAN_REBASE", "COMMIT")).toBe(false);
    expect(isValidTransition("CHECK", "COMMIT")).toBe(false);
  });
});
