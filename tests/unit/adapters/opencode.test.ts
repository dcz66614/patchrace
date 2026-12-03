/**
 * P037-T009 — OpenCode V2 adapter tests (Vitest).
 *
 * Coverage required by plan §5 T009 + task card:
 * - Read baseline capture (execute.before read stores the T003 snapshot)
 * - Write/Edit staging redirect (execute.before prepares + checks via
 *   T004/T005 and rewrites the tool input path to a staging file; the
 *   target file is never written directly)
 * - Single-file patch/apply_patch are REFUSED in execute.before
 *   (FIX-R1, R1 P0-01: direct patch writes cannot be redirected to the
 *   staging file, so they are never authorised) and reported
 *   unprotected with no receipt in execute.after, even when the target
 *   holds exactly the staged proposal. The strict `***` parser still
 *   runs in the after hook to re-derive the proposal for reporting.
 * - execute.after commit / refusal receipts (T006 provider + ApplyReceipt
 * - execute.after commit / refusal receipts (T006 provider + ApplyReceipt
 *   JSON), including stale-base conflict refusal and direct-write
 *   bypass detection, and result-metadata attachment
 * - Unknown tools (bash/shell, MCP, glob, ...) are NEVER marked
 *   protected — they are explicitly reported as unprotected
 * - Synthetic plugin fixture replay from `fixtures/hooks/opencode/`
 *   (no real user data, no network, fresh temp workspaces)
 *
 * The fixtures carry a "__WORKSPACE__" placeholder that is replaced
 * with the fresh temp workspace path at load time. Before/after event
 * pairs share an `id` so the pending map correlates them, exactly as
 * the OpenCode runtime pairs one tool call's two hooks.
 */
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  applyPatchSectionToBase,
  attachResultMetadata,
  buildFullFileDiff,
  classifyTool,
  createAdapterState,
  createPatchRacePlugin,
  diffNeedsHunkFinalMarker,
  eventKey,
  handleExecuteAfter,
  handleExecuteBefore,
  OpenCodeHookRefusal,
  parseAfterEvent,
  parseBeforeEvent,
  parseOpenCodePatch,
  registerPatchRaceHooks,
  stagingPathFor,
  toWorkspaceRelative,
  type OpenCodeAdapterOptions,
  type OpenCodeAdapterState,
  type ToolExecuteAfterEvent,
  type ToolExecuteBeforeEvent,
} from "../../../src/adapters/opencode-v2.js";
import { sha256Bytes } from "../../../src/core/hash.js";
import { isValidReceipt } from "../../../src/core/receipt.js";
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
  const ws = await mkdtemp(join(tmpdir(), "patchrace-t009-ws-"));
  tmpDirs.push(ws);
  await mkdir(join(ws, "src"), { recursive: true });
  await writeFile(join(ws, "src", "total.ts"), content);
  return { ws, stateRoot: join(ws, "state") };
}

async function loadFixtureRaw(name: string, ws: string): Promise<string> {
  const raw = await readFile(
    join(process.cwd(), "fixtures", "hooks", "opencode", `${name}.json`),
    "utf8",
  );
  return raw.replaceAll("__WORKSPACE__", ws);
}

async function loadBefore(name: string, ws: string): Promise<ToolExecuteBeforeEvent> {
  const parsed = parseBeforeEvent(JSON.parse(await loadFixtureRaw(name, ws)) as unknown);
  expect(parsed.ok, `fixture ${name} must parse as a before event`).toBe(true);
  if (!parsed.ok) throw new Error(`fixture ${name} failed to parse`);
  return parsed.event;
}

async function loadAfter(name: string, ws: string): Promise<ToolExecuteAfterEvent> {
  const parsed = parseAfterEvent(JSON.parse(await loadFixtureRaw(name, ws)) as unknown);
  expect(parsed.ok, `fixture ${name} must parse as an after event`).toBe(true);
  if (!parsed.ok) throw new Error(`fixture ${name} failed to parse`);
  return parsed.event;
}

function opts(ws: string, stateRoot: string, state: OpenCodeAdapterState): OpenCodeAdapterOptions {
  return { workspaceRoot: ws, stateRoot, state };
}

async function targetBytes(ws: string): Promise<Buffer> {
  return readFile(join(ws, "src", "total.ts"));
}

async function openTestStore(ws: string, stateRoot: string): Promise<PatchStore> {
  return PatchStore.create(ws, { stateRoot });
}

