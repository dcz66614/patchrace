/**
 * P037 PatchRace — Claude Code adapter (T008).
 *
 * Source of truth:
 * - `01_spec/IMPLEMENTATION_PLAN.md` §5 T008 (Claude Code explicit
 *   Read/Write/Edit tools join PatchRace; unknown tools must never be
 *   marked protected) and §14 item 10 (Claude Code Hooks official
 *   article, https://claude.com/resources/articles/how-to-configure-hooks
 *   — verified by reading the live article 2026-12-02; the hook
 *   semantics below are taken from that article, not from memory)
 * - `01_spec/PROJECT_BOOK.md` §3 (product scope: only the two named
 *   adapters; any write channel an adapter does not cover must be
 *   marked explicitly as NOT protected), §4.4 (CLI contract),
 *   §5.4 (conditional commit), §7.2 (exit codes)
 * - Frozen T003–T007 modules, used read-only through their public APIs:
 *   `captureSnapshot` (snapshot), `preparePatch` (patch),
 *   `performCheck` (CLI check: freshness + three-way merge via T005),
 *   `receiptForCheck` (receipt), `createCommitProvider` (T006 commit),
 *   `PatchStore` (storage). No frozen signature is changed here.
 *
 * Hook semantics (per the official article, verified 2026-12-02):
 * - Hooks are configured in settings JSON (`hooks` object; project
 *   `.claude/settings.json`, user `~/.claude/settings.json`, or local
 *   `.claude/settings.local.json`) as `{ hookEvent: [{ matcher,
 *   hooks: [{ type: "command", command }] }] }`. Matchers are
 *   case-sensitive; `"Write|Edit"` matches either tool, `"*"` matches
 *   all tools; MCP tools match as `"mcp__<server>__*"`.
 * - A hook receives JSON on stdin: `session_id`, `transcript_path`,
 *   `cwd`, `permission_mode`, `hook_event_name`, plus for tool hooks
 *   `tool_name` and `tool_input` (PostToolUse also receives the tool
 *   result). A hook answers on stdout with JSON and an exit code.
 * - Exit 0 means success (stdout JSON is processed, or added to
 *   context); exit 2 is a blocking error — stderr becomes the error
 *   message and the action is prevented; other exit codes are
 *   non-blocking errors. Structured JSON fields include `decision`
 *   (`approve` / `block` / `allow` / `deny`), `reason`, `continue`,
 *   and `updatedInput` (modify tool parameters before execution).
 * - Hooks run in the local environment with the user's permissions and
 *   a 60-second default timeout; matching hooks run in parallel.
 *
 * How this adapter uses those semantics (it is a hook *handler*: the
 * settings file invokes this module's compiled entry point, which reads
 * one hook JSON object from stdin and writes one JSON object to stdout):
 *
 * - PreToolUse / Read: capture the baseline snapshot (T003) and store
 *   it. The Read itself is approved; the snapshot is what later writes
 *   are checked against. A Read that cannot be snapshotted (missing
 *   file, symlink, binary, ...) is still approved — a read harms
 *   nothing — but is explicitly marked unprotected, and any later write
 *   without a baseline is blocked.
 * - PreToolUse / Write|Edit: the write is NEVER allowed to reach the
 *   target file directly. The intended content is derived from the
 *   tool input (`content` for Write; `old_string` -> `new_string`
 *   applied to the captured base for Edit), turned into a single-file
 *   unified diff, staged with `preparePatch` (T004) and checked with
 *   `performCheck` (T005 merge). Only when the check is READY is the
 *   tool call approved — with `updatedInput` redirecting `file_path`
 *   to a PatchRace staging file that holds the base bytes, so the
 *   tool's write lands in staging, not on the target. Any other
 *   outcome (no baseline, stale base, conflict, unsupported) blocks
 *   the tool call (`decision: "block"`), and the target file is left
 *   byte-for-byte unchanged.
 * - PostToolUse / Write|Edit: the staged bytes are re-derived into a
 *   patch (base -> staged content), re-checked, and — only when READY
 *   — committed through the T006 provider (`explicitApproval: true`:
 *   the Write/Edit tool invocation itself is the explicit write
 *   request, already gated by the PreToolUse freshness check, and the
 *   provider re-verifies freshness immediately before the exchange).
 *   The `ApplyReceipt` (book §7.1) is returned in the hook output.
 *   A stale or conflicting check refuses with a check receipt and the
 *   target is left unchanged. If the tool ignored the redirect and
 *   wrote the target directly, that is reported as an unprotected
 *   direct-write bypass — never papered over with a receipt.
 *
 * Protection scope — what this adapter does NOT cover (plan rule 11,
 * book §3): Bash, PowerShell, any MCP plugin, NotebookEdit, MultiEdit,
 * Glob/Grep/Task/WebFetch/WebSearch, and every other tool name are
 * explicitly classified `protected: false` with coverage
 * `"unsupported-tool"`. The adapter never claims they are protected,
 * never silently passes one off as protected, and the settings example
 * routes every tool through the PreToolUse classifier (matcher `"*"`)
 * precisely so that an unknown tool is *marked* unprotected in the
 * transcript instead of passing unseen. Shell/MCP writes bypass this
 * adapter entirely and must be closed or restricted by the user.
 *
 * Failure posture (fail closed, plan §3.2 / rule 10):
 * - A malformed hook input, an unknown hook event, an event/argv
 *   mismatch, or an unreadable workspace blocks a PreToolUse call
 *   (exit 2, stderr message, no stdout JSON).
 * - A PostToolUse call can never block retroactively, so its failures
 *   are reported as JSON with `protected: false` and exit 0.
 * - No baseline -> the write is blocked, with the remediation in the
 *   reason ("use the Read tool first; its hook captures the baseline").
 * - A new file (Write to a path that does not exist yet) has no human
 *   content to overwrite, so it is allowed — but explicitly marked
 *   `protected: false`, coverage `"new-file-create"`, never claimed as
 *   a PatchRace transaction. (TOCTOU caveat: a file created at the same
 *   path between the check and the write is outside the v1.0 model;
 *   see KNOWN_LIMITATIONS in the task handoff.)
 * - A Write/Edit whose content is byte-identical to the baseline is a
 *   no-op: approved, marked as such, nothing staged.
 * - A proposal with no trailing newline is staged and committed
 *   byte-exact: its canonical unified diff carries a
 *   `\ No newline at end of file` marker as the hunk's final line,
 *   which the T004 parser consumes since T004-FIX01 (before that
 *   fix the frozen parser rejected the encoding and the adapter
 *   refused such writes fail closed). `git apply --check` in
 *   `preparePatch` remains the second gate. (A base without a
 *   trailing newline whose proposal HAS one stages and commits
 *   normally; its `-` marker sits mid-hunk.)
 */

