/**
 * P037-T008 — Claude Code adapter tests (Vitest).
 *
 * Coverage required by plan §5 T008 + task card:
 * - Read baseline capture (PreToolUse Read stores the T003 snapshot)
 * - Write/Edit staging redirect (PreToolUse prepares + checks via
 *   T004/T005 and redirects the tool write to a staging file; the
 *   target file is never written directly)
 * - PostToolUse commit / refusal receipts (T006 provider + ApplyReceipt
 *   JSON), including stale-base conflict refusal and direct-write
 *   bypass detection
 * - Unknown tools (Bash, MCP, NotebookEdit, ...) are NEVER marked
 *   protected — they are explicitly reported as unprotected
 * - Synthetic hook fixture replay from `fixtures/hooks/claude-code/`
 *   (no real user data, no network, fresh temp workspaces)
 *
 * The hook fixtures carry a "__WORKSPACE__" placeholder that is
 * replaced with the fresh temp workspace path at load time.
 */
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  applyEditToBase,
  buildFullFileDiff,
  classifyTool,
  diffNeedsHunkFinalMarker,
  handleHookInput,
  parseHookInput,
  runHook,
  stagingPathFor,
  toWorkspaceRelative,
  type ClaudeHookInput,
  type ClaudeHookOutput,
} from "../../../src/adapters/claude-code.js";
import { sha256Bytes } from "../../../src/core/hash.js";
import { parseUnifiedDiff, preparePatch } from "../../../src/core/patch.js";
import { isValidReceipt } from "../../../src/core/receipt.js";
import { captureSnapshot } from "../../../src/core/snapshot.js";
import { PatchStore } from "../../../src/storage/store.js";

const tmpDirs: string[] = [];

afterEach(async () => {
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop() as string;
    await rm(dir, { recursive: true, force: true });
  }
});

const BASE_TEXT =
  "export function total(items: number[]) {\n  return items.reduce((sum, item) => sum + item, 0);\n}\n";
const AGENT_TEXT =
  "export function total(items: number[]) {\n  return items.reduce((sum, item) => sum + Math.max(0, item), 0);\n}\n";
/** Human edit on a different, non-adjacent line than the agent's (clean rebase). */
const HUMAN_CLEAN_TEXT =
  "export function total(items: number[]) {\n  return items.reduce((sum, item) => sum + item, 0);\n}\n\nexport const totalVersion = 1;\n";
/** Human edit on the same line the agent changes (true conflict). */
const HUMAN_CONFLICT_TEXT =
  "export function total(items: number[]) {\n  return items.reduce((sum, item) => sum + item, 1);\n}\n";

async function freshWorkspace(content: string | Buffer = BASE_TEXT): Promise<{
  ws: string;
  stateRoot: string;
}> {
  const ws = await mkdtemp(join(tmpdir(), "patchrace-t008-ws-"));
  tmpDirs.push(ws);
  await mkdir(join(ws, "src"), { recursive: true });
  await writeFile(join(ws, "src", "total.ts"), content);
  return { ws, stateRoot: join(ws, "state") };
}

async function loadFixtureRaw(name: string, ws: string): Promise<string> {
  const raw = await readFile(
    join(process.cwd(), "fixtures", "hooks", "claude-code", `${name}.json`),
    "utf8",
  );
  return raw.replaceAll("__WORKSPACE__", ws);
}

async function loadFixture(name: string, ws: string): Promise<ClaudeHookInput> {
  const parsed = parseHookInput(JSON.parse(await loadFixtureRaw(name, ws)) as unknown);
  expect(parsed.ok, `fixture ${name} must parse as a hook input`).toBe(true);
  if (!parsed.ok) throw new Error(`fixture ${name} failed to parse`);
  return parsed.input;
}

function opts(ws: string, stateRoot: string): { workspaceRoot: string; stateRoot: string } {
  return { workspaceRoot: ws, stateRoot };
}

async function targetBytes(ws: string): Promise<Buffer> {
  return readFile(join(ws, "src", "total.ts"));
}

async function openTestStore(ws: string, stateRoot: string): Promise<PatchStore> {
  return PatchStore.create(ws, { stateRoot });
}