describe("parseBeforeEvent / parseAfterEvent / classifyTool — event wire format", () => {
  it("accepts a real execute.before read fixture (doc fields: tool, input, id, sessionID)", async () => {
    const { ws } = await freshWorkspace();
    const event = await loadBefore("before-read", ws);
    expect(event.tool).toBe("read");
    expect(event.input.path).toBe(join(ws, "src", "total.ts"));
    expect(event.id).toBe("call-read-001");
  });

  it("accepts a real execute.after write fixture (doc fields: status, result, error)", async () => {
    const { ws } = await freshWorkspace();
    const event = await loadAfter("after-write", ws);
    expect(event.status).toBe("completed");
    expect(typeof event.result).toBe("object");
    expect(event.id).toBe("call-write-001");
  });

  it("rejects a before event without tool/input and an after event without a valid status (fail closed)", () => {
    expect(parseBeforeEvent({ tool: "read" }).ok).toBe(false);
    expect(parseBeforeEvent({ input: {} }).ok).toBe(false);
    expect(parseAfterEvent({ status: "running" }).ok).toBe(false);
    expect(parseAfterEvent({ tool: "write" }).ok).toBe(false);
  });

  it("classifies read/write/edit/patch/apply_patch as recognised (patch/apply_patch are refused, not protected) and bash/shell/MCP/glob as unsupported", () => {
    for (const tool of ["read", "write", "edit", "patch", "apply_patch"]) {
      expect(classifyTool(tool).supported).toBe(true);
    }
    for (const tool of ["bash", "shell", "glob", "grep", "webfetch", "task", "mcp__filesystem__read_text_file", "todowrite"]) {
      expect(classifyTool(tool).supported).toBe(false);
      expect(classifyTool(tool).tool).toBeNull();
    }
  });

  it("eventKey prefers id, then callID, then session+message+tool", () => {
    expect(eventKey({ id: "c1", callID: "c2" })).toBe("id:c1");
    expect(eventKey({ callID: "c2" })).toBe("callID:c2");
    expect(eventKey({ sessionID: "s", messageID: "m", tool: "write" })).toBe("msg:s:m:write");
    expect(eventKey({ tool: "write" })).toBeNull();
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

describe("execute.before read — baseline capture", () => {
  it("read captures the baseline (V2 path field); later writes are checked against it", async () => {
    const { ws, stateRoot } = await freshWorkspace();
    const state = createAdapterState();
    const result = await handleExecuteBefore(await loadBefore("before-read", ws), opts(ws, stateRoot, state));
    expect(result.patchrace.protected).toBe(true);
    expect(result.patchrace.coverage).toBe("read-baseline");
    expect(result.patchrace.snapshotId).toMatch(/^pr_[0-9a-f]{32}$/);
    expect(result.patchrace.baseSha256).toBe(sha256Bytes(Buffer.from(BASE_TEXT)));
    const store = await openTestStore(ws, stateRoot);
    const snap = await store.readSnapshot(result.patchrace.snapshotId as string);
    expect(snap.record.relativePath).toBe("src/total.ts");
  });

  it("read with the V1 filePath field captures the baseline too", async () => {
    const { ws, stateRoot } = await freshWorkspace();
    const state = createAdapterState();
    const result = await handleExecuteBefore(await loadBefore("before-read-v1", ws), opts(ws, stateRoot, state));
    expect(result.patchrace.coverage).toBe("read-baseline");
  });

  it("read of a missing file proceeds but is marked unprotected (read-baseline-failed)", async () => {
    const { ws, stateRoot } = await freshWorkspace();
    await rm(join(ws, "src", "total.ts"));
    const state = createAdapterState();
    const result = await handleExecuteBefore(await loadBefore("before-read", ws), opts(ws, stateRoot, state));
    expect(result.patchrace.protected).toBe(false);
    expect(result.patchrace.coverage).toBe("read-baseline-failed");
    expect(result.reason).toContain("NO PatchRace baseline");
  });
});

describe("execute.before write/edit — staging redirect", () => {
  it("write is redirected to staging (V2 path rewritten); target untouched; patch staged", async () => {
    const { ws, stateRoot } = await freshWorkspace();
    const state = createAdapterState();
    await handleExecuteBefore(await loadBefore("before-read", ws), opts(ws, stateRoot, state));
    const event = await loadBefore("before-write", ws);
    const result = await handleExecuteBefore(event, opts(ws, stateRoot, state));
    expect(result.patchrace.protected).toBe(true);
    expect(result.patchrace.coverage).toBe("staged-redirect");
    expect(result.patchrace.patchId).toMatch(/^pp_[0-9a-f]{32}$/);
    expect(result.redirectedField).toBe("path");
    expect(event.input.path).toBe(result.patchrace.stagingPath);
    expect(event.input.path).toContain(".opencode.staging");
    expect((await targetBytes(ws)).toString("utf8")).toBe(BASE_TEXT);
    // Staging holds the base bytes, so an edit's oldString still matches.
    expect(await readFile(result.patchrace.stagingPath as string, "utf8")).toBe(BASE_TEXT);
  });

  it("write with the V1 filePath field rewrites filePath instead", async () => {
    const { ws, stateRoot } = await freshWorkspace();
    const state = createAdapterState();
    await handleExecuteBefore(await loadBefore("before-read", ws), opts(ws, stateRoot, state));
    const event = await loadBefore("before-write-v1", ws);
    const result = await handleExecuteBefore(event, opts(ws, stateRoot, state));
    expect(result.redirectedField).toBe("filePath");
    expect(event.input.filePath).toBe(result.patchrace.stagingPath);
  });

  it("edit is redirected; the staged patch proposes exactly the agent text", async () => {
    const { ws, stateRoot } = await freshWorkspace();
    const state = createAdapterState();
    await handleExecuteBefore(await loadBefore("before-read", ws), opts(ws, stateRoot, state));
    const event = await loadBefore("before-edit", ws);
    const result = await handleExecuteBefore(event, opts(ws, stateRoot, state));
    expect(result.patchrace.coverage).toBe("staged-redirect");
    const store = await openTestStore(ws, stateRoot);
    const proposed = await store.readPatchFile(result.patchrace.patchId as string, "proposed.bin");
    expect(proposed.toString("utf8")).toBe(AGENT_TEXT);
  });

  it("write with no baseline is REFUSED (throws no-baseline); target untouched", async () => {
    const { ws, stateRoot } = await freshWorkspace();
    const state = createAdapterState();
    const err = await handleExecuteBefore(
      await loadBefore("before-write", ws),
      opts(ws, stateRoot, state),
    ).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(OpenCodeHookRefusal);
    expect((err as OpenCodeHookRefusal).coverage).toBe("no-baseline");
    expect((err as OpenCodeHookRefusal).message).toContain("read tool");
    expect((await targetBytes(ws)).toString("utf8")).toBe(BASE_TEXT);
  });

  it("write whose content is identical to the baseline is a no-op (input unmutated)", async () => {
    const { ws, stateRoot } = await freshWorkspace();
    const state = createAdapterState();
    await handleExecuteBefore(await loadBefore("before-read", ws), opts(ws, stateRoot, state));
    const event = await loadBefore("before-write-identical", ws);
    const result = await handleExecuteBefore(event, opts(ws, stateRoot, state));
    expect(result.patchrace.coverage).toBe("noop-identical");
    expect(result.patchrace.protected).toBe(true);
    expect(event.input.path).toBe(join(ws, "src", "total.ts"));
  });

  it("write to a path that does not exist yet is allowed but explicitly UNPROTECTED (new-file create)", async () => {
    const { ws, stateRoot } = await freshWorkspace();
    await rm(join(ws, "src", "total.ts"));
    const state = createAdapterState();
    const result = await handleExecuteBefore(await loadBefore("before-write", ws), opts(ws, stateRoot, state));
    expect(result.patchrace.protected).toBe(false);
    expect(result.patchrace.coverage).toBe("new-file-create");
    await expect(stat(join(ws, "src", "total.ts"))).rejects.toThrow();
  });

  it("edit whose oldString is absent from the base is REFUSED", async () => {
    const { ws, stateRoot } = await freshWorkspace();
    const state = createAdapterState();
    await handleExecuteBefore(await loadBefore("before-read", ws), opts(ws, stateRoot, state));
    const err = await handleExecuteBefore(
      await loadBefore("before-edit-missing-old", ws),
      opts(ws, stateRoot, state),
    ).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(OpenCodeHookRefusal);
    expect((err as OpenCodeHookRefusal).coverage).toBe("prepare-refused");
    expect((await targetBytes(ws)).toString("utf8")).toBe(BASE_TEXT);
  });

  it("stale base with a non-overlapping human edit is REFUSED (clean rebase candidate, never auto-applied)", async () => {
    const { ws, stateRoot } = await freshWorkspace();
    const state = createAdapterState();
    await handleExecuteBefore(await loadBefore("before-read", ws), opts(ws, stateRoot, state));
    await writeFile(join(ws, "src", "total.ts"), HUMAN_CLEAN_TEXT);
    const err = await handleExecuteBefore(
      await loadBefore("before-write", ws),
      opts(ws, stateRoot, state),
    ).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(OpenCodeHookRefusal);
    expect((err as OpenCodeHookRefusal).coverage).toBe("check-refused");
    expect((err as OpenCodeHookRefusal).message).toContain("STALE_BASE_CLEAN_REBASE");
    expect((await targetBytes(ws)).toString("utf8")).toBe(HUMAN_CLEAN_TEXT);
  });

  it("stale base with an overlapping human edit is REFUSED (conflict); target byte-identical", async () => {
    const { ws, stateRoot } = await freshWorkspace();
    const state = createAdapterState();
    await handleExecuteBefore(await loadBefore("before-read", ws), opts(ws, stateRoot, state));
    await writeFile(join(ws, "src", "total.ts"), HUMAN_CONFLICT_TEXT);
    const err = await handleExecuteBefore(
      await loadBefore("before-write", ws),
      opts(ws, stateRoot, state),
    ).catch((e: unknown) => e);
    expect((err as OpenCodeHookRefusal).coverage).toBe("check-refused");
    expect((err as OpenCodeHookRefusal).message).toContain("STALE_BASE_CONFLICT");
    expect((await targetBytes(ws)).toString("utf8")).toBe(HUMAN_CONFLICT_TEXT);
  });

  it("a write to a path outside the workspace is REFUSED (path-rejected)", async () => {
    const { ws, stateRoot } = await freshWorkspace();
    const state = createAdapterState();
    const event = await loadBefore("before-write", ws);
    event.input.path = "/etc/passwd";
    const err = await handleExecuteBefore(event, opts(ws, stateRoot, state)).catch((e: unknown) => e);
    expect((err as OpenCodeHookRefusal).coverage).toBe("path-rejected");
  });

  it("a proposal with no trailing newline stages and commits byte-exact (T004-FIX01 canonical marker)", async () => {
    const base = "line one\nline two";
    const agent = "line one\nline TWO";
    const { ws, stateRoot } = await freshWorkspace(base);
    const state = createAdapterState();
    await handleExecuteBefore(await loadBefore("before-read", ws), opts(ws, stateRoot, state));
    const event = await loadBefore("before-write", ws);
    event.input.content = agent;
    const before = await handleExecuteBefore(event, opts(ws, stateRoot, state));
    expect(before.patchrace.coverage).toBe("staged-redirect");
    await writeFile(before.patchrace.stagingPath as string, agent);
    const after = await handleExecuteAfter(await loadAfter("after-write", ws), opts(ws, stateRoot, state));
    expect(after.patchrace.coverage).toBe("committed");
    expect(await targetBytes(ws)).toEqual(Buffer.from(agent, "utf8"));
  });

  it("a base without a trailing newline commits byte-exact when the proposal ends with one", async () => {
    const base = "line one\nline two";
    const agent = "line one\nline TWO\n";
    const { ws, stateRoot } = await freshWorkspace(base);
    const state = createAdapterState();
    await handleExecuteBefore(await loadBefore("before-read", ws), opts(ws, stateRoot, state));
    const event = await loadBefore("before-write", ws);
    event.input.content = agent;
    const before = await handleExecuteBefore(event, opts(ws, stateRoot, state));
    await writeFile(before.patchrace.stagingPath as string, agent);
    const after = await handleExecuteAfter(await loadAfter("after-write", ws), opts(ws, stateRoot, state));
    expect(after.patchrace.coverage).toBe("committed");
    expect((await targetBytes(ws)).toString("utf8")).toBe(agent);
  });

  it("empty base file: write round-trips through redirect + commit", async () => {
    const { ws, stateRoot } = await freshWorkspace("");
    const state = createAdapterState();
    await handleExecuteBefore(await loadBefore("before-read", ws), opts(ws, stateRoot, state));
    const before = await handleExecuteBefore(await loadBefore("before-write", ws), opts(ws, stateRoot, state));
    await writeFile(before.patchrace.stagingPath as string, AGENT_TEXT);
    const after = await handleExecuteAfter(await loadAfter("after-write", ws), opts(ws, stateRoot, state));
    expect(after.patchrace.coverage).toBe("committed");
    expect((await targetBytes(ws)).toString("utf8")).toBe(AGENT_TEXT);
  });
});

describe("parseOpenCodePatch / applyPatchSectionToBase — *** patch format", () => {
  it("parses a single update section and applies it exactly to the base", async () => {
    const { ws } = await freshWorkspace();
    const raw = await loadFixtureRaw("before-patch", ws);
    const parsed = parseOpenCodePatch(
      (JSON.parse(raw) as { input: { patchText: string } }).input.patchText,
    );
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) throw new Error("parse failed");
    expect(parsed.sections).toHaveLength(1);
    expect(parsed.sections[0]?.kind).toBe("update");
    expect(parsed.sections[0]?.path).toBe("src/total.ts");
    const applied = applyPatchSectionToBase(Buffer.from(BASE_TEXT), parsed.sections[0] as never);
    expect(applied.ok).toBe(true);
    if (!applied.ok) throw new Error("apply failed");
    expect(applied.bytes.toString("utf8")).toBe(AGENT_TEXT);
  });

  it("counts multi-file patches, add/delete/move sections; bad context refuses exactly", () => {
    expect(parseOpenCodePatch("*** Begin Patch\n*** Add File: a.txt\n+x\n*** End Patch\n").ok).toBe(true);
    const multi = parseOpenCodePatch(
      "*** Begin Patch\n*** Update File: a.txt\n@@\n+x\n*** Update File: b.txt\n@@\n+y\n*** End Patch\n",
    );
    expect(multi.ok).toBe(true);
    if (multi.ok) expect(multi.sections).toHaveLength(2);
    expect(parseOpenCodePatch("no markers at all").ok).toBe(false);
    expect(parseOpenCodePatch("*** Begin Patch\n*** Frobnicate File: a.txt\n*** End Patch\n").ok).toBe(false);
    const bad = parseOpenCodePatch(
      "*** Begin Patch\n*** Update File: src/total.ts\n@@ export function total(items: number[]) {\n-  return items.reduce((sum, item) => sum + item, 999);\n+  return x;\n*** End Patch\n",
    );
    expect(bad.ok).toBe(true);
    if (!bad.ok) throw new Error("parse failed");
    const applied = applyPatchSectionToBase(Buffer.from(BASE_TEXT), bad.sections[0] as never);
    expect(applied.ok).toBe(false);
  });

  it("@@ anchor seeks forward; *** End of File requires end-of-base; a bare empty line is empty context", () => {
    const base = Buffer.from("a\nb\nc\nd\n", "utf8");
    const section = {
      kind: "update",
      path: "f.txt",
      bodyLines: ["@@ c", "-c", "+C", "*** End of File"],
    } as never;
    const applied = applyPatchSectionToBase(base, section);
    // Cursor after anchor "c" (line 3) is line 4; "-c" expects line 4 ("d") -> mismatch.
    expect(applied.ok).toBe(false);
    const section2 = {
      kind: "update",
      path: "f.txt",
      bodyLines: ["@@ b", "-c", "+C", " d", "*** End of File"],
    } as never;
    const applied2 = applyPatchSectionToBase(base, section2);
    expect(applied2.ok).toBe(true);
    if (applied2.ok) expect(applied2.bytes.toString("utf8")).toBe("a\nb\nC\nd\n");
    const emptyCtx = applyPatchSectionToBase(Buffer.from("a\n\nb\n", "utf8"), {
      kind: "update",
      path: "f.txt",
      bodyLines: [" a", "", "-b", "+B"],
    } as never);
    expect(emptyCtx.ok).toBe(true);
    if (emptyCtx.ok) expect(emptyCtx.bytes.toString("utf8")).toBe("a\n\nB\n");
  });

  it("buildFullFileDiff emits git's canonical no-newline markers (T004-FIX01); diffNeedsHunkFinalMarker is diagnostic only", () => {
    const diff = buildFullFileDiff("src/total.ts", Buffer.from("a\n"), Buffer.from("b"));
    expect(diff).not.toBeNull();
    expect(diff as string).toContain("\\ No newline at end of file");
    expect((diff as string).trimEnd().endsWith("\\ No newline at end of file")).toBe(true);
    expect(diffNeedsHunkFinalMarker(Buffer.from("a\n"), Buffer.from("b"))).toBe(true);
    expect(diffNeedsHunkFinalMarker(Buffer.from("a\n"), Buffer.from("b\n"))).toBe(false);
    expect(buildFullFileDiff("src/total.ts", Buffer.from(BASE_TEXT), Buffer.from(AGENT_TEXT))).toContain("@@ -1,3 +1,3 @@");
    expect(buildFullFileDiff("src/total.ts", Buffer.from(BASE_TEXT), Buffer.from(BASE_TEXT))).toBeNull();
    // Empty proposal, base without trailing newline: marker after the last `-` line.
    const emptyDiff = buildFullFileDiff("f.txt", Buffer.from("a\nb"), Buffer.from(""));
    expect(emptyDiff).toContain("\\ No newline at end of file");
  });
});

describe("execute.before patch/apply_patch — REFUSED outright (FIX-R1, R1 P0-01)", () => {
  it("single-file patch is REFUSED (patch-direct-refused); input unmutated; target untouched", async () => {
    const { ws, stateRoot } = await freshWorkspace();
    const state = createAdapterState();
    await handleExecuteBefore(await loadBefore("before-read", ws), opts(ws, stateRoot, state));
    const event = await loadBefore("before-patch", ws);
    const beforePatchText = event.input.patchText;
    const err = await handleExecuteBefore(event, opts(ws, stateRoot, state)).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(OpenCodeHookRefusal);
    expect((err as OpenCodeHookRefusal).coverage).toBe("patch-direct-refused");
    expect((err as OpenCodeHookRefusal).tool).toBe("patch");
    expect((err as OpenCodeHookRefusal).message).toContain("Use write or edit instead");
    expect((err as OpenCodeHookRefusal).message).toContain("The target was not touched");
    expect(event.input.patchText).toBe(beforePatchText);
    expect((await targetBytes(ws)).toString("utf8")).toBe(BASE_TEXT);
    // Nothing was staged and no pending record was recorded.
    expect(state.pending.size).toBe(0);
  });

  it("apply_patch (V1 name) is REFUSED identically", async () => {
    const { ws, stateRoot } = await freshWorkspace();
    const state = createAdapterState();
    await handleExecuteBefore(await loadBefore("before-read", ws), opts(ws, stateRoot, state));
    const err = await handleExecuteBefore(
      await loadBefore("before-patch-v1", ws),
      opts(ws, stateRoot, state),
    ).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(OpenCodeHookRefusal);
    expect((err as OpenCodeHookRefusal).coverage).toBe("patch-direct-refused");
    expect((err as OpenCodeHookRefusal).tool).toBe("apply_patch");
    expect((await targetBytes(ws)).toString("utf8")).toBe(BASE_TEXT);
  });

  it("multi-file patch is REFUSED (patch-direct-refused subsumes the old unsupported-patch); target untouched", async () => {
    const { ws, stateRoot } = await freshWorkspace();
    const state = createAdapterState();
    await handleExecuteBefore(await loadBefore("before-read", ws), opts(ws, stateRoot, state));
    const err = await handleExecuteBefore(
      await loadBefore("before-patch-multi", ws),
      opts(ws, stateRoot, state),
    ).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(OpenCodeHookRefusal);
    // FIX-R1: every patch call is refused before parsing, so the old
    // multi-file / add / malformed distinctions no longer exist — the
    // refusal reason is the same for all of them (use write/edit).
    expect((err as OpenCodeHookRefusal).coverage).toBe("patch-direct-refused");
    expect((await targetBytes(ws)).toString("utf8")).toBe(BASE_TEXT);
  });

  it("add-file, malformed, and bad-context patches are all REFUSED (patch-direct-refused); target untouched", async () => {
    const { ws, stateRoot } = await freshWorkspace();
    const state = createAdapterState();
    await handleExecuteBefore(await loadBefore("before-read", ws), opts(ws, stateRoot, state));
    const addErr = await handleExecuteBefore(
      await loadBefore("before-patch-add", ws),
      opts(ws, stateRoot, state),
    ).catch((e: unknown) => e);
    expect((addErr as OpenCodeHookRefusal).coverage).toBe("patch-direct-refused");
    const malformedErr = await handleExecuteBefore(
      await loadBefore("before-patch-malformed", ws),
      opts(ws, stateRoot, state),
    ).catch((e: unknown) => e);
    expect((malformedErr as OpenCodeHookRefusal).coverage).toBe("patch-direct-refused");
    const badCtxErr = await handleExecuteBefore(
      await loadBefore("before-patch-bad-context", ws),
      opts(ws, stateRoot, state),
    ).catch((e: unknown) => e);
    expect((badCtxErr as OpenCodeHookRefusal).coverage).toBe("patch-direct-refused");
    expect((await targetBytes(ws)).toString("utf8")).toBe(BASE_TEXT);
  });

  it("patch whose proposal has no trailing newline is REFUSED before; a direct write of it is reported unprotected after", async () => {
    const base = "line one\nline two";
    const agent = "line one\nline TWO";
    const patchText =
      "*** Begin Patch\n*** Update File: src/total.ts\n@@ line one\n-line two\n+line TWO\n*** End Patch\n";
    const { ws, stateRoot } = await freshWorkspace(base);
    const state = createAdapterState();
    await handleExecuteBefore(await loadBefore("before-read", ws), opts(ws, stateRoot, state));
    const event = await loadBefore("before-patch", ws);
    event.input.patchText = patchText;
    const err = await handleExecuteBefore(event, opts(ws, stateRoot, state)).catch((e: unknown) => e);
    expect((err as OpenCodeHookRefusal).coverage).toBe("patch-direct-refused");
    // Simulate a rogue tool writing the target directly anyway.
    await writeFile(join(ws, "src", "total.ts"), agent);
    const afterEvent = await loadAfter("after-patch", ws);
    afterEvent.input = { patchText };
    const result = await handleExecuteAfter(afterEvent, opts(ws, stateRoot, state));
    expect(result.patchrace.protected).toBe(false);
    expect(result.patchrace.coverage).toBe("patch-direct-unprotected");
    expect(result.patchrace.receipt).toBeUndefined();
    expect(await targetBytes(ws)).toEqual(Buffer.from(agent, "utf8"));
  });

  it("patch with no baseline and patch on a stale base are both REFUSED (patch-direct-refused); human version intact", async () => {
    const { ws, stateRoot } = await freshWorkspace();
    const state = createAdapterState();
    const noBaseErr = await handleExecuteBefore(
      await loadBefore("before-patch", ws),
      opts(ws, stateRoot, state),
    ).catch((e: unknown) => e);
    expect((noBaseErr as OpenCodeHookRefusal).coverage).toBe("patch-direct-refused");
    await handleExecuteBefore(await loadBefore("before-read", ws), opts(ws, stateRoot, state));
    await writeFile(join(ws, "src", "total.ts"), HUMAN_CONFLICT_TEXT);
    const staleErr = await handleExecuteBefore(
      await loadBefore("before-patch", ws),
      opts(ws, stateRoot, state),
    ).catch((e: unknown) => e);
    // FIX-R1: the refusal precedes the baseline/freshness check, so a
    // stale base no longer yields check-refused for patch — the call is
    // refused either way and the human version is untouched.
    expect((staleErr as OpenCodeHookRefusal).coverage).toBe("patch-direct-refused");
    expect((await targetBytes(ws)).toString("utf8")).toBe(HUMAN_CONFLICT_TEXT);
  });

  it("patch whose target is outside the workspace is REFUSED (patch-direct-refused)", async () => {
    const { ws, stateRoot } = await freshWorkspace();
    const state = createAdapterState();
    await handleExecuteBefore(await loadBefore("before-read", ws), opts(ws, stateRoot, state));
    const event = await loadBefore("before-patch", ws);
    event.input.patchText = (event.input.patchText as string).replace("src/total.ts", "../escape.ts");
    const err = await handleExecuteBefore(event, opts(ws, stateRoot, state)).catch((e: unknown) => e);
    expect((err as OpenCodeHookRefusal).coverage).toBe("patch-direct-refused");
  });
});

describe("execute.before unknown tools — never marked protected", () => {
  it.each(["before-bash", "before-shell", "before-mcp", "before-glob"])(
    "fixture %s: passthrough, protected:false, coverage unsupported-tool, input unmutated",
    async (name) => {
      const { ws, stateRoot } = await freshWorkspace();
      const state = createAdapterState();
      const event = await loadBefore(name, ws);
      const beforeJson = JSON.stringify(event.input);
      const result = await handleExecuteBefore(event, opts(ws, stateRoot, state));
      expect(result.patchrace.protected).toBe(false);
      expect(result.patchrace.coverage).toBe("unsupported-tool");
      expect(result.reason).toContain("does NOT protect");
      expect(result.patchrace.unprotectedChannels?.join(" ")).toContain("bash/shell");
      expect(JSON.stringify(event.input)).toBe(beforeJson);
    },
  );

  it("a before event with no workspace root is refused (fail closed)", async () => {
    const state = createAdapterState();
    const err = await handleExecuteBefore(
      { tool: "write", input: { path: "/tmp/x.ts", content: "x\n" } },
      { state },
    ).catch((e: unknown) => e);
    expect((err as OpenCodeHookRefusal).coverage).toBe("hook-error");
  });
});

describe("execute.after write/edit — commit / refuse / bypass", () => {
  async function redirectWrite(ws: string, stateRoot: string, state: OpenCodeAdapterState): Promise<string> {
    await handleExecuteBefore(await loadBefore("before-read", ws), opts(ws, stateRoot, state));
    const before = await handleExecuteBefore(await loadBefore("before-write", ws), opts(ws, stateRoot, state));
    const stagingPath = before.patchrace.stagingPath as string;
    expect(stagingPath).toContain(".opencode.staging");
    return stagingPath;
  }

  it("redirected write commits through T006 and returns a valid ApplyReceipt; staging removed; metadata attachable", async () => {
    const { ws, stateRoot } = await freshWorkspace();
    const state = createAdapterState();
    const stagingPath = await redirectWrite(ws, stateRoot, state);
    // Simulate the tool honouring the redirect: it writes the agent content to staging.
    await writeFile(stagingPath, AGENT_TEXT);
    const event = await loadAfter("after-write", ws);
    const result = await handleExecuteAfter(event, opts(ws, stateRoot, state));
    expect(result.patchrace.protected).toBe(true);
    expect(result.patchrace.coverage).toBe("committed");
    expect(isValidReceipt(result.patchrace.receipt)).toBe(true);
    expect(result.patchrace.receipt?.decision).toBe("OK");
    expect(result.patchrace.receipt?.appliedSha256).toBe(sha256Bytes(Buffer.from(AGENT_TEXT)));
    expect(result.patchrace.receipt?.displacedSha256).toBe(sha256Bytes(Buffer.from(BASE_TEXT)));
    expect(result.patchrace.receipt?.targetUnchanged).toBe(false);
    expect((await targetBytes(ws)).toString("utf8")).toBe(AGENT_TEXT);
    await expect(stat(stagingPath)).rejects.toThrow();
    // The verdict attaches to event.result.metadata.patchrace (official doc pattern).
    attachResultMetadata(event, result.patchrace);
    const metadata = (event.result as { metadata: { patchrace: { coverage: string } } }).metadata;
    expect(metadata.patchrace.coverage).toBe("committed");
  });

  it("after hook works without the pending record (derives from input path + staging file)", async () => {
    const { ws, stateRoot } = await freshWorkspace();
    const beforeState = createAdapterState();
    const stagingPath = await redirectWrite(ws, stateRoot, beforeState);
    await writeFile(stagingPath, AGENT_TEXT);
    // Fresh state: no pending record at all.
    const result = await handleExecuteAfter(
      await loadAfter("after-write", ws),
      opts(ws, stateRoot, createAdapterState()),
    );
    expect(result.patchrace.coverage).toBe("committed");
    expect((await targetBytes(ws)).toString("utf8")).toBe(AGENT_TEXT);
  });

  it("after hook resolves a staging path in the input back to its target", async () => {
    const { ws, stateRoot } = await freshWorkspace();
    const state = createAdapterState();
    const stagingPath = await redirectWrite(ws, stateRoot, state);
    await writeFile(stagingPath, AGENT_TEXT);
    const event = await loadAfter("after-write", ws);
    event.input = { ...event.input, path: stagingPath };
    // Drop the pending record so the staging-path scan is exercised.
    state.pending.clear();
    const result = await handleExecuteAfter(event, opts(ws, stateRoot, state));
    expect(result.patchrace.coverage).toBe("committed");
    expect((await targetBytes(ws)).toString("utf8")).toBe(AGENT_TEXT);
  });

  it("redirected edit commits end to end", async () => {
    const { ws, stateRoot } = await freshWorkspace();
    const state = createAdapterState();
    await handleExecuteBefore(await loadBefore("before-read", ws), opts(ws, stateRoot, state));
    const before = await handleExecuteBefore(await loadBefore("before-edit", ws), opts(ws, stateRoot, state));
    await writeFile(before.patchrace.stagingPath as string, AGENT_TEXT);
    const result = await handleExecuteAfter(await loadAfter("after-edit", ws), opts(ws, stateRoot, state));
    expect(result.patchrace.coverage).toBe("committed");
    expect(result.patchrace.receipt?.decision).toBe("OK");
    expect((await targetBytes(ws)).toString("utf8")).toBe(AGENT_TEXT);
  });

  it("stale base at after time refuses with a check receipt; human version intact", async () => {
    const { ws, stateRoot } = await freshWorkspace();
    const state = createAdapterState();
    const stagingPath = await redirectWrite(ws, stateRoot, state);
    await writeFile(stagingPath, AGENT_TEXT);
    // Human edits the target after execute.before staged the write.
    await writeFile(join(ws, "src", "total.ts"), HUMAN_CONFLICT_TEXT);
    const result = await handleExecuteAfter(await loadAfter("after-write", ws), opts(ws, stateRoot, state));
    expect(result.patchrace.protected).toBe(true);
    expect(result.patchrace.coverage).toBe("commit-refused");
    expect(isValidReceipt(result.patchrace.receipt)).toBe(true);
    expect(result.patchrace.receipt?.decision).toBe("STALE_BASE_CONFLICT");
    expect(result.patchrace.receipt?.targetUnchanged).toBe(true);
    expect((await targetBytes(ws)).toString("utf8")).toBe(HUMAN_CONFLICT_TEXT);
  });

  it("a tool that ignores the redirect and writes the target directly is reported as an UNPROTECTED bypass (no receipt)", async () => {
    const { ws, stateRoot } = await freshWorkspace();
    const state = createAdapterState();
    await redirectWrite(ws, stateRoot, state);
    // Tool writes the target directly; staging still holds the base.
    await writeFile(join(ws, "src", "total.ts"), AGENT_TEXT);
    const before = await targetBytes(ws);
    const result = await handleExecuteAfter(await loadAfter("after-write", ws), opts(ws, stateRoot, state));
    expect(result.patchrace.protected).toBe(false);
    expect(result.patchrace.coverage).toBe("direct-write-bypass");
    expect(result.patchrace.receipt).toBeUndefined();
    expect(result.reason).toContain("DIRECT-WRITE BYPASS");
    expect(await targetBytes(ws)).toEqual(before);
  });

  it("after with no staged write (before hook not installed) is unprotected, no receipt", async () => {
    const { ws, stateRoot } = await freshWorkspace();
    const state = createAdapterState();
    await handleExecuteBefore(await loadBefore("before-read", ws), opts(ws, stateRoot, state));
    const result = await handleExecuteAfter(await loadAfter("after-write", ws), opts(ws, stateRoot, state));
    expect(result.patchrace.protected).toBe(false);
    expect(result.patchrace.coverage).toBe("no-staged-write");
    expect(result.patchrace.receipt).toBeUndefined();
    expect((await targetBytes(ws)).toString("utf8")).toBe(BASE_TEXT);
  });

  it("after with no baseline at all is unprotected (no-baseline)", async () => {
    const { ws, stateRoot } = await freshWorkspace();
    const state = createAdapterState();
    const result = await handleExecuteAfter(await loadAfter("after-write", ws), opts(ws, stateRoot, state));
    expect(result.patchrace.protected).toBe(false);
    expect(result.patchrace.coverage).toBe("no-baseline");
  });

  it("after for an unknown tool is unprotected; after for read reports nothing to commit; after with an error status still reports", async () => {
    const { ws, stateRoot } = await freshWorkspace();
    const state = createAdapterState();
    const bash = await loadAfter("after-bash", ws);
    const r1 = await handleExecuteAfter(bash, opts(ws, stateRoot, state));
    expect(r1.patchrace.protected).toBe(false);
    expect(r1.patchrace.coverage).toBe("unsupported-tool");
    const readAfter: ToolExecuteAfterEvent = {
      tool: "read",
      input: { path: join(ws, "src", "total.ts") },
      status: "completed",
      result: {},
    };
    const r2 = await handleExecuteAfter(readAfter, opts(ws, stateRoot, state));
    expect(r2.patchrace.protected).toBe(false);
    const errAfter = await loadAfter("after-write-error", ws);
    const r3 = await handleExecuteAfter(errAfter, opts(ws, stateRoot, state));
    // A failed tool call with no baseline is still unprotected, never a commit.
    expect(r3.patchrace.protected).toBe(false);
    expect(r3.patchrace.receipt).toBeUndefined();
  });

  it("after with no identifiable tool or path is unprotected (hook-error), never throws", async () => {
    const { ws, stateRoot } = await freshWorkspace();
    const state = createAdapterState();
    const result = await handleExecuteAfter(
      { status: "completed", result: {} },
      opts(ws, stateRoot, state),
    );
    expect(result.patchrace.protected).toBe(false);
    expect(result.patchrace.coverage).toBe("hook-error");
  });
});

describe("execute.after patch/apply_patch — direct writes are NEVER verified (FIX-R1, R1 P0-01)", () => {
  it("patch whose target now holds exactly the staged proposal is UNPROTECTED with no receipt (never verified)", async () => {
    const { ws, stateRoot } = await freshWorkspace();
    const state = createAdapterState();
    await handleExecuteBefore(await loadBefore("before-read", ws), opts(ws, stateRoot, state));
    // FIX-R1: the before hook refuses the patch outright — there is no
    // pending record and no staged proposal any more.
    const err = await handleExecuteBefore(
      await loadBefore("before-patch", ws),
      opts(ws, stateRoot, state),
    ).catch((e: unknown) => e);
    expect((err as OpenCodeHookRefusal).coverage).toBe("patch-direct-refused");
    // Simulate a rogue tool applying the patch to the target directly anyway.
    await writeFile(join(ws, "src", "total.ts"), AGENT_TEXT);
    const event = await loadAfter("after-patch", ws);
    const result = await handleExecuteAfter(event, opts(ws, stateRoot, state));
    // Target == proposal proves nothing (an external write in between
    // is indistinguishable), so: unprotected, no receipt, ever.
    expect(result.patchrace.protected).toBe(false);
    expect(result.patchrace.coverage).toBe("patch-direct-unprotected");
    expect(result.patchrace.receipt).toBeUndefined();
    expect(result.reason).toContain("never receives a receipt");
    expect(result.reason).toContain("NOT recoverable");
    attachResultMetadata(event, result.patchrace);
    expect(
      (event.result as { metadata: { patchrace: { coverage: string } } }).metadata.patchrace.coverage,
    ).toBe("patch-direct-unprotected");
  });

  it("patch reported unprotected without the pending record (re-derived from patchText + base)", async () => {
    const { ws, stateRoot } = await freshWorkspace();
    const beforeState = createAdapterState();
    await handleExecuteBefore(await loadBefore("before-read", ws), opts(ws, stateRoot, beforeState));
    const err = await handleExecuteBefore(
      await loadBefore("before-patch", ws),
      opts(ws, stateRoot, beforeState),
    ).catch((e: unknown) => e);
    expect((err as OpenCodeHookRefusal).coverage).toBe("patch-direct-refused");
    await writeFile(join(ws, "src", "total.ts"), AGENT_TEXT);
    const result = await handleExecuteAfter(
      await loadAfter("after-patch", ws),
      opts(ws, stateRoot, createAdapterState()),
    );
    expect(result.patchrace.protected).toBe(false);
    expect(result.patchrace.coverage).toBe("patch-direct-unprotected");
    expect(result.patchrace.receipt).toBeUndefined();
  });

  it("patch whose target holds something else is an UNPROTECTED mismatch (no receipt)", async () => {
    const { ws, stateRoot } = await freshWorkspace();
    const state = createAdapterState();
    await handleExecuteBefore(await loadBefore("before-read", ws), opts(ws, stateRoot, state));
    const err = await handleExecuteBefore(
      await loadBefore("before-patch", ws),
      opts(ws, stateRoot, state),
    ).catch((e: unknown) => e);
    expect((err as OpenCodeHookRefusal).coverage).toBe("patch-direct-refused");
    // The tool applied a DIFFERENT change than the staged proposal.
    await writeFile(join(ws, "src", "total.ts"), HUMAN_CONFLICT_TEXT);
    const result = await handleExecuteAfter(await loadAfter("after-patch", ws), opts(ws, stateRoot, state));
    expect(result.patchrace.protected).toBe(false);
    expect(result.patchrace.coverage).toBe("patch-result-mismatch");
    expect(result.patchrace.receipt).toBeUndefined();
    expect((await targetBytes(ws)).toString("utf8")).toBe(HUMAN_CONFLICT_TEXT);
  });

  it("patch whose tool reported an error is unprotected with no receipt", async () => {
    const { ws, stateRoot } = await freshWorkspace();
    const state = createAdapterState();
    await handleExecuteBefore(await loadBefore("before-read", ws), opts(ws, stateRoot, state));
    const err = await handleExecuteBefore(
      await loadBefore("before-patch", ws),
      opts(ws, stateRoot, state),
    ).catch((e: unknown) => e);
    expect((err as OpenCodeHookRefusal).coverage).toBe("patch-direct-refused");
    const event = await loadAfter("after-patch", ws);
    event.status = "error";
    event.error = { message: "patch did not apply" };
    const result = await handleExecuteAfter(event, opts(ws, stateRoot, state));
    expect(result.patchrace.protected).toBe(false);
    expect(result.patchrace.coverage).toBe("hook-error");
    expect(result.patchrace.receipt).toBeUndefined();
    expect((await targetBytes(ws)).toString("utf8")).toBe(BASE_TEXT);
  });

  it("patch whose target still holds the base is no-write-observed (protected: true, no receipt) — FIX-R1-P2 (P2-R1-02)", async () => {
    const { ws, stateRoot } = await freshWorkspace();
    const state = createAdapterState();
    await handleExecuteBefore(await loadBefore("before-read", ws), opts(ws, stateRoot, state));
    // FIX-R1: the before hook refuses the patch outright — there is no
    // pending record and no staged proposal any more.
    const err = await handleExecuteBefore(
      await loadBefore("before-patch", ws),
      opts(ws, stateRoot, state),
    ).catch((e: unknown) => e);
    expect((err as OpenCodeHookRefusal).coverage).toBe("patch-direct-refused");
    // The (compliant) tool obeyed the refusal and wrote nothing: the
    // target still holds the base, so there is nothing to lose and
    // nothing to verify. This is the ONLY patch branch that may still
    // report protected: true — it asserts that no write happened, not
    // that a write was protected. (Theoretical limit, FIX-R1 review
    // §3.3: a rogue tool that reverted an H back to the exact base
    // bytes would also read as no-write-observed; that needs an
    // explicit revert write, and the loss itself is that write — outside
    // what an after hook can distinguish.)
    const result = await handleExecuteAfter(await loadAfter("after-patch", ws), opts(ws, stateRoot, state));
    expect(result.patchrace.coverage).toBe("no-write-observed");
    expect(result.patchrace.protected).toBe(true);
    expect(result.patchrace.receipt).toBeUndefined();
    expect(result.reason).toContain("no write was observed");
    expect((await targetBytes(ws)).toString("utf8")).toBe(BASE_TEXT);
  });
});

describe("FIX-R1 — T0–T4 adapter race regression (R1 P0-01: human version H must never be silently lost to a patch)", () => {
  it("T0–T4 compliant flow (patch): read B, before(patch A) REFUSED, human writes H, H is preserved (patch never landed)", async () => {
    const { ws, stateRoot } = await freshWorkspace();
    const state = createAdapterState();
    // T0: agent reads the base version B; the hook captures the baseline.
    const read = await handleExecuteBefore(await loadBefore("before-read", ws), opts(ws, stateRoot, state));
    expect(read.patchrace.coverage).toBe("read-baseline");
    expect(read.patchrace.baseSha256).toBe(sha256Bytes(Buffer.from(BASE_TEXT)));
    // T1: agent proposes patch A; the before hook REFUSES it outright.
    const err = await handleExecuteBefore(
      await loadBefore("before-patch", ws),
      opts(ws, stateRoot, state),
    ).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(OpenCodeHookRefusal);
    expect((err as OpenCodeHookRefusal).coverage).toBe("patch-direct-refused");
    expect((await targetBytes(ws)).toString("utf8")).toBe(BASE_TEXT);
    // T2: a human writes version H in the editor (before->tool window).
    const HUMAN_H = HUMAN_CLEAN_TEXT;
    await writeFile(join(ws, "src", "total.ts"), HUMAN_H);
    // T3–T4: the patch never landed (it was refused), so H stands as
    // the target and nothing needs recovering. No after event exists:
    // the refused tool call never executed.
    expect((await targetBytes(ws)).toString("utf8")).toBe(HUMAN_H);
    // The base B is still recoverable from the store.
    const store = await openTestStore(ws, stateRoot);
    const snap = await store.readSnapshot(read.patchrace.snapshotId as string);
    expect(snap.record.baseSha256).toBe(sha256Bytes(Buffer.from(BASE_TEXT)));
    expect(snap.bytes.toString("utf8")).toBe(BASE_TEXT);
  });

  it("T0–T4 rogue flow (apply_patch): read B, before(apply_patch A) REFUSED, human writes H, rogue tool writes A anyway — after reports UNPROTECTED, no receipt, B still recoverable", async () => {
    const { ws, stateRoot } = await freshWorkspace();
    const state = createAdapterState();
    // T0: agent reads the base version B.
    const read = await handleExecuteBefore(await loadBefore("before-read", ws), opts(ws, stateRoot, state));
    expect(read.patchrace.baseSha256).toBe(sha256Bytes(Buffer.from(BASE_TEXT)));
    // T1: agent proposes patch A via the V1 name; the before hook REFUSES it.
    const err = await handleExecuteBefore(
      await loadBefore("before-patch-v1", ws),
      opts(ws, stateRoot, state),
    ).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(OpenCodeHookRefusal);
    expect((err as OpenCodeHookRefusal).coverage).toBe("patch-direct-refused");
    expect((err as OpenCodeHookRefusal).tool).toBe("apply_patch");
    // T2: a human writes version H in the editor.
    const HUMAN_H = HUMAN_CLEAN_TEXT;
    await writeFile(join(ws, "src", "total.ts"), HUMAN_H);
    // T3: a rogue tool ignores the refusal and writes A directly,
    // silently overwriting H.
    await writeFile(join(ws, "src", "total.ts"), AGENT_TEXT);
    expect((await targetBytes(ws)).toString("utf8")).toBe(AGENT_TEXT);
    // T4: the after hook must NOT bless this with a receipt — target ==
    // proposal proves nothing, because H is indistinguishable from the
    // final bytes. It reports unprotected with no receipt.
    const afterEvent = await loadAfter("after-patch", ws);
    afterEvent.tool = "apply_patch";
    afterEvent.input = {
      patchText: (await loadBefore("before-patch-v1", ws)).input.patchText,
    };
    const result = await handleExecuteAfter(afterEvent, opts(ws, stateRoot, state));
    expect(result.patchrace.protected).toBe(false);
    expect(result.patchrace.coverage).toBe("patch-direct-unprotected");
    expect(result.patchrace.receipt).toBeUndefined();
    expect(result.reason).toContain("never receives a receipt");
    // HONEST LIMIT, recorded in KNOWN_LIMITATIONS.md §2: H itself is
    // NOT recoverable — the store holds only the base B, never H (H was
    // written outside PatchRace after the baseline was captured). What
    // FIX-R1 guarantees is that a *compliant* tool can never cause this
    // loss (the patch is refused before it runs); a tool that ignores
    // the refusal is outside what a hook can enforce, and the loss is
    // reported, never hidden behind a receipt.
    const store = await openTestStore(ws, stateRoot);
    const snap = await store.readSnapshot(read.patchrace.snapshotId as string);
    expect(snap.bytes.toString("utf8")).toBe(BASE_TEXT);
    expect(snap.record.baseSha256).toBe(sha256Bytes(Buffer.from(BASE_TEXT)));
    expect((await targetBytes(ws)).toString("utf8")).toBe(AGENT_TEXT);
  });
});

describe("registerPatchRaceHooks / createPatchRacePlugin — plugin wiring", () => {
  it("registers execute.before + execute.after; the full write flow runs through the registered callbacks", async () => {
    const { ws, stateRoot } = await freshWorkspace();
    const state = createAdapterState();
    const beforeCbs: Array<(e: ToolExecuteBeforeEvent) => Promise<void> | void> = [];
    const afterCbs: Array<(e: ToolExecuteAfterEvent) => Promise<void> | void> = [];
    const ctx = {
      tool: {
        hook: async (name: string, cb: (e: never) => Promise<void> | void) => {
          if (name === "execute.before") beforeCbs.push(cb as (e: ToolExecuteBeforeEvent) => Promise<void> | void);
          if (name === "execute.after") afterCbs.push(cb as (e: ToolExecuteAfterEvent) => Promise<void> | void);
          return {};
        },
      },
      location: { directory: ws },
    };
    await registerPatchRaceHooks(ctx as never, { stateRoot, state });
    expect(beforeCbs).toHaveLength(1);
    expect(afterCbs).toHaveLength(1);

    const readEvent = await loadBefore("before-read", ws);
    await (beforeCbs[0] as (e: ToolExecuteBeforeEvent) => Promise<void>)(readEvent);
    const writeEvent = await loadBefore("before-write", ws);
    await (beforeCbs[0] as (e: ToolExecuteBeforeEvent) => Promise<void>)(writeEvent);
    const stagingPath = writeEvent.input.path as string;
    expect(stagingPath).toContain(".opencode.staging");
    await writeFile(stagingPath, AGENT_TEXT);
    const afterEvent = await loadAfter("after-write", ws);
    await (afterCbs[0] as (e: ToolExecuteAfterEvent) => Promise<void>)(afterEvent);
    const metadata = (afterEvent.result as { metadata: { patchrace: { coverage: string } } }).metadata;
    expect(metadata.patchrace.coverage).toBe("committed");
    expect((await targetBytes(ws)).toString("utf8")).toBe(AGENT_TEXT);
  });

  it("a stale write refused by the registered before callback throws OpenCodeHookRefusal", async () => {
    const { ws, stateRoot } = await freshWorkspace();
    const state = createAdapterState();
    const beforeCbs: Array<(e: ToolExecuteBeforeEvent) => Promise<void> | void> = [];
    const ctx = {
      tool: {
        hook: async (name: string, cb: (e: never) => Promise<void> | void) => {
          if (name === "execute.before") beforeCbs.push(cb as (e: ToolExecuteBeforeEvent) => Promise<void> | void);
          return {};
        },
      },
      location: { directory: ws },
    };
    await registerPatchRaceHooks(ctx as never, { stateRoot, state });
    await (beforeCbs[0] as (e: ToolExecuteBeforeEvent) => Promise<void>)(await loadBefore("before-read", ws));
    await writeFile(join(ws, "src", "total.ts"), HUMAN_CONFLICT_TEXT);
    await expect(
      (beforeCbs[0] as (e: ToolExecuteBeforeEvent) => Promise<void>)(await loadBefore("before-write", ws)),
    ).rejects.toBeInstanceOf(OpenCodeHookRefusal);
  });

  it("createPatchRacePlugin returns id patchrace with a setup that registers both hooks; setup without a workspace throws", async () => {
    const plugin = createPatchRacePlugin();
    expect(plugin.id).toBe("patchrace");
    let registered = 0;
    const ctx = {
      tool: { hook: async () => { registered += 1; return {}; } },
      location: { directory: "/tmp/patchrace-plugin-test-ws" },
    };
    await plugin.setup(ctx as never);
    expect(registered).toBe(2);
    await expect(plugin.setup({ tool: { hook: async () => ({}) } } as never)).rejects.toThrow(
      "workspace root",
    );
  });

  it("the staging path helper stays inside the state dir (never the workspace)", async () => {
    const { ws, stateRoot } = await freshWorkspace();
    const store = await openTestStore(ws, stateRoot);
    const staging = stagingPathFor(store, "pr_0123456789abcdef0123456789abcdef", "src/total.ts");
    expect(staging.startsWith(stateRoot)).toBe(true);
    expect(staging).toContain(".opencode.staging");
    expect(staging).not.toContain(join(ws, "src"));
  });
});

describe(".opencode/plugins/patchrace/ — usable plugin example", () => {
  it("plugin entry uses Plugin.define + ctx.tool.hook execute.before/after and wires registerPatchRaceHooks", async () => {
    const entry = await readFile(
      join(process.cwd(), ".opencode", "plugins", "patchrace", "index.ts"),
      "utf8",
    );
    expect(entry).toContain('Plugin.define');
    expect(entry).toContain('"patchrace"');
    expect(entry).toContain('registerPatchRaceHooks');
    expect(entry).toContain("execute.before");
    expect(entry).toContain("execute.after");
    expect(entry).toContain("@opencode/plugin");
  });

  it("plugin README documents install, the protected tools, and the unprotected channels + patch refusal (FIX-R1)", async () => {
    const readme = await readFile(
      join(process.cwd(), ".opencode", "plugins", "patchrace", "README.md"),
      "utf8",
    );
    expect(readme).toContain("read");
    expect(readme).toContain("write");
    expect(readme).toContain("patch");
    expect(readme).toContain("bash");
    expect(readme).toContain("MCP");
    expect(readme).toContain("NOT protected");
  });
});