import { realpathSync, statSync } from "node:fs";
import { chmod, mkdir, open, readFile, rm, stat } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createCommitProvider } from "../commit/capability.js";
import { performCheck } from "../cli/index.js";
import { sha256Bytes, sha256Text, type Sha256Hex } from "../core/hash.js";
import { preparePatch, PatchError } from "../core/patch.js";
import { isValidReceipt, receiptForCheck } from "../core/receipt.js";
import { captureSnapshot, SnapshotError, type CapturedSnapshot } from "../core/snapshot.js";
import { PatchStore } from "../storage/store.js";
import type { ApplyReceipt, CheckResult } from "../core/types.js";

/** Claude Code tools this adapter protects. Anything else is unprotected. */
export const SUPPORTED_CLAUDE_TOOLS = ["Read", "Write", "Edit"] as const;
export type SupportedClaudeTool = (typeof SUPPORTED_CLAUDE_TOOLS)[number];

/** Write channels the adapter explicitly does NOT protect (plan rule 11). */
export const UNPROTECTED_CHANNELS: readonly string[] = [
  "Bash (including any shell command, e.g. PowerShell)",
  "any MCP plugin tool (mcp__*)",
  "NotebookEdit",
  "MultiEdit",
  "any other tool (Glob, Grep, Task, WebFetch, WebSearch, SlashCommand, ...)",
] as const;

/** Machine-readable coverage tag on every hook answer. */
export type ClaudeCoverage =
  | "read-baseline"
  | "read-baseline-failed"
  | "staged-redirect"
  | "noop-identical"
  | "new-file-create"
  | "no-baseline"
  | "prepare-refused"
  | "check-refused"
  | "committed"
  | "commit-refused"
  | "direct-write-bypass"
  | "no-staged-write"
  | "no-write-observed"
  | "unsupported-tool"
  | "path-rejected"
  | "hook-error";

/** The PatchRace detail block on every hook answer. */
export interface ClaudePatchRaceInfo {
  /**
   * True when PatchRace enforced its guard on this call: a baseline
   * was captured, a write was staged/redirected, a no-op was
   * recognised, a stale write was blocked or refused, or a commit
   * landed. False when the call passed through unprotected (unknown
   * tool, new-file create, missing baseline at PostToolUse time, a
   * direct-write bypass, or a hook error) — never claim protection
   * for those.
   */
  protected: boolean;
  coverage: ClaudeCoverage;
  tool: string;
  hookEvent: "PreToolUse" | "PostToolUse";
  relativePath?: string;
  snapshotId?: string;
  baseSha256?: string;
  patchId?: string;
  stagingPath?: string;
  receipt?: ApplyReceipt;
  /** For unsupported tools: the channels that stay unprotected. */
  unprotectedChannels?: readonly string[];
  /** Short machine-readable detail (the human text lives in `reason`). */
  detail?: string;
}

/**
 * Hook stdout JSON — the article's structured fields (`decision`,
 * `reason`, `updatedInput`) plus a namespaced `patchrace` block that
 * carries the machine-readable verdict. `decision` is the article's
 * control field; `patchrace.protected` is the PatchRace verdict and
 * the two must never contradict each other (a blocked write is never
 * `protected: true`, an unprotected tool is never `decision: "block"`
 * pretending to be a guard).
 */
export interface ClaudeHookOutput {
  decision: "approve" | "block" | "allow" | "deny";
  reason: string;
  updatedInput?: Record<string, unknown>;
  patchrace: ClaudePatchRaceInfo;
}

/** One parsed hook stdin object (article §"What hooks receive"). */
export interface ClaudeHookInput {
  hookEventName: "PreToolUse" | "PostToolUse";
  toolName: string;
  toolInput: Record<string, unknown>;
  toolResponse?: unknown;
  cwd: string;
  sessionId?: string;
  transcriptPath?: string;
}

/**
 * Validate a parsed JSON value as a Claude hook input. Fail closed:
 * any missing/mistyped field is a refusal, never a guess. Unknown
 * extra fields are ignored (Claude Code may add fields over time).
 */
export function parseHookInput(
  value: unknown,
): { ok: true; input: ClaudeHookInput } | { ok: false; reason: string } {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return { ok: false, reason: "hook input is not a JSON object" };
  }
  const v = value as Record<string, unknown>;
  const event = v.hook_event_name;
  if (event !== "PreToolUse" && event !== "PostToolUse") {
    return {
      ok: false,
      reason: `hook_event_name must be "PreToolUse" or "PostToolUse", got ${JSON.stringify(event)}`,
    };
  }
  if (typeof v.tool_name !== "string" || v.tool_name === "") {
    return { ok: false, reason: "hook input has no tool_name string" };
  }
  if (
    typeof v.tool_input !== "object" ||
    v.tool_input === null ||
    Array.isArray(v.tool_input)
  ) {
    return { ok: false, reason: "hook input has no tool_input object" };
  }
  if (typeof v.cwd !== "string" || v.cwd === "") {
    return { ok: false, reason: "hook input has no cwd string" };
  }
  if (v.session_id !== undefined && typeof v.session_id !== "string") {
    return { ok: false, reason: "hook input session_id is not a string" };
  }
  if (v.transcript_path !== undefined && typeof v.transcript_path !== "string") {
    return { ok: false, reason: "hook input transcript_path is not a string" };
  }
  return {
    ok: true,
    input: {
      hookEventName: event,
      toolName: v.tool_name,
      toolInput: v.tool_input as Record<string, unknown>,
      ...(v.tool_response !== undefined ? { toolResponse: v.tool_response } : {}),
      cwd: v.cwd,
      ...(typeof v.session_id === "string" ? { sessionId: v.session_id } : {}),
      ...(typeof v.transcript_path === "string"
        ? { transcriptPath: v.transcript_path }
        : {}),
    },
  };
}

/** Classify a tool name. Only Read/Write/Edit are protected; everything else is explicitly unprotected. */
export function classifyTool(toolName: string): {
  supported: boolean;
  tool: SupportedClaudeTool | null;
} {
  if ((SUPPORTED_CLAUDE_TOOLS as readonly string[]).includes(toolName)) {
    return { supported: true, tool: toolName as SupportedClaudeTool };
  }
  return { supported: false, tool: null };
}

/**
 * Turn a Claude `file_path` (usually absolute) into a workspace-relative
 * path for the frozen T002 policy, which rejects absolute paths. Returns
 * null when the path escapes the workspace.
 */
export function toWorkspaceRelative(
  workspaceRoot: string,
  filePath: string,
): string | null {
  if (typeof filePath !== "string" || filePath === "") return null;
  const abs = isAbsolute(filePath) ? resolve(filePath) : resolve(workspaceRoot, filePath);
  const root = resolve(workspaceRoot);
  const rel = relative(root, abs);
  if (rel === "" || rel === ".." || rel.startsWith("../") || isAbsolute(rel)) return null;
  // Normalise to forward slashes: the frozen policy and diff headers use them.
  return rel.split("\\").join("/");
}

/** Split UTF-8 bytes into lines, remembering whether the last line ends with a newline. */
function splitTextLines(bytes: Buffer): { lines: string[]; endsWithNewline: boolean } {
  const text = bytes.toString("utf8");
  if (text === "") return { lines: [], endsWithNewline: true };
  const endsWithNewline = text.endsWith("\n");
  const parts = text.split("\n");
  if (endsWithNewline) parts.pop();
  return { lines: parts, endsWithNewline };
}