describe("parseHookInput / classifyTool — hook wire format", () => {
  it("accepts a real PreToolUse Read fixture (article fields: hook_event_name, tool_name, tool_input, cwd, session_id)", async () => {
    const { ws } = await freshWorkspace();
    const input = await loadFixture("pre-read", ws);
    expect(input.hookEventName).toBe("PreToolUse");
    expect(input.toolName).toBe("Read");
    expect(input.cwd).toBe(ws);
    expect(input.sessionId).toBe("fixture-session-read-001");
  });

  it("rejects a missing tool_name and an unknown hook event (fail closed)", () => {
    expect(parseHookInput({ hook_event_name: "PreToolUse", cwd: "/tmp", tool_input: {} }).ok).toBe(
      false,
    );
    expect(
      parseHookInput({
        hook_event_name: "SessionStart",
        tool_name: "Read",
        tool_input: {},
        cwd: "/tmp",
      }).ok,
    ).toBe(false);
    expect(parseHookInput("not an object").ok).toBe(false);
  });

  it("supports only Read/Write/Edit; Bash, MCP, NotebookEdit, MultiEdit, Glob are explicitly unsupported", () => {
    for (const tool of ["Read", "Write", "Edit"]) {
      expect(classifyTool(tool).supported).toBe(true);
    }
    for (const tool of [
      "Bash",
      "Glob",
      "Grep",
      "Task",
      "NotebookEdit",
      "MultiEdit",
      "TodoWrite",
      "WebFetch",
      "mcp__memory__create_entities",
      "mcp__anything__do",
      "",
      "write",
    ]) {
      expect(classifyTool(tool).supported).toBe(false);
    }
  });
});

describe("toWorkspaceRelative — dot-dot filenames (T013-FIX04 / P2-03)", () => {
  it("accepts a legal filename starting with two dots: ..foo", () => {
    expect(toWorkspaceRelative("/tmp/ws", "/tmp/ws/..foo")).toBe("..foo");
  });

  it("accepts a legal nested path under a dot-dot filename: ..foo/bar.ts", () => {
    expect(toWorkspaceRelative("/tmp/ws", "/tmp/ws/..foo/bar.ts")).toBe("..foo/bar.ts");
  });

  it("still rejects a true escape: ../secret", () => {
    expect(toWorkspaceRelative("/tmp/ws", "/tmp/ws/../secret")).toBeNull();
  });

  it("still rejects a true escape via an inner traversal: a/../../secret", () => {
    expect(toWorkspaceRelative("/tmp/ws", "/tmp/ws/a/../../secret")).toBeNull();
  });

  it("still rejects the workspace root itself and the bare parent segment", () => {
    expect(toWorkspaceRelative("/tmp/ws", "/tmp/ws")).toBeNull();
    expect(toWorkspaceRelative("/tmp/ws", "/tmp/ws/..")).toBeNull();
  });

  it("accepts an ordinary nested path", () => {
    expect(toWorkspaceRelative("/tmp/ws", "/tmp/ws/src/total.ts")).toBe("src/total.ts");
  });
});

