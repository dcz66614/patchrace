/**
 * P037-T003 — snapshot unit tests (Vitest).
 *
 * Coverage required by plan §5 T003 + task card:
 * fixed-sample hash, repeat-capture consistency, one-byte change -> stale,
 * snapshot immutability (later writes to the target file do not change the
 * captured record/bytes), workspace_id derivation, line-ending detection,
 * file-identity diagnostics, and T-PATH-09 semantics (same hash after
 * delete+recreate is the same version; mtime change alone is not stale).
 *
 * All fixtures are synthetic files in fresh temp directories; no real user
 * data, no network.
 */
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { sha256Bytes } from "../../src/core/hash.js";
import {
  captureSnapshot,
  computeWorkspaceId,
  detectLineEnding,
  isSnapshotStale,
  snapshotIdFor,
  verifySnapshotBytes,
  SnapshotError,
} from "../../src/core/snapshot.js";
import { SCHEMA_SNAPSHOT } from "../../src/core/types.js";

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
  await mkdir(join(ws, "src"), { recursive: true });
  return ws;
}

const BASE_TEXT =
  "export function total(items: number[]) {\n  return items.reduce((sum, item) => sum + item, 0);\n}\n";

async function writeBase(ws: string, content: string | Buffer = BASE_TEXT): Promise<string> {
  const rel = "src/total.ts";
  await writeFile(join(ws, rel), content);
  return rel;
}

describe("captureSnapshot — record shape and hash", () => {
  it("captures schema, workspace_id, relative path, hash, size, identity, encoding, line ending, timestamp", async () => {
    const ws = await freshWorkspace();
    const rel = await writeBase(ws);
    const { record, bytes } = await captureSnapshot(ws, rel);

    expect(record.schema).toBe(SCHEMA_SNAPSHOT);
    expect(record.schema).toBe("patchrace.snapshot/1");
    expect(record.relativePath).toBe("src/total.ts");
    expect(record.baseSha256).toBe(sha256Bytes(Buffer.from(BASE_TEXT, "utf8")));
    expect(record.sizeBytes).toBe(Buffer.byteLength(BASE_TEXT, "utf8"));
    expect(record.encoding).toBe("utf-8");
    expect(record.lineEnding).toBe("LF");
    expect(record.workspaceId).toBe(
      createHash("sha256").update(await realpath(ws), "utf8").digest("hex"),
    );
    expect(record.workspaceId).toBe(await computeWorkspaceId(ws));
    expect(record.snapshotId).toBe(
      snapshotIdFor(record.workspaceId, record.relativePath, record.baseSha256),
    );
    expect(record.snapshotId.startsWith("pr_")).toBe(true);
    // ISO-8601 timestamp, parseable.
    expect(Number.isNaN(Date.parse(record.capturedAt))).toBe(false);
    // File identity is present and diagnostic: numeric strings.
    expect(/^\d+$/.test(record.fileIdentity.device)).toBe(true);
    expect(/^\d+$/.test(record.fileIdentity.inodeOrFileId)).toBe(true);
    expect(/^\d+$/.test(record.fileIdentity.mtimeNs)).toBe(true);
    expect(/^\d+$/.test(record.fileIdentity.ctimeNs)).toBe(true);
    // Captured bytes are exactly the file's raw bytes.
    expect(bytes.equals(Buffer.from(BASE_TEXT, "utf8"))).toBe(true);
    expect(verifySnapshotBytes(record, bytes)).toBe(true);
  });

  it("detects CRLF line endings", async () => {
    const ws = await freshWorkspace();
    const rel = await writeBase(ws, "a\r\nb\r\n");
    const { record } = await captureSnapshot(ws, rel);
    expect(record.lineEnding).toBe("CRLF");
    expect(detectLineEnding(Buffer.from("a\nb\n"))).toBe("LF");
    expect(detectLineEnding(Buffer.from("a\r\nb\r\n"))).toBe("CRLF");
    expect(detectLineEnding(Buffer.alloc(0))).toBe("LF");
  });

  it("repeat capture of unchanged content gives the same snapshot id and hash", async () => {
    const ws = await freshWorkspace();
    const rel = await writeBase(ws);
    const first = await captureSnapshot(ws, rel);
    const second = await captureSnapshot(ws, rel);
    expect(second.record.snapshotId).toBe(first.record.snapshotId);
    expect(second.record.baseSha256).toBe(first.record.baseSha256);
    expect(second.record.sizeBytes).toBe(first.record.sizeBytes);
    expect(second.bytes.equals(first.bytes)).toBe(true);
  });
});