/**
 * Build a single-file unified diff that replaces the whole base file
 * with the proposed content: one hunk, every base line `-`, every
 * proposed line `+`, no context lines. This is a valid unified diff
 * for `git apply` and for the T004 parser (which count-checks hunk
 * bodies), and it needs no diff algorithm — the adapter knows both
 * byte strings exactly. Returns null when base and proposed are
 * byte-identical (there is no patch to stage).
 *
 * The markers git requires for a missing trailing newline are emitted
 * exactly as in git's own canonical diff output (verified directly
 * against `git diff` / `git apply`): a `\ No newline at end of file`
 * marker after the last `-` line when the base lacks a trailing
 * newline (mid-hunk when the proposal is non-empty, the hunk's final
 * line when the proposal is empty — `git apply --check` rejects the
 * marker-less form there), and a marker after the last `+` line when
 * the proposal lacks one (the hunk's final line; without it `git
 * apply` silently appends a newline and the bytes come out wrong).
 * The T004 parser consumes both positions since T004-FIX01.
 */
export function buildFullFileDiff(
  relativePath: string,
  base: Buffer,
  proposed: Buffer,
): string | null {
  if (base.equals(proposed)) return null;
  const b = splitTextLines(base);
  const p = splitTextLines(proposed);
  const out: string[] = [
    `diff --git a/${relativePath} b/${relativePath}`,
    `--- a/${relativePath}`,
    `+++ b/${relativePath}`,
    `@@ -${b.lines.length === 0 ? 0 : 1},${b.lines.length} +${p.lines.length === 0 ? 0 : 1},${p.lines.length} @@`,
  ];
  for (let i = 0; i < b.lines.length; i++) {
    out.push(`-${b.lines[i] as string}`);
    // The base's last line has no trailing newline: mark it. Mid-hunk
    // when the proposal is non-empty (followed by `+` lines), the
    // hunk's final line when the proposal is empty.
    if (i === b.lines.length - 1 && !b.endsWithNewline) {
      out.push("\\ No newline at end of file");
    }
  }
  for (let i = 0; i < p.lines.length; i++) {
    out.push(`+${p.lines[i] as string}`);
    // The proposal's last line has no trailing newline: mark it as the
    // hunk's final line, so `git apply` reproduces the exact bytes
    // instead of silently appending a newline.
    if (i === p.lines.length - 1 && !p.endsWithNewline) {
      out.push("\\ No newline at end of file");
    }
  }
  return `${out.join("\n")}\n`;
}

/**
 * True iff the canonical unified diff for base -> proposed needs a
 * `\ No newline at end of file` marker as the hunk's final line.
 * That is the case exactly when the proposed content is non-empty and
 * lacks a trailing newline (its final `+` line is the hunk's last
 * line), or the proposal is empty while the base is non-empty and
 * lacks a trailing newline (the final `-` line is the hunk's last
 * line). A base that lacks a trailing newline while the proposal has
 * one is representable with the `-` marker mid-hunk and returns
 * false. Identical bytes return false (there is no diff at all).
 *
 * Diagnostic only since T004-FIX01: the T004 parser now consumes a
 * hunk-final marker, so this predicate no longer gates staging — a
 * proposal that needs the marker flows into `preparePatch`, where the
 * parser and `git apply --check` validate it.
 */
export function diffNeedsHunkFinalMarker(base: Buffer, proposed: Buffer): boolean {
  if (base.equals(proposed)) return false;
  if (proposed.length > 0) {
    return proposed[proposed.length - 1] !== 0x0a;
  }
  return base.length > 0 && base[base.length - 1] !== 0x0a;
}

/**
 * Apply an Edit tool's `old_string` -> `new_string` to the captured
 * base text. Fail closed: an empty `old_string` or one that does not
 * occur in the base refuses instead of guessing. `replaceAll`
 * replaces every occurrence; otherwise only the first.
 */
export function applyEditToBase(
  baseText: string,
  oldString: string,
  newString: string,
  replaceAll: boolean,
): { ok: true; text: string } | { ok: false; reason: string } {
  if (oldString === "") {
    return {
      ok: false,
      reason: "Edit old_string is empty; refusing to guess which text to replace",
    };
  }
  if (!baseText.includes(oldString)) {
    return {
      ok: false,
      reason:
        "Edit old_string was not found in the captured base snapshot; the edit cannot apply to the protected baseline (the file may have changed since it was read)",
    };
  }
  const text = replaceAll
    ? baseText.split(oldString).join(newString)
    : baseText.replace(oldString, newString);
  return { ok: true, text };
}

/** Options for the hook handlers. `stateRoot` is a test-only override (see `PatchStore.create`). */
export interface AdapterOptions {
  /** Workspace root; defaults to the hook input's `cwd`. */
  workspaceRoot?: string;
  /** Test-only store override; production callers must not pass it. */
  stateRoot?: string;
}

/** Result of handling one hook call. `output` is null only for exit-2 blocking errors. */
export interface HookHandlerResult {
  exitCode: 0 | 2;
  output: ClaudeHookOutput | null;
  /** stderr text for exit-2 results (the blocking error message). */
  stderr?: string;
}

function unprotectedOutput(
  input: ClaudeHookInput,
  coverage: ClaudeCoverage,
  reason: string,
  extra?: Partial<ClaudePatchRaceInfo>,
): ClaudeHookOutput {
  return {
    decision: "approve",
    reason,
    patchrace: {
      protected: false,
      coverage,
      tool: input.toolName,
      hookEvent: input.hookEventName,
      ...extra,
    },
  };
}

function blockedOutput(
  input: ClaudeHookInput,
  coverage: ClaudeCoverage,
  reason: string,
  extra?: Partial<ClaudePatchRaceInfo>,
): ClaudeHookOutput {
  return {
    decision: "block",
    reason,
    patchrace: {
      protected: true,
      coverage,
      tool: input.toolName,
      hookEvent: input.hookEventName,
      ...extra,
    },
  };
}

/**
 * Find the latest stored baseline snapshot for a workspace-relative
 * path. Snapshots live under both their snapshot id (`pr_*`) and any
 * patch id that staged them (`pp_*`); the newest `capturedAt` wins.
 * Corrupt or missing entries are skipped, never trusted. Returns null
 * when no baseline exists — the caller must then block the write.
 */
export async function findLatestSnapshot(
  store: PatchStore,
  relativePath: string,
): Promise<CapturedSnapshot | null> {
  const ids = await store.listPatches();
  let best: CapturedSnapshot | null = null;
  for (const id of ids) {
    let snap: CapturedSnapshot;
    try {
      snap = await store.readSnapshot(id);
    } catch {
      continue;
    }
    if (snap.record.relativePath !== relativePath) continue;
    if (snap.record.workspaceId !== store.workspaceId) continue;
    if (best === null || snap.record.capturedAt > best.record.capturedAt) {
      best = snap;
    }
  }
  return best;
}