describe("buildFullFileDiff / applyEditToBase — patch derivation", () => {
  it("builds a full-file diff the frozen T004 parser accepts, and null for identical bytes", async () => {
    const { ws } = await freshWorkspace();
    const diff = buildFullFileDiff("src/total.ts", Buffer.from(BASE_TEXT), Buffer.from(AGENT_TEXT));
    expect(diff).not.toBeNull();
    const parsed = parseUnifiedDiff(ws, diff as string);
    expect(parsed.relativePath).toBe("src/total.ts");
    expect(parsed.hunks).toHaveLength(1);
    expect(buildFullFileDiff("src/total.ts", Buffer.from(BASE_TEXT), Buffer.from(BASE_TEXT))).toBe(
      null,
    );
  });

  it("builds a diff when only the base lacks a trailing newline (mid-hunk `-` marker, parses)", async () => {
    const { ws } = await freshWorkspace();
    const base = Buffer.from("line one\nline two", "utf8");
    const proposed = Buffer.from("line one\nline TWO\n", "utf8");
    expect(diffNeedsHunkFinalMarker(base, proposed)).toBe(false);
    const diff = buildFullFileDiff("src/total.ts", base, proposed);
    expect(diff).not.toBeNull();
    expect(diff as string).toContain("\\ No newline at end of file");
    expect(diff as string).toMatch(/\n$/);
    expect(parseUnifiedDiff(ws, diff as string).hunks).toHaveLength(1);
  });

  it("diffNeedsHunkFinalMarker flags proposals whose canonical diff needs a hunk-final marker (representable since T004-FIX01)", () => {
    // Proposed without a trailing newline: its final `+` line needs a
    // hunk-final marker, which is git's canonical encoding. The
    // predicate still reports it; since T004-FIX01 the parser consumes
    // the marker, so it no longer gates staging.
    expect(
      diffNeedsHunkFinalMarker(
        Buffer.from("line one\nline two\n", "utf8"),
        Buffer.from("line one\nline TWO", "utf8"),
      ),
    ).toBe(true);
    // Empty proposal with a base that lacks a trailing newline: same.
    expect(
      diffNeedsHunkFinalMarker(Buffer.from("line one", "utf8"), Buffer.from("")),
    ).toBe(true);
    // Empty proposal with a base that ends with a newline: fine.
    expect(
      diffNeedsHunkFinalMarker(Buffer.from("line one\n", "utf8"), Buffer.from("")),
    ).toBe(false);
    // Identical bytes: no diff at all.
    expect(
      diffNeedsHunkFinalMarker(
        Buffer.from("line one", "utf8"),
        Buffer.from("line one", "utf8"),
      ),
    ).toBe(false);
  });

  it("builds a diff for an empty proposal when the base ends with a newline", async () => {
    const { ws } = await freshWorkspace();
    const base = Buffer.from("line one\n", "utf8");
    const diff = buildFullFileDiff("src/total.ts", base, Buffer.from(""));
    expect(diff).not.toBeNull();
    expect(diff as string).toContain("@@ -1,1 +0,0 @@");
    expect(parseUnifiedDiff(ws, diff as string).hunks).toHaveLength(1);
  });

  it("builds a diff for an empty base file (@@ -0,0 ... @@)", async () => {
    const { ws } = await freshWorkspace();
    const diff = buildFullFileDiff("src/total.ts", Buffer.from(""), Buffer.from(AGENT_TEXT));
    expect(diff).toContain("@@ -0,0 +1,3 @@");
    expect(parseUnifiedDiff(ws, diff as string).hunks).toHaveLength(1);
  });

  it("builds a diff with a hunk-final marker when the proposal lacks a trailing newline (T004-FIX01)", async () => {
    const { ws } = await freshWorkspace();
    // Base ends with a newline, proposal does not: one trailing marker
    // after the last `+` line; the fixed parser accepts it and
    // preparePatch reproduces the exact bytes (no `\n` appended).
    const diff = buildFullFileDiff(
      "src/total.ts",
      Buffer.from("line one\nline two\n", "utf8"),
      Buffer.from("line one\nline TWO", "utf8"),
    );
    expect(diff).not.toBeNull();
    expect(diff as string).toContain("\\ No newline at end of file");
    expect((diff as string).trimEnd().endsWith("\\ No newline at end of file")).toBe(true);
    expect(parseUnifiedDiff(ws, diff as string).hunks).toHaveLength(1);
    const rel = "src/total.ts";
    await writeFile(join(ws, rel), "line one\nline two\n");
    const snapshot = await captureSnapshot(ws, rel);
    const prepared = await preparePatch({
      workspaceRoot: ws,
      snapshot,
      patchText: diff as string,
      sourceTool: "claude-code",
    });
    expect(prepared.proposedBytes.toString("utf8")).toBe("line one\nline TWO");
    // Both sides lack a trailing newline: two markers, one mid-hunk
    // after `-`, one hunk-final after `+`.
    const both = buildFullFileDiff(
      "src/total.ts",
      Buffer.from("line one\nline two", "utf8"),
      Buffer.from("line one\nline TWO", "utf8"),
    );
    expect(both).not.toBeNull();
    expect((both as string).match(/\\ No newline at end of file/g)).toHaveLength(2);
    expect(parseUnifiedDiff(ws, both as string).hunks).toHaveLength(1);
  });

  it("builds a diff with a hunk-final `-` marker for an empty proposal when the base lacks a trailing newline", async () => {
    const { ws } = await freshWorkspace();
    const diff = buildFullFileDiff("src/total.ts", Buffer.from("line one", "utf8"), Buffer.from(""));
    expect(diff).not.toBeNull();
    expect(diff as string).toContain("@@ -1,1 +0,0 @@");
    expect((diff as string).trimEnd().endsWith("\\ No newline at end of file")).toBe(true);
    expect(parseUnifiedDiff(ws, diff as string).hunks).toHaveLength(1);
  });

  it("applyEditToBase replaces the first occurrence, all with replaceAll, and refuses a missing/empty old_string", () => {
    expect(applyEditToBase(BASE_TEXT, "item, 0", "item, 9", false)).toEqual({
      ok: true,
      text: BASE_TEXT.replace("item, 0", "item, 9"),
    });
    expect(applyEditToBase("a-a-a", "a", "b", true)).toEqual({ ok: true, text: "b-b-b" });
    expect(applyEditToBase(BASE_TEXT, "not present", "x", false).ok).toBe(false);
    expect(applyEditToBase(BASE_TEXT, "", "x", false).ok).toBe(false);
  });
});

describe("PreToolUse Read — baseline capture", () => {
  it("captures and stores the baseline snapshot; target unchanged", async () => {
    const { ws, stateRoot } = await freshWorkspace();
    const input = await loadFixture("pre-read", ws);
    const result = await handleHookInput(input, opts(ws, stateRoot));
    expect(result.exitCode).toBe(0);
    const out = result.output as ClaudeHookOutput;
    expect(out.decision).toBe("approve");
    expect(out.patchrace.protected).toBe(true);
    expect(out.patchrace.coverage).toBe("read-baseline");
    expect(out.patchrace.snapshotId).toMatch(/^pr_[0-9a-f]{32}$/);
    expect(out.patchrace.baseSha256).toBe(sha256Bytes(Buffer.from(BASE_TEXT)));
    const store = await openTestStore(ws, stateRoot);
    const snap = await store.readSnapshot(out.patchrace.snapshotId as string);
    expect(snap.record.relativePath).toBe("src/total.ts");
    expect(snap.bytes.toString("utf8")).toBe(BASE_TEXT);
    expect((await targetBytes(ws)).toString("utf8")).toBe(BASE_TEXT);
  });

  it("a Read of a missing file is approved but explicitly unprotected (no baseline)", async () => {
    const { ws, stateRoot } = await freshWorkspace();
    const input = await loadFixture("pre-read", ws);
    await rm(join(ws, "src", "total.ts"));
    const result = await handleHookInput(input, opts(ws, stateRoot));
    expect(result.exitCode).toBe(0);
    const out = result.output as ClaudeHookOutput;
    expect(out.decision).toBe("approve");
    expect(out.patchrace.protected).toBe(false);
    expect(out.patchrace.coverage).toBe("read-baseline-failed");
  });
});