describe("captureSnapshot — staleness is decided by hash only (T-PATH-09)", () => {
  it("changing exactly one byte makes the snapshot stale", async () => {
    const ws = await freshWorkspace();
    const rel = await writeBase(ws);
    const { record } = await captureSnapshot(ws, rel);
    const changed = Buffer.from(BASE_TEXT, "utf8");
    changed[0] = changed[0] === 0x65 ? 0x66 : 0x65; // flip first byte
    expect(isSnapshotStale(record, changed)).toBe(true);
    expect(verifySnapshotBytes(record, changed)).toBe(false);
    expect(isSnapshotStale(record, Buffer.from(BASE_TEXT, "utf8"))).toBe(false);
  });

  it("touching mtime alone does not make the snapshot stale", async () => {
    const ws = await freshWorkspace();
    const rel = await writeBase(ws);
    const { record } = await captureSnapshot(ws, rel);
    const target = join(ws, rel);
    const later = new Date(Date.now() + 60_000);
    await utimes(target, later, later);
    const current = await readFile(target);
    expect(isSnapshotStale(record, current)).toBe(false);
    expect(verifySnapshotBytes(record, current)).toBe(true);
  });

  it("delete + recreate with identical content is the same version (same hash, same snapshot id)", async () => {
    const ws = await freshWorkspace();
    const rel = await writeBase(ws);
    const first = await captureSnapshot(ws, rel);
    await rm(join(ws, rel));
    await writeFile(join(ws, rel), BASE_TEXT);
    const second = await captureSnapshot(ws, rel);
    expect(second.record.baseSha256).toBe(first.record.baseSha256);
    expect(second.record.snapshotId).toBe(first.record.snapshotId);
    // Identity diagnostics may differ (new inode) — that must not change the verdict.
    expect(isSnapshotStale(first.record, second.bytes)).toBe(false);
  });
});

describe("captureSnapshot — immutability of the captured base", () => {
  it("later writes to the target file do not change the captured record or bytes", async () => {
    const ws = await freshWorkspace();
    const rel = await writeBase(ws);
    const captured = await captureSnapshot(ws, rel);
    const frozenHash = captured.record.baseSha256;
    const frozenBytes = Buffer.from(captured.bytes);

    await writeFile(join(ws, rel), "completely different content\n");
    // The captured snapshot still describes the old bytes...
    expect(captured.record.baseSha256).toBe(frozenHash);
    expect(captured.bytes.equals(frozenBytes)).toBe(true);
    expect(verifySnapshotBytes(captured.record, captured.bytes)).toBe(true);
    // ...and the new file content is correctly reported stale against it.
    const current = await readFile(join(ws, rel));
    expect(isSnapshotStale(captured.record, current)).toBe(true);
  });

  it("the returned record is frozen and the bytes are a private copy", async () => {
    const ws = await freshWorkspace();
    const rel = await writeBase(ws);
    const captured = await captureSnapshot(ws, rel);
    expect(Object.isFrozen(captured.record)).toBe(true);
    expect(Object.isFrozen(captured.record.fileIdentity)).toBe(true);
    // Mutating the returned buffer must not corrupt a second capture's bytes.
    captured.bytes[0] = 0x00;
    const again = await captureSnapshot(ws, rel);
    expect(again.bytes.equals(Buffer.from(BASE_TEXT, "utf8"))).toBe(true);
    expect(verifySnapshotBytes(again.record, again.bytes)).toBe(true);
  });
});

describe("captureSnapshot — fail-closed rejections (frozen T002 policy)", () => {
  it("rejects a missing file", async () => {
    const ws = await freshWorkspace();
    await expect(captureSnapshot(ws, "no-such-file.ts")).rejects.toBeInstanceOf(SnapshotError);
    await expect(captureSnapshot(ws, "no-such-file.ts")).rejects.toMatchObject({ code: "MISSING_FILE" });
  });

  it("rejects a path traversal out of the workspace", async () => {
    const ws = await freshWorkspace();
    await expect(captureSnapshot(ws, "../outside.ts")).rejects.toMatchObject({
      code: "PATH_TRAVERSAL",
    });
  });

  it("rejects a symlinked target (symlink escape)", async () => {
    const ws = await freshWorkspace();
    const outside = join(tmpdir(), "patchrace-t003-outside.txt");
    await writeFile(outside, "outside\n");
    tmpDirs.push(outside); // rm() on a file path works with force:true
    await symlink(outside, join(ws, "linked.ts"));
    await expect(captureSnapshot(ws, "linked.ts")).rejects.toMatchObject({ code: "SYMLINK" });
  });

  it("rejects binary content (NUL bytes)", async () => {
    const ws = await freshWorkspace();
    await writeFile(join(ws, "blob.bin"), Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x00, 0x01]));
    await expect(captureSnapshot(ws, "blob.bin")).rejects.toMatchObject({ code: "BINARY_INPUT" });
  });
});