/** Deterministic staging path for a file's redirected write (inside the state dir, never the workspace). */
export function stagingPathFor(
  store: PatchStore,
  snapshotId: string,
  relativePath: string,
): string {
  const tag = sha256Text(relativePath).slice(0, 16);
  return join(store.stateRoot, "staging", `${snapshotId}-${tag}.staging`);
}

async function writeStagingFile(store: PatchStore, path: string, bytes: Buffer): Promise<void> {
  await mkdir(join(store.stateRoot, "staging"), { recursive: true, mode: 0o700 });
  const handle = await open(path, "w", 0o600);
  try {
    await handle.writeFile(bytes);
    await handle.sync();
  } finally {
    await handle.close();
  }
  await chmod(path, 0o600);
}

async function openStore(
  workspaceRoot: string,
  options: AdapterOptions | undefined,
): Promise<PatchStore> {
  return options?.stateRoot !== undefined
    ? PatchStore.create(workspaceRoot, { stateRoot: options.stateRoot })
    : PatchStore.create(workspaceRoot);
}

function toolFilePath(input: ClaudeHookInput): string | null {
  const raw = input.toolInput.file_path;
  return typeof raw === "string" && raw !== "" ? raw : null;
}

/** Human-readable check verdict for reasons (never echoes file content). */
function describeCheck(check: CheckResult): string {
  switch (check.decision) {
    case "READY":
      return "base still valid (READY)";
    case "STALE_BASE":
      return "base is stale (STALE_BASE)";
    case "STALE_BASE_CLEAN_REBASE":
      return "base is stale but a clean rebase candidate exists (STALE_BASE_CLEAN_REBASE); it is staged only, never auto-applied";
    case "STALE_BASE_CONFLICT":
      return `base is stale with ${check.conflicts.length} conflicting section(s) (STALE_BASE_CONFLICT)`;
    case "UNSUPPORTED":
      return "outside the v1.0 support range (UNSUPPORTED)";
  }
}

/** Stage a prepared patch's snapshot under the patch id, as the CLI does, so `performCheck` can find it. */
async function stageSnapshotUnderPatchId(
  store: PatchStore,
  patchId: string,
  snapshot: CapturedSnapshot,
): Promise<void> {
  await store.saveSnapshot(patchId, snapshot);
}