describe("PreToolUse Write/Edit — staged redirect", () => {
  it("Write with a fresh baseline is staged and redirected to a staging file (target untouched)", async () => {
    const { ws, stateRoot } = await freshWorkspace();
    await handleHookInput(await loadFixture("pre-read", ws), opts(ws, stateRoot));
    const result = await handleHookInput(await loadFixture("pre-write", ws), opts(ws, stateRoot));
    expect(result.exitCode).toBe(0);
    const out = result.output as ClaudeHookOutput;
    expect(out.decision).toBe("approve");
    expect(out.patchrace.protected).toBe(true);
    expect(out.patchrace.coverage).toBe("staged-redirect");
    expect(out.patchrace.patchId).toMatch(/^pp_[0-9a-f]{32}$/);
    const stagingPath = out.patchrace.stagingPath as string;
    expect(out.updatedInput?.file_path).toBe(stagingPath);
    // The staging file holds the BASE bytes so the tool's write lands there, not on the target.
    expect((await readFile(stagingPath)).toString("utf8")).toBe(BASE_TEXT);
    const store = await openTestStore(ws, stateRoot);
    expect((await store.readPatchFile(out.patchrace.patchId as string, "proposed.bin")).toString("utf8")).toBe(
      AGENT_TEXT,
    );
    expect(await store.hasPatchFile(out.patchrace.patchId as string, "patch.diff")).toBe(true);
    expect((await targetBytes(ws)).toString("utf8")).toBe(BASE_TEXT);
  });

  it("Edit with a fresh baseline is staged and redirected, preserving old/new_string in updatedInput", async () => {
    const { ws, stateRoot } = await freshWorkspace();
    await handleHookInput(await loadFixture("pre-read", ws), opts(ws, stateRoot));
    const result = await handleHookInput(await loadFixture("pre-edit", ws), opts(ws, stateRoot));
    const out = result.output as ClaudeHookOutput;
    expect(out.decision).toBe("approve");
    expect(out.patchrace.coverage).toBe("staged-redirect");
    expect(out.updatedInput?.old_string).toBe(
      "  return items.reduce((sum, item) => sum + item, 0);",
    );
    expect(out.updatedInput?.new_string).toBe(
      "  return items.reduce((sum, item) => sum + Math.max(0, item), 0);",
    );
    expect((await targetBytes(ws)).toString("utf8")).toBe(BASE_TEXT);
  });

  it("Write with no baseline is BLOCKED (target untouched)", async () => {
    const { ws, stateRoot } = await freshWorkspace();
    const result = await handleHookInput(await loadFixture("pre-write", ws), opts(ws, stateRoot));
    const out = result.output as ClaudeHookOutput;
    expect(result.exitCode).toBe(0);
    expect(out.decision).toBe("block");
    expect(out.patchrace.coverage).toBe("no-baseline");
    expect(out.patchrace.protected).toBe(true);
    expect(out.reason).toContain("Read tool");
    expect((await targetBytes(ws)).toString("utf8")).toBe(BASE_TEXT);
  });

  it("Write whose content is identical to the baseline is a no-op approval (nothing staged)", async () => {
    const { ws, stateRoot } = await freshWorkspace();
    await handleHookInput(await loadFixture("pre-read", ws), opts(ws, stateRoot));
    const result = await handleHookInput(
      await loadFixture("pre-write-identical", ws),
      opts(ws, stateRoot),
    );
    const out = result.output as ClaudeHookOutput;
    expect(out.decision).toBe("approve");
    expect(out.patchrace.coverage).toBe("noop-identical");
    expect(out.updatedInput).toBeUndefined();
  });

  it("Write to a path that does not exist yet is allowed but explicitly UNPROTECTED (new-file create)", async () => {
    const { ws, stateRoot } = await freshWorkspace();
    await rm(join(ws, "src", "total.ts"));
    const result = await handleHookInput(await loadFixture("pre-write", ws), opts(ws, stateRoot));
    const out = result.output as ClaudeHookOutput;
    expect(out.decision).toBe("approve");
    expect(out.patchrace.protected).toBe(false);
    expect(out.patchrace.coverage).toBe("new-file-create");
    await expect(stat(join(ws, "src", "total.ts"))).rejects.toThrow();
  });

  it("Edit whose old_string is absent from the base is BLOCKED", async () => {
    const { ws, stateRoot } = await freshWorkspace();
    await handleHookInput(await loadFixture("pre-read", ws), opts(ws, stateRoot));
    const result = await handleHookInput(
      await loadFixture("pre-edit-missing-old", ws),
      opts(ws, stateRoot),
    );
    const out = result.output as ClaudeHookOutput;
    expect(out.decision).toBe("block");
    expect(out.patchrace.coverage).toBe("prepare-refused");
    expect((await targetBytes(ws)).toString("utf8")).toBe(BASE_TEXT);
  });

  it("stale base with a non-overlapping human edit is BLOCKED (clean rebase candidate, never auto-applied)", async () => {
    const { ws, stateRoot } = await freshWorkspace();
    await handleHookInput(await loadFixture("pre-read", ws), opts(ws, stateRoot));
    await writeFile(join(ws, "src", "total.ts"), HUMAN_CLEAN_TEXT);
    const result = await handleHookInput(await loadFixture("pre-write", ws), opts(ws, stateRoot));
    const out = result.output as ClaudeHookOutput;
    expect(out.decision).toBe("block");
    expect(out.patchrace.coverage).toBe("check-refused");
    expect(out.reason).toContain("STALE_BASE_CLEAN_REBASE");
    expect(out.patchrace.patchId).toMatch(/^pp_[0-9a-f]{32}$/);
    expect((await targetBytes(ws)).toString("utf8")).toBe(HUMAN_CLEAN_TEXT);
  });

  it("stale base with an overlapping human edit is BLOCKED (conflict); target byte-identical", async () => {
    const { ws, stateRoot } = await freshWorkspace();
    await handleHookInput(await loadFixture("pre-read", ws), opts(ws, stateRoot));
    await writeFile(join(ws, "src", "total.ts"), HUMAN_CONFLICT_TEXT);
    const result = await handleHookInput(await loadFixture("pre-write", ws), opts(ws, stateRoot));
    const out = result.output as ClaudeHookOutput;
    expect(out.decision).toBe("block");
    expect(out.patchrace.coverage).toBe("check-refused");
    expect(out.reason).toContain("STALE_BASE_CONFLICT");
    expect((await targetBytes(ws)).toString("utf8")).toBe(HUMAN_CONFLICT_TEXT);
  });

  it("a Write to a path outside the workspace is BLOCKED (path-rejected)", async () => {
    const { ws, stateRoot } = await freshWorkspace();
    const input = await loadFixture("pre-write", ws);
    input.toolInput.file_path = "/etc/passwd";
    const result = await handleHookInput(input, opts(ws, stateRoot));
    const out = result.output as ClaudeHookOutput;
    expect(out.decision).toBe("block");
    expect(out.patchrace.coverage).toBe("path-rejected");
  });
});