async function handlePreToolUse(
  input: ClaudeHookInput,
  options: AdapterOptions | undefined,
): Promise<HookHandlerResult> {
  const workspaceRoot = options?.workspaceRoot ?? input.cwd;
  const classified = classifyTool(input.toolName);
  if (!classified.supported) {
    return {
      exitCode: 0,
      output: {
        decision: "approve",
        reason:
          `PatchRace does NOT protect the ${input.toolName} tool: only the explicit Read/Write/Edit file tools are covered. ` +
          `This call passes through unprotected. Unprotected channels include: ${UNPROTECTED_CHANNELS.join("; ")}. ` +
          `Shell, MCP, and other direct file writes bypass PatchRace entirely and must be closed or restricted by the user.`,
        patchrace: {
          protected: false,
          coverage: "unsupported-tool",
          tool: input.toolName,
          hookEvent: "PreToolUse",
          unprotectedChannels: UNPROTECTED_CHANNELS,
        },
      },
    };
  }

  let store: PatchStore;
  try {
    const st = await stat(workspaceRoot);
    if (!st.isDirectory()) throw new Error("workspace root is not a directory");
    store = await openStore(workspaceRoot, options);
  } catch (err) {
    return {
      exitCode: 2,
      output: null,
      stderr: `patchrace claude-code hook: cannot open workspace "${workspaceRoot}": ${(err as Error).message}`,
    };
  }

  const rawPath = toolFilePath(input);
  if (rawPath === null) {
    return {
      exitCode: 2,
      output: null,
      stderr: `patchrace claude-code hook: ${input.toolName} tool_input has no file_path string; refusing to guess the target`,
    };
  }
  const relativePath = toWorkspaceRelative(workspaceRoot, rawPath);
  if (relativePath === null) {
    return {
      exitCode: 0,
      output: blockedOutput(
        input,
        "path-rejected",
        `PatchRace blocked the ${input.toolName} call: "${rawPath}" is outside the workspace "${workspaceRoot}"; the target was not touched.`,
        { relativePath: rawPath },
      ),
    };
  }

  // --- Read: capture the baseline; the read itself is approved. ---
  if (input.toolName === "Read") {
    try {
      const captured = await captureSnapshot(workspaceRoot, relativePath);
      await store.saveSnapshot(captured.record.snapshotId, captured);
      return {
        exitCode: 0,
        output: {
          decision: "approve",
          reason:
            `PatchRace captured the baseline for "${relativePath}" ` +
            `(snapshot ${captured.record.snapshotId}, base SHA-256 ${captured.record.baseSha256}). ` +
            `Later Write/Edit calls on this file will be checked against this baseline.`,
          patchrace: {
            protected: true,
            coverage: "read-baseline",
            tool: "Read",
            hookEvent: "PreToolUse",
            relativePath,
            snapshotId: captured.record.snapshotId,
            baseSha256: captured.record.baseSha256,
          },
        },
      };
    } catch (err) {
      const reason =
        err instanceof SnapshotError
          ? `could not capture a PatchRace baseline for "${relativePath}": ${err.message} (code ${err.code})`
          : `could not capture a PatchRace baseline for "${relativePath}": ${(err as Error).message}`;
      return {
        exitCode: 0,
        output: {
          decision: "approve",
          reason:
            `${reason}. The read itself is allowed (a read harms nothing), but this file has NO PatchRace baseline, ` +
            `so any later Write/Edit on it will be BLOCKED until a baseline is captured.`,
          patchrace: {
            protected: false,
            coverage: "read-baseline-failed",
            tool: "Read",
            hookEvent: "PreToolUse",
            relativePath,
            detail: reason,
          },
        },
      };
    }
  }

  // --- Write / Edit: never let the tool write the target directly. ---
  const tool = input.toolName as "Write" | "Edit";
  const snapshot = await findLatestSnapshot(store, relativePath);
  if (snapshot === null) {
    // A live capture here would be the wrong baseline: the agent's edit
    // was based on an earlier read, and blessing the *current* bytes
    // would hide exactly the staleness this adapter exists to catch.
    // A Write to a path that does not exist yet has no human content to
    // overwrite, so it is allowed — explicitly marked unprotected.
    let targetExists = false;
    try {
      const st = await stat(resolve(workspaceRoot, relativePath));
      targetExists = st.isFile();
    } catch {
      targetExists = false;
    }
    if (tool === "Write" && !targetExists) {
      return {
        exitCode: 0,
        output: unprotectedOutput(
          input,
          "new-file-create",
          `PatchRace does NOT protect this Write: "${relativePath}" does not exist yet, so there is no baseline snapshot and no existing content to overwrite. ` +
            `The file creation passes through unprotected; it is NOT a PatchRace transaction. ` +
            `Once the file exists, use the Read tool (its hook captures the baseline) before editing it.`,
          { relativePath },
        ),
      };
    }
    return {
      exitCode: 0,
      output: blockedOutput(
        input,
        "no-baseline",
        `PatchRace blocked the ${tool} call on "${relativePath}": no baseline snapshot exists for this file, ` +
          `so the write cannot be proven safe against the version the agent read. The target was not touched. ` +
          `Use the Read tool on this file first — its hook captures the baseline — then retry the ${tool}.`,
        { relativePath },
      ),
    };
  }

  // Derive the intended content from the tool input + the baseline.
  let proposedText: string;
  if (tool === "Write") {
    const content = input.toolInput.content;
    if (typeof content !== "string") {
      return {
        exitCode: 2,
        output: null,
        stderr: `patchrace claude-code hook: Write tool_input has no content string for "${relativePath}"; refusing to guess the intended content`,
      };
    }
    proposedText = content;
  } else {
    const oldString = input.toolInput.old_string;
    const newString = input.toolInput.new_string;
    if (typeof oldString !== "string" || typeof newString !== "string") {
      return {
        exitCode: 2,
        output: null,
        stderr: `patchrace claude-code hook: Edit tool_input has no old_string/new_string strings for "${relativePath}"; refusing to guess the intended content`,
      };
    }
    const replaceAll = input.toolInput.replace_all === true;
    const applied = applyEditToBase(
      snapshot.bytes.toString("utf8"),
      oldString,
      newString,
      replaceAll,
    );
    if (!applied.ok) {
      return {
        exitCode: 0,
        output: blockedOutput(
          input,
          "prepare-refused",
          `PatchRace blocked the Edit call on "${relativePath}": ${applied.reason}. The target was not touched.`,
          { relativePath, snapshotId: snapshot.record.snapshotId, baseSha256: snapshot.record.baseSha256 },
        ),
      };
    }
    proposedText = applied.text;
  }

  const proposedBytes = Buffer.from(proposedText, "utf8");
  // A proposal with no trailing newline is representable since
  // T004-FIX01: `buildFullFileDiff` emits the hunk-final
  // `\ No newline at end of file` marker git's canonical encoding
  // requires, the fixed parser consumes it, and `git apply --check`
  // in `preparePatch` remains the second gate — so it flows into
  // prepare below instead of being refused here.
  const diffText = buildFullFileDiff(relativePath, snapshot.bytes, proposedBytes);
  if (diffText === null) {
    return {
      exitCode: 0,
      output: {
        decision: "approve",
        reason:
          `PatchRace: the ${tool} content for "${relativePath}" is byte-identical to the captured baseline ` +
          `(snapshot ${snapshot.record.snapshotId}); the write changes nothing, so nothing was staged.`,
        patchrace: {
          protected: true,
          coverage: "noop-identical",
          tool,
          hookEvent: "PreToolUse",
          relativePath,
          snapshotId: snapshot.record.snapshotId,
          baseSha256: snapshot.record.baseSha256,
        },
      },
    };
  }

  let prepared;
  try {
    prepared = await preparePatch({
      workspaceRoot,
      snapshot,
      patchText: diffText,
      sourceTool: "claude-code",
      store,
    });
    await stageSnapshotUnderPatchId(store, prepared.record.patchId, snapshot);
  } catch (err) {
    const code = err instanceof PatchError ? err.code : "INTERNAL_ERROR";
    return {
      exitCode: 0,
      output: blockedOutput(
        input,
        "prepare-refused",
        `PatchRace blocked the ${tool} call on "${relativePath}": the patch could not be prepared (${code}: ${(err as Error).message}). The target was not touched.`,
        { relativePath, snapshotId: snapshot.record.snapshotId, baseSha256: snapshot.record.baseSha256 },
      ),
    };
  }

  let check: CheckResult;
  try {
    check = (await performCheck(store, workspaceRoot, prepared.record.patchId)).check;
  } catch (err) {
    return {
      exitCode: 0,
      output: blockedOutput(
        input,
        "check-refused",
        `PatchRace blocked the ${tool} call on "${relativePath}": the freshness check failed (${(err as Error).message}). The target was not touched.`,
        {
          relativePath,
          snapshotId: snapshot.record.snapshotId,
          baseSha256: snapshot.record.baseSha256,
          patchId: prepared.record.patchId,
        },
      ),
    };
  }

  if (check.decision !== "READY") {
    return {
      exitCode: 0,
      output: blockedOutput(
        input,
        "check-refused",
        `PatchRace blocked the ${tool} call on "${relativePath}": ${describeCheck(check)}. ` +
          `Staged as patch ${prepared.record.patchId}; review it with the PatchRace CLI (check/inspect) — ` +
          `a stale or conflicting patch is never auto-applied. The target was not touched.`,
        {
          relativePath,
          snapshotId: snapshot.record.snapshotId,
          baseSha256: snapshot.record.baseSha256,
          patchId: prepared.record.patchId,
        },
      ),
    };
  }

  // READY: redirect the tool's write into staging. The staging file
  // holds the base bytes so an Edit's old_string still matches; the
  // PostToolUse hook commits the staged result through T006.
  const stagingPath = stagingPathFor(store, snapshot.record.snapshotId, relativePath);
  try {
    await writeStagingFile(store, stagingPath, snapshot.bytes);
  } catch (err) {
    return {
      exitCode: 0,
      output: blockedOutput(
        input,
        "prepare-refused",
        `PatchRace blocked the ${tool} call on "${relativePath}": the staging file could not be written (${(err as Error).message}). The target was not touched.`,
        {
          relativePath,
          snapshotId: snapshot.record.snapshotId,
          baseSha256: snapshot.record.baseSha256,
          patchId: prepared.record.patchId,
        },
      ),
    };
  }
  return {
    exitCode: 0,
    output: {
      decision: "approve",
      reason:
        `PatchRace staged the ${tool} on "${relativePath}" as patch ${prepared.record.patchId} ` +
          `(base SHA-256 ${snapshot.record.baseSha256}; check READY) and redirected the tool's write to the staging file. ` +
          `The target file was NOT written directly; the PostToolUse hook will commit the staged result through PatchRace.`,
      updatedInput: { ...input.toolInput, file_path: stagingPath },
      patchrace: {
        protected: true,
        coverage: "staged-redirect",
        tool,
        hookEvent: "PreToolUse",
        relativePath,
        snapshotId: snapshot.record.snapshotId,
        baseSha256: snapshot.record.baseSha256,
        patchId: prepared.record.patchId,
        stagingPath,
      },
    },
  };
}

async function handlePostToolUse(
  input: ClaudeHookInput,
  options: AdapterOptions | undefined,
): Promise<HookHandlerResult> {
  const workspaceRoot = options?.workspaceRoot ?? input.cwd;
  const classified = classifyTool(input.toolName);
  if (!classified.supported || input.toolName === "Read") {
    if (input.toolName === "Read") {
      return {
        exitCode: 0,
        output: unprotectedOutput(
          input,
          "unsupported-tool",
          "PatchRace PostToolUse: a Read writes nothing, so there is nothing to commit for the Read tool.",
        ),
      };
    }
    return {
      exitCode: 0,
      output: unprotectedOutput(
        input,
        "unsupported-tool",
        `PatchRace does NOT protect the ${input.toolName} tool: only the explicit Read/Write/Edit file tools are covered. ` +
          `This call passes through unprotected. Unprotected channels include: ${UNPROTECTED_CHANNELS.join("; ")}.`,
        { unprotectedChannels: UNPROTECTED_CHANNELS },
      ),
    };
  }

  let store: PatchStore;
  try {
    const st = await stat(workspaceRoot);
    if (!st.isDirectory()) throw new Error("workspace root is not a directory");
    store = await openStore(workspaceRoot, options);
  } catch (err) {
    return {
      exitCode: 0,
      output: unprotectedOutput(
        input,
        "hook-error",
        `PatchRace PostToolUse could not verify the write: cannot open workspace "${workspaceRoot}" (${(err as Error).message}). No commit was attempted and no receipt exists; the write is NOT protected.`,
        { detail: (err as Error).message },
      ),
    };
  }

  const rawPath = toolFilePath(input);
  if (rawPath === null) {
    return {
      exitCode: 0,
      output: unprotectedOutput(
        input,
        "hook-error",
        "PatchRace PostToolUse could not verify the write: tool_input has no file_path string. No commit was attempted and no receipt exists; the write is NOT protected.",
      ),
    };
  }
  const relativePath = toWorkspaceRelative(workspaceRoot, rawPath);
  if (relativePath === null) {
    return {
      exitCode: 0,
      output: unprotectedOutput(
        input,
        "path-rejected",
        `PatchRace PostToolUse: "${rawPath}" is outside the workspace "${workspaceRoot}"; no commit was attempted and no receipt exists; the write is NOT protected.`,
        { relativePath: rawPath },
      ),
    };
  }

  const tool = input.toolName as "Write" | "Edit";
  const snapshot = await findLatestSnapshot(store, relativePath);
  if (snapshot === null) {
    return {
      exitCode: 0,
      output: unprotectedOutput(
        input,
        "no-baseline",
        `PatchRace PostToolUse: no baseline snapshot exists for "${relativePath}", so this ${tool} cannot be verified or committed through PatchRace. ` +
          `No receipt exists; the write (if the tool performed it) is NOT protected. Use the Read tool first so later writes are staged and committed.`,
        { relativePath },
      ),
    };
  }

  const stagingPath = stagingPathFor(store, snapshot.record.snapshotId, relativePath);
  let stagedBytes: Buffer;
  try {
    stagedBytes = await readFile(stagingPath);
  } catch {
    return {
      exitCode: 0,
      output: unprotectedOutput(
        input,
        "no-staged-write",
        `PatchRace PostToolUse: no staged write was found for "${relativePath}" (expected staging file missing). ` +
          `The PreToolUse redirect did not happen — the PreToolUse hook may not be installed, or the tool did not write to staging. ` +
          `No commit was attempted and no receipt exists; the write is NOT protected.`,
        { relativePath, snapshotId: snapshot.record.snapshotId, baseSha256: snapshot.record.baseSha256, stagingPath },
      ),
    };
  }

  // Read the current target: it tells us whether the tool wrote to
  // staging (redirect honoured) or straight to the target (redirect
  // ignored / PreToolUse missing).
  let currentBytes: Buffer | null = null;
  try {
    currentBytes = await readFile(resolve(workspaceRoot, relativePath));
  } catch {
    currentBytes = null;
  }
  const baseSha256 = snapshot.record.baseSha256;
  const stagedSha256 = sha256Bytes(stagedBytes);
  const targetSha256 = currentBytes === null ? null : sha256Bytes(currentBytes);

  if (stagedBytes.equals(snapshot.bytes)) {
    // The tool did not change the staging file.
    if (targetSha256 !== null && targetSha256 !== baseSha256) {
      // ...but the target did change: the tool wrote the target
      // directly, bypassing the redirect. Report it, do not bless it.
      return {
        exitCode: 0,
        output: unprotectedOutput(
          input,
          "direct-write-bypass",
          `PatchRace PostToolUse: DIRECT-WRITE BYPASS on "${relativePath}". The tool wrote the target file directly ` +
            `(target SHA-256 ${targetSha256} differs from base ${baseSha256}) while the staging file still holds the base. ` +
            `The PreToolUse redirect was ignored or not installed. No PatchRace commit happened and no receipt exists; ` +
            `this write is NOT protected. Re-read the file and retry the ${tool} with both hooks installed.`,
          {
            relativePath,
            snapshotId: snapshot.record.snapshotId,
            baseSha256,
            stagingPath,
            detail: `target ${targetSha256} != base ${baseSha256}, staged == base`,
          },
        ),
      };
    }
    return {
      exitCode: 0,
      output: {
        decision: "approve",
        reason:
          `PatchRace PostToolUse: no write was observed for "${relativePath}" (staging and target both still hold the base). Nothing to commit.`,
        patchrace: {
          protected: true,
          coverage: "no-write-observed",
          tool,
          hookEvent: "PostToolUse",
          relativePath,
          snapshotId: snapshot.record.snapshotId,
          baseSha256,
          stagingPath,
        },
      },
    };
  }

  // The staged bytes are the proposal. Re-derive the patch from the
  // *actual* staged bytes (not from what PreToolUse predicted), then
  // re-check freshness immediately before any commit. A staged
  // proposal with no trailing newline is representable since
  // T004-FIX01 (hunk-final marker; see PreToolUse above), so it
  // flows into prepare below.
  const diffText = buildFullFileDiff(relativePath, snapshot.bytes, stagedBytes);
  if (diffText === null) {
    // Unreachable given the equals() check above, but fail closed.
    return {
      exitCode: 0,
      output: unprotectedOutput(
        input,
        "hook-error",
        `PatchRace PostToolUse: staged content for "${relativePath}" is identical to the base, but the staging comparison said otherwise; refusing to commit. No receipt exists.`,
        { relativePath, snapshotId: snapshot.record.snapshotId, baseSha256 },
      ),
    };
  }
  let prepared;
  try {
    prepared = await preparePatch({
      workspaceRoot,
      snapshot,
      patchText: diffText,
      sourceTool: "claude-code",
      store,
    });
    await stageSnapshotUnderPatchId(store, prepared.record.patchId, snapshot);
  } catch (err) {
    const code = err instanceof PatchError ? err.code : "INTERNAL_ERROR";
    return {
      exitCode: 0,
      output: unprotectedOutput(
        input,
        "prepare-refused",
        `PatchRace PostToolUse: the staged write on "${relativePath}" could not be prepared as a patch (${code}: ${(err as Error).message}). No commit was attempted; the target was not touched by PatchRace and no receipt exists.`,
        {
          relativePath,
          snapshotId: snapshot.record.snapshotId,
          baseSha256,
          stagingPath,
          detail: (err as Error).message,
        },
      ),
    };
  }
  // The staged proposal must be exactly what preparePatch derived;
  // otherwise something tampered with the staging area mid-flight.
  if (prepared.proposedSha256 !== stagedSha256) {
    return {
      exitCode: 0,
      output: unprotectedOutput(
        input,
        "prepare-refused",
        `PatchRace PostToolUse: the staged proposal for "${relativePath}" does not match its own staged bytes (proposed ${prepared.proposedSha256} != staged ${stagedSha256}); refusing to commit. The target was not touched by PatchRace.`,
        {
          relativePath,
          snapshotId: snapshot.record.snapshotId,
          baseSha256,
          patchId: prepared.record.patchId,
          stagingPath,
        },
      ),
    };
  }

  let performed;
  try {
    performed = await performCheck(store, workspaceRoot, prepared.record.patchId);
  } catch (err) {
    return {
      exitCode: 0,
      output: unprotectedOutput(
        input,
        "hook-error",
        `PatchRace PostToolUse: the freshness check failed for "${relativePath}" (${(err as Error).message}). No commit was attempted; the target was not touched by PatchRace and no receipt exists.`,
        {
          relativePath,
          snapshotId: snapshot.record.snapshotId,
          baseSha256,
          patchId: prepared.record.patchId,
          detail: (err as Error).message,
        },
      ),
    };
  }
  const check = performed.check;
  if (check.decision !== "READY") {
    const receipt = receiptForCheck(prepared.record.patchId, check, "claude-code");
    return {
      exitCode: 0,
      output: {
        decision: "approve",
        reason:
          `PatchRace REFUSED to commit the ${tool} on "${relativePath}": ${describeCheck(check)}. ` +
            `The target file was left unchanged; the staged write is retained as patch ${prepared.record.patchId} for review (CLI check/inspect). Receipt: ${JSON.stringify(receipt)}.`,
        patchrace: {
          protected: true,
          coverage: "commit-refused",
          tool,
          hookEvent: "PostToolUse",
          relativePath,
          snapshotId: snapshot.record.snapshotId,
          baseSha256,
          patchId: prepared.record.patchId,
          stagingPath,
          receipt,
        },
      },
    };
  }

  // READY: commit through the T006 provider. The provider re-verifies
  // freshness immediately before the exchange and retains the
  // displaced version; any failure lands in STAGED_ONLY /
  // RECOVERY_REQUIRED, never in a silent overwrite.
  const provider = await createCommitProvider(workspaceRoot);
  const outcome = await provider.commit({
    patchId: prepared.record.patchId,
    workspaceRoot,
    targetPath: resolve(workspaceRoot, relativePath),
    candidateBytes: stagedBytes,
    expectedBaseSha256: baseSha256,
    explicitApproval: true,
    store,
  });
  if (!isValidReceipt(outcome.receipt)) {
    return {
      exitCode: 0,
      output: unprotectedOutput(
        input,
        "hook-error",
        `PatchRace PostToolUse: the commit provider returned an invalid receipt for "${relativePath}"; the outcome cannot be trusted. No receipt is reported; inspect the stored patch ${prepared.record.patchId} before retrying.`,
        {
          relativePath,
          snapshotId: snapshot.record.snapshotId,
          baseSha256,
          patchId: prepared.record.patchId,
          detail: `provider ${provider.name} status ${outcome.status}`,
        },
      ),
    };
  }
  if (outcome.status === "APPLIED") {
    await rm(stagingPath, { force: true }).catch(() => undefined);
    return {
      exitCode: 0,
      output: {
        decision: "approve",
        reason:
          `PatchRace COMMITTED the ${tool} on "${relativePath}" (patch ${prepared.record.patchId}) via provider ${provider.name}: ` +
            `applied SHA-256 ${outcome.receipt.appliedSha256}, displaced SHA-256 ${outcome.receipt.displacedSha256 ?? "(none)"}. Receipt: ${JSON.stringify(outcome.receipt)}.`,
        patchrace: {
          protected: true,
          coverage: "committed",
          tool,
          hookEvent: "PostToolUse",
          relativePath,
          snapshotId: snapshot.record.snapshotId,
          baseSha256,
          patchId: prepared.record.patchId,
          receipt: outcome.receipt,
        },
      },
    };
  }
  return {
    exitCode: 0,
    output: {
      decision: "approve",
      reason:
        `PatchRace did NOT apply the ${tool} on "${relativePath}": provider ${provider.name} returned ${outcome.status} (${outcome.code}: ${outcome.reason}). ` +
          `The target was left unchanged or restored; the patch stays staged as ${prepared.record.patchId}. Receipt: ${JSON.stringify(outcome.receipt)}.`,
      patchrace: {
        protected: true,
        coverage: "commit-refused",
        tool,
        hookEvent: "PostToolUse",
        relativePath,
        snapshotId: snapshot.record.snapshotId,
        baseSha256,
        patchId: prepared.record.patchId,
        stagingPath,
        receipt: outcome.receipt,
      },
    },
  };
}