describe("PreToolUse unknown tools — never marked protected", () => {
  it.each(["pre-bash", "pre-mcp"])(
    "fixture %s: approved passthrough, protected:false, coverage unsupported-tool",
    async (name) => {
      const { ws, stateRoot } = await freshWorkspace();
      const result = await handleHookInput(await loadFixture(name, ws), opts(ws, stateRoot));
      const out = result.output as ClaudeHookOutput;
      expect(result.exitCode).toBe(0);
      expect(out.decision).toBe("approve");
      expect(out.patchrace.protected).toBe(false);
      expect(out.patchrace.coverage).toBe("unsupported-tool");
      expect(out.reason).toContain("does NOT protect");
      expect(out.patchrace.unprotectedChannels?.join(" ")).toContain("Bash");
    },
  );

  it("NotebookEdit / MultiEdit / Glob are unprotected too", async () => {
    const { ws, stateRoot } = await freshWorkspace();
    for (const tool of ["NotebookEdit", "MultiEdit", "Glob", "mcp__memory__search"]) {
      const input: ClaudeHookInput = {
        hookEventName: "PreToolUse",
        toolName: tool,
        toolInput: { file_path: join(ws, "src", "total.ts") },
        cwd: ws,
      };
      const result = await handleHookInput(input, opts(ws, stateRoot));
      const out = result.output as ClaudeHookOutput;
      expect(out.patchrace.protected).toBe(false);
      expect(out.patchrace.coverage).toBe("unsupported-tool");
    }
  });
});