/**
 * Handle one parsed hook input. Dispatches on `hook_event_name`.
 * `options.workspaceRoot` defaults to the input's `cwd`.
 */
export async function handleHookInput(
  input: ClaudeHookInput,
  options?: AdapterOptions,
): Promise<HookHandlerResult> {
  if (input.hookEventName === "PreToolUse") return handlePreToolUse(input, options);
  return handlePostToolUse(input, options);
}

/** Parse an `--hook-event <name>` argv flag, if present. */
export function hookEventFromArgv(argv: string[]): "PreToolUse" | "PostToolUse" | null {
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--hook-event" && i + 1 < argv.length) {
      const v = argv[i + 1] as string;
      if (v === "PreToolUse" || v === "PostToolUse") return v;
      return null;
    }
    if (typeof argv[i] === "string" && (argv[i] as string).startsWith("--hook-event=")) {
      const v = (argv[i] as string).slice("--hook-event=".length);
      if (v === "PreToolUse" || v === "PostToolUse") return v;
      return null;
    }
  }
  return null;
}

/**
 * Run one hook invocation end to end: parse argv + stdin JSON, handle
 * it, and render the result. `stdout` is the JSON line to print (empty
 * for exit-2 blocking errors); `stderr` carries the blocking message.
 * Pure (no process I/O) so tests can drive it directly.
 */