describe("PostToolUse Write/Edit — commit / refuse / bypass", () => {
  async function redirectWrite(ws: string, stateRoot: string): Promise<string> {
    await handleHookInput(await loadFixture("pre-read", ws), opts(ws, stateRoot));
    const pre = await handleHookInput(await loadFixture("pre-write", ws), opts(ws, stateRoot));
    const stagingPath = (pre.output as ClaudeHookOutput).patchrace.stagingPath as string;
    expect(stagingPath).toContain(".staging");
    return stagingPath;
  }

  it("redirected Write commits through T006 and returns a valid ApplyReceipt; staging removed", async () => {
    const { ws, stateRoot } = await freshWorkspace();
    const stagingPath = await redirectWrite(ws, stateRoot);
    // Simulate the tool honouring the redirect: it writes the agent content to staging.
    await writeFile(stagingPath, AGENT_TEXT);
    const result = await handleHookInput(await loadFixture("post-write", ws), opts(ws, stateRoot));
    const out = result.output as ClaudeHookOutput;
    expect(result.exitCode).toBe(0);
    expect(out.patchrace.protected).toBe(true);
    expect(out.patchrace.coverage).toBe("committed");
    expect(isValidReceipt(out.patchrace.receipt)).toBe(true);
    expect(out.patchrace.receipt?.decision).toBe("OK");
    expect(out.patchrace.receipt?.appliedSha256).toBe(sha256Bytes(Buffer.from(AGENT_TEXT)));
    expect(out.patchrace.receipt?.displacedSha256).toBe(sha256Bytes(Buffer.from(BASE_TEXT)));
    expect(out.patchrace.receipt?.targetUnchanged).toBe(false);
    expect((await targetBytes(ws)).toString("utf8")).toBe(AGENT_TEXT);
    await expect(stat(stagingPath)).rejects.toThrow();
  });

  it("redirected Edit commits end to end", async () => {
    const { ws, stateRoot } = await freshWorkspace();
    await handleHookInput(await loadFixture("pre-read", ws), opts(ws, stateRoot));
    const pre = await handleHookInput(await loadFixture("pre-edit", ws), opts(ws, stateRoot));
    const stagingPath = (pre.output as ClaudeHookOutput).patchrace.stagingPath as string;
    await writeFile(stagingPath, AGENT_TEXT);
    const result = await handleHookInput(await loadFixture("post-edit", ws), opts(ws, stateRoot));
    const out = result.output as ClaudeHookOutput;
    expect(out.patchrace.coverage).toBe("committed");
    expect(out.patchrace.receipt?.decision).toBe("OK");
    expect((await targetBytes(ws)).toString("utf8")).toBe(AGENT_TEXT);
  });

  it("stale base at PostToolUse time refuses with a check receipt; human version intact", async () => {
    const { ws, stateRoot } = await freshWorkspace();
    const stagingPath = await redirectWrite(ws, stateRoot);
    await writeFile(stagingPath, AGENT_TEXT);
    // Human edits the target after PreToolUse staged the write.
    await writeFile(join(ws, "src", "total.ts"), HUMAN_CONFLICT_TEXT);
    const result = await handleHookInput(await loadFixture("post-write", ws), opts(ws, stateRoot));
    const out = result.output as ClaudeHookOutput;
    expect(out.patchrace.protected).toBe(true);
    expect(out.patchrace.coverage).toBe("commit-refused");
    expect(isValidReceipt(out.patchrace.receipt)).toBe(true);
    expect(out.patchrace.receipt?.decision).toBe("STALE_BASE_CONFLICT");
    expect(out.patchrace.receipt?.targetUnchanged).toBe(true);
    expect((await targetBytes(ws)).toString("utf8")).toBe(HUMAN_CONFLICT_TEXT);
  });

  it("a tool that ignores the redirect and writes the target directly is reported as an UNPROTECTED bypass (no receipt)", async () => {
    const { ws, stateRoot } = await freshWorkspace();
    await redirectWrite(ws, stateRoot);
    // Tool writes the target directly; staging still holds the base.
    await writeFile(join(ws, "src", "total.ts"), AGENT_TEXT);
    const before = await targetBytes(ws);
    const result = await handleHookInput(await loadFixture("post-write", ws), opts(ws, stateRoot));
    const out = result.output as ClaudeHookOutput;
    expect(out.patchrace.protected).toBe(false);
    expect(out.patchrace.coverage).toBe("direct-write-bypass");
    expect(out.patchrace.receipt).toBeUndefined();
    expect(out.reason).toContain("DIRECT-WRITE BYPASS");
    // The hook itself changed nothing: the direct content is exactly what the tool wrote.
    expect(await targetBytes(ws)).toEqual(before);
  });

  it("PostToolUse with no staged write (PreToolUse not installed) is unprotected, no receipt", async () => {
    const { ws, stateRoot } = await freshWorkspace();
    await handleHookInput(await loadFixture("pre-read", ws), opts(ws, stateRoot));
    const result = await handleHookInput(await loadFixture("post-write", ws), opts(ws, stateRoot));
    const out = result.output as ClaudeHookOutput;
    expect(out.patchrace.protected).toBe(false);
    expect(out.patchrace.coverage).toBe("no-staged-write");
    expect(out.patchrace.receipt).toBeUndefined();
    expect((await targetBytes(ws)).toString("utf8")).toBe(BASE_TEXT);
  });

  it("PostToolUse with no baseline at all is unprotected (no-baseline)", async () => {
    const { ws, stateRoot } = await freshWorkspace();
    const result = await handleHookInput(await loadFixture("post-write", ws), opts(ws, stateRoot));
    const out = result.output as ClaudeHookOutput;
    expect(out.patchrace.protected).toBe(false);
    expect(out.patchrace.coverage).toBe("no-baseline");
  });

  it("PostToolUse for an unknown tool is unprotected; PostToolUse Read reports nothing to commit", async () => {
    const { ws, stateRoot } = await freshWorkspace();
    const bash = await loadFixture("pre-bash", ws);
    const postBash: ClaudeHookInput = { ...bash, hookEventName: "PostToolUse" };
    const r1 = await handleHookInput(postBash, opts(ws, stateRoot));
    expect((r1.output as ClaudeHookOutput).patchrace.protected).toBe(false);
    expect((r1.output as ClaudeHookOutput).patchrace.coverage).toBe("unsupported-tool");
    const read = await loadFixture("pre-read", ws);
    const postRead: ClaudeHookInput = { ...read, hookEventName: "PostToolUse" };
    const r2 = await handleHookInput(postRead, opts(ws, stateRoot));
    expect((r2.output as ClaudeHookOutput).patchrace.protected).toBe(false);
  });

  it("a proposal with no trailing newline stages and commits byte-exact end to end (T004-FIX01)", async () => {
    // Both base and proposal lack a trailing newline: the canonical
    // diff carries two markers (one mid-hunk, one hunk-final). The
    // write must stage, commit, and land byte-exact — no `\n` added.
    const base = "line one\nline two";
    const agent = "line one\nline TWO";
    const { ws, stateRoot } = await freshWorkspace(base);
    await handleHookInput(await loadFixture("pre-read", ws), opts(ws, stateRoot));
    const writeInput = await loadFixture("pre-write", ws);
    writeInput.toolInput.content = agent;
    const pre = await handleHookInput(writeInput, opts(ws, stateRoot));
    const preOut = pre.output as ClaudeHookOutput;
    expect(preOut.decision).toBe("approve");
    expect(preOut.patchrace.coverage).toBe("staged-redirect");
    const stagingPath = preOut.patchrace.stagingPath as string;
    await writeFile(stagingPath, agent);
    const postInput = await loadFixture("post-write", ws);
    postInput.toolInput.content = agent;
    const post = await handleHookInput(postInput, opts(ws, stateRoot));
    const out = post.output as ClaudeHookOutput;
    expect(out.patchrace.coverage).toBe("committed");
    expect(isValidReceipt(out.patchrace.receipt)).toBe(true);
    expect(out.patchrace.receipt?.decision).toBe("OK");
    expect(out.patchrace.receipt?.appliedSha256).toBe(sha256Bytes(Buffer.from(agent)));
    expect(out.patchrace.receipt?.displacedSha256).toBe(sha256Bytes(Buffer.from(base)));
    expect(await targetBytes(ws)).toEqual(Buffer.from(agent, "utf8"));
    await expect(stat(stagingPath)).rejects.toThrow();
  });

  it("a proposal without a trailing newline commits byte-exact when the base ends with one (T004-FIX01)", async () => {
    const base = "line one\nline two\n";
    const agent = "line one\nline TWO";
    const { ws, stateRoot } = await freshWorkspace(base);
    await handleHookInput(await loadFixture("pre-read", ws), opts(ws, stateRoot));
    const writeInput = await loadFixture("pre-write", ws);
    writeInput.toolInput.content = agent;
    const pre = await handleHookInput(writeInput, opts(ws, stateRoot));
    expect((pre.output as ClaudeHookOutput).patchrace.coverage).toBe("staged-redirect");
    const stagingPath = (pre.output as ClaudeHookOutput).patchrace.stagingPath as string;
    await writeFile(stagingPath, agent);
    const postInput = await loadFixture("post-write", ws);
    postInput.toolInput.content = agent;
    const post = await handleHookInput(postInput, opts(ws, stateRoot));
    expect((post.output as ClaudeHookOutput).patchrace.coverage).toBe("committed");
    expect(await targetBytes(ws)).toEqual(Buffer.from(agent, "utf8"));
  });

  it("a base without a trailing newline commits byte-exact when the proposal ends with one", async () => {
    const base = "line one\nline two";
    const agent = "line one\nline TWO\n";
    const { ws, stateRoot } = await freshWorkspace(base);
    await handleHookInput(await loadFixture("pre-read", ws), opts(ws, stateRoot));
    const writeInput = await loadFixture("pre-write", ws);
    writeInput.toolInput.content = agent;
    const pre = await handleHookInput(writeInput, opts(ws, stateRoot));
    const stagingPath = (pre.output as ClaudeHookOutput).patchrace.stagingPath as string;
    await writeFile(stagingPath, agent);
    const postInput = await loadFixture("post-write", ws);
    postInput.toolInput.content = agent;
    const post = await handleHookInput(postInput, opts(ws, stateRoot));
    expect((post.output as ClaudeHookOutput).patchrace.coverage).toBe("committed");
    expect((await targetBytes(ws)).toString("utf8")).toBe(agent);
  });

  it("empty base file: Write round-trips through redirect + commit", async () => {
    const { ws, stateRoot } = await freshWorkspace("");
    await handleHookInput(await loadFixture("pre-read", ws), opts(ws, stateRoot));
    const writeInput = await loadFixture("pre-write", ws);
    const pre = await handleHookInput(writeInput, opts(ws, stateRoot));
    const stagingPath = (pre.output as ClaudeHookOutput).patchrace.stagingPath as string;
    await writeFile(stagingPath, AGENT_TEXT);
    const post = await handleHookInput(await loadFixture("post-write", ws), opts(ws, stateRoot));
    expect((post.output as ClaudeHookOutput).patchrace.coverage).toBe("committed");
    expect((await targetBytes(ws)).toString("utf8")).toBe(AGENT_TEXT);
  });
});