export async function runHook(
  argv: string[],
  stdinText: string,
  options?: AdapterOptions,
): Promise<{ exitCode: 0 | 2; stdout: string; stderr: string }> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdinText) as unknown;
  } catch {
    // Without even a JSON object we cannot know the event; the argv
    // flag is the only signal. PreToolUse must fail closed (exit 2);
    // a PostToolUse failure is reported, not fatal.
    if (hookEventFromArgv(argv) === "PostToolUse") {
      const output: ClaudeHookOutput = {
        decision: "approve",
        reason:
          "PatchRace PostToolUse could not verify the write: hook stdin is not valid JSON. No commit was attempted and no receipt exists; the write is NOT protected.",
        patchrace: {
          protected: false,
          coverage: "hook-error",
          tool: "",
          hookEvent: "PostToolUse",
        },
      };
      return { exitCode: 0, stdout: `${JSON.stringify(output)}\n`, stderr: "" };
    }
    return {
      exitCode: 2,
      stdout: "",
      stderr: "patchrace claude-code hook: hook stdin is not valid JSON; refusing to guess the tool call",
    };
  }
  const checked = parseHookInput(parsed);
  if (!checked.ok) {
    if (hookEventFromArgv(argv) === "PostToolUse") {
      const output: ClaudeHookOutput = {
        decision: "approve",
        reason: `PatchRace PostToolUse could not verify the write: ${checked.reason}. No commit was attempted and no receipt exists; the write is NOT protected.`,
        patchrace: { protected: false, coverage: "hook-error", tool: "", hookEvent: "PostToolUse" },
      };
      return { exitCode: 0, stdout: `${JSON.stringify(output)}\n`, stderr: "" };
    }
    return { exitCode: 2, stdout: "", stderr: `patchrace claude-code hook: ${checked.reason}` };
  }
  const input = checked.input;
  const argvEvent = hookEventFromArgv(argv);
  if (argvEvent !== null && argvEvent !== input.hookEventName) {
    const msg = `hook event mismatch: invoked for ${argvEvent} but stdin says ${input.hookEventName}; refusing to act on an ambiguous event`;
    // The invoked event decides the posture: a PreToolUse invocation
    // must fail closed (exit 2), a PostToolUse one can only report.
    if (argvEvent === "PostToolUse") {
      const output: ClaudeHookOutput = {
        decision: "approve",
        reason: `PatchRace PostToolUse could not verify the write: ${msg}. No commit was attempted and no receipt exists; the write is NOT protected.`,
        patchrace: { protected: false, coverage: "hook-error", tool: input.toolName, hookEvent: "PostToolUse" },
      };
      return { exitCode: 0, stdout: `${JSON.stringify(output)}\n`, stderr: "" };
    }
    return { exitCode: 2, stdout: "", stderr: `patchrace claude-code hook: ${msg}` };
  }
  const result = await handleHookInput(input, options);
  if (result.output === null) {
    return { exitCode: result.exitCode, stdout: "", stderr: result.stderr ?? "" };
  }
  return { exitCode: result.exitCode, stdout: `${JSON.stringify(result.output)}\n`, stderr: "" };
}

/**
 * Entry point: read one hook JSON object from stdin, handle it, write
 * one JSON object (or a blocking error) out. Only runs when this file
 * is the actual entry point (importing it from tests does not run it).
 */
export async function main(argv: string[]): Promise<number> {
  let stdinText = "";
  for await (const chunk of process.stdin) {
    stdinText += chunk.toString("utf8");
  }
  const result = await runHook(argv, stdinText);
  if (result.stdout !== "") process.stdout.write(result.stdout);
  if (result.stderr !== "") process.stderr.write(`${result.stderr}\n`);
  return result.exitCode;
}

/**
 * Auto-run only when this file is the actual entry point (T013-FIX03:
 * symlinks are resolved before comparing, so a hook command reached
 * through a symlink — global install, shared hooks directory — works):
 * `node dist/src/adapters/claude-code.js ...`, direct or reached
 * through a symlink / hard link / bind mount to it. Relative and
 * absolute invocations are equivalent: the invoked path is resolved
 * against the cwd first, then realpath'd. Importing this module from
 * tests (or any other script) does not run the hook.
 */
function realpathOrResolve(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    // Dangling link / missing file: fall back to the unresolved absolute
    // path so callers still get something comparable instead of an
    // exception (a later import failure, if any, is loud on its own).
    return resolve(path);
  }
}

/** True when two paths name the same file (same device + inode). Covers hard links and bind mounts, which realpath alone cannot see. */
function isSameFile(a: string, b: string): boolean {
  try {
    const sa = statSync(a);
    const sb = statSync(b);
    return sa.dev === sb.dev && sa.ino === sb.ino;
  } catch {
    return false;
  }
}

/** Absolute real path of this module file (symlinks resolved). */
function selfPath(): string {
  return realpathOrResolve(fileURLToPath(import.meta.url));
}

function isEntryPoint(): boolean {
  const invoked = process.argv[1];
  if (invoked === undefined) return false;
  const self = selfPath();
  const invokedReal = realpathOrResolve(resolve(invoked));
  if (invokedReal === self) return true;
  if (isSameFile(invokedReal, self)) return true;
  return false;
}

/**
 * True when the process was unmistakably launched as this hook — the
 * resolved argv[1] IS this module, or is a file sitting in this
 * module's own directory (`dist/src/adapters/`, checked here by
 * directory membership) — yet `isEntryPoint()` did not recognise it.
 * That can only mean the entry check itself is broken, so the process
 * must fail loudly instead of exiting 0 silently (T013-FIX03: a silent
 * exit 0 is read by Claude Code as "hook succeeded, no decision", and
 * the tool call then proceeds with no protection at all).
 *
 * Deliberately narrow, so importing this module never trips it — the
 * judgement looks only at the resolved path, never at the basename:
 * - vitest imports (argv[1] is a vitest worker file), imports from any
 *   other script, and CLI invocations never match — their resolved
 *   argv[1] lives outside this module's directory.
 * - The sibling adapter (`opencode-v2.js`) does not import this module,
 *   and the OpenCode plugin imports only `opencode-v2.js`, so running
 *   either directly never loads this guard at all.
 * - A script merely *named* `claude-code` that imports this module
 *   does not match either: only the resolved path counts, never the
 *   unresolved basename.
 * With the current matching logic the first formulation agrees with
 * `isEntryPoint()`, so it is a defensive tripwire for future edits to
 * it; the directory-membership formulation is reachable today (a script
 * in this directory that imports this module and is run directly) and
 * is covered by the regression test.
 */
function isUnrecognisedHookInvocation(): boolean {
  const invoked = process.argv[1];
  if (invoked === undefined) return false;
  const self = selfPath();
  const invokedReal = realpathOrResolve(resolve(invoked));
  if (invokedReal === self) return true;
  return dirname(invokedReal) === dirname(self);
}

if (isEntryPoint()) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (err) => {
      process.stderr.write(
        `patchrace claude-code hook: INTERNAL_ERROR: ${err instanceof Error ? err.message : String(err)}\n`,
      );
      process.exit(2);
    },
  );
} else if (isUnrecognisedHookInvocation()) {
  // T013-FIX03: never exit 0 silently when launched as the hook but not
  // recognised as the entry point — that was the symlink defect, and a
  // silent exit 0 lets the tool call proceed unprotected.
  process.stderr.write(
    `patchrace claude-code hook: INTERNAL_ERROR: invoked as the Claude Code hook (${process.argv[1]}) ` +
      `but the entry-point check did not recognise it; refusing to exit silently\n`,
  );
  process.exit(2);
}

// Re-exported for tests/consumers that validate receipts.
export { isValidReceipt };
export type { ApplyReceipt, CheckResult, Sha256Hex };