describe("runHook — stdin/stdout/exit-code contract", () => {
  it("malformed stdin blocks PreToolUse (exit 2, no stdout) but only reports PostToolUse (exit 0, unprotected JSON)", async () => {
    const pre = await runHook(["--hook-event", "PreToolUse"], "{not json");
    expect(pre.exitCode).toBe(2);
    expect(pre.stdout).toBe("");
    expect(pre.stderr).toContain("not valid JSON");
    const post = await runHook(["--hook-event", "PostToolUse"], "{not json");
    expect(post.exitCode).toBe(0);
    const out = JSON.parse(post.stdout) as ClaudeHookOutput;
    expect(out.patchrace.protected).toBe(false);
    expect(out.patchrace.coverage).toBe("hook-error");
  });

  it("an event mismatch between argv and stdin fails closed (exit 2 for PreToolUse)", async () => {
    const { ws } = await freshWorkspace();
    const raw = await loadFixtureRaw("post-write", ws);
    const result = await runHook(["--hook-event", "PreToolUse"], raw);
    expect(result.exitCode).toBe(2);
    expect(result.stderr).toContain("mismatch");
  });

  it("a well-formed PreToolUse Read via runHook returns exit 0 with one JSON line", async () => {
    const { ws, stateRoot } = await freshWorkspace();
    const raw = await loadFixtureRaw("pre-read", ws);
    const result = await runHook(["--hook-event", "PreToolUse"], raw, opts(ws, stateRoot));
    expect(result.exitCode).toBe(0);
    const out = JSON.parse(result.stdout) as ClaudeHookOutput;
    expect(out.patchrace.coverage).toBe("read-baseline");
  });
});

describe("examples/claude-code-settings.json — usable settings example", () => {
  it("parses and wires PreToolUse (*) and PostToolUse (Write|Edit) to the compiled adapter entry point", async () => {
    const raw = await readFile(
      join(process.cwd(), "examples", "claude-code-settings.json"),
      "utf8",
    );
    const settings = JSON.parse(raw) as {
      hooks: Record<string, Array<{ matcher: string; hooks: Array<{ type: string; command: string }> }>>;
    };
    const pre = settings.hooks.PreToolUse as Array<{
      matcher: string;
      hooks: Array<{ type: string; command: string }>;
    }>;
    const post = settings.hooks.PostToolUse as Array<{
      matcher: string;
      hooks: Array<{ type: string; command: string }>;
    }>;
    expect(pre).toHaveLength(1);
    expect(pre[0]?.matcher).toBe("*");
    expect(pre[0]?.hooks[0]?.type).toBe("command");
    expect(pre[0]?.hooks[0]?.command).toContain("dist/src/adapters/claude-code.js");
    expect(pre[0]?.hooks[0]?.command).toContain("--hook-event PreToolUse");
    expect(post).toHaveLength(1);
    expect(post[0]?.matcher).toBe("Write|Edit");
    expect(post[0]?.hooks[0]?.type).toBe("command");
    expect(post[0]?.hooks[0]?.command).toContain("dist/src/adapters/claude-code.js");
    expect(post[0]?.hooks[0]?.command).toContain("--hook-event PostToolUse");
  });

  it("the staging path helper stays inside the state dir (never the workspace)", async () => {
    const { ws, stateRoot } = await freshWorkspace();
    const store = await openTestStore(ws, stateRoot);
    const staging = stagingPathFor(store, "pr_0123456789abcdef0123456789abcdef", "src/total.ts");
    expect(staging.startsWith(stateRoot)).toBe(true);
    expect(staging).not.toContain(join(ws, "src"));
  });
});
