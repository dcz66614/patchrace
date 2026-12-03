/**
 * P037 PatchRace — OpenCode V2 adapter (T009).
 *
 * Source of truth:
 * - `01_spec/IMPLEMENTATION_PLAN.md` §5 T009 (OpenCode V2 `execute.before` /
 *   `execute.after` tool hooks join explicit write/edit/apply_patch; only
 *   single-file explicit writes are protected; multi-file patch and shell
 *   writes are refused / marked unsupported, never silently passed) and
 *   §14 item 11 (OpenCode server plugins official doc,
 *   https://opencode.ai/docs/build/plugins/server/ — verified by reading
 *   the live doc 2026-12-02; the hook semantics below are taken from that
 *   doc, not from memory) and item 4 (OpenCode file-mutation.ts, current
 *   dev source — host-local lock serializes cooperating OpenCode changes;
 *   external writes can still race)
 * - `01_spec/PROJECT_BOOK.md` §3 (product scope: only the two named
 *   adapters; any write channel an adapter does not cover must be marked
 *   explicitly as NOT protected), §4.4 (CLI contract), §5.4 (conditional
 *   commit), §7.2 (exit codes)
 * - Frozen T003–T007 modules, used read-only through their public APIs:
 *   `captureSnapshot` (snapshot), `preparePatch` (patch),
 *   `performCheck` (CLI check: freshness + three-way merge via T005),
 *   `receiptForCheck` (receipt), `createCommitProvider`
 *   (T006 commit), `PatchStore` (storage). No frozen signature is changed
 *   here. `src/core/patch.ts` is NOT touched (parallel T004-FIX01 owns it);
 *   only its public `preparePatch` API is called.
 *
 * FIX-R1 (final review R1, P0-01; see
 * `01_spec/SPEC_AMENDMENT_A_OPENCODE_PATCH_REFUSAL.md`): v1.0.0 let
 * `patch`/`apply_patch` write the target directly and blessed the result
 * with a `TOOL_APPLIED_VERIFIED` receipt, leaving a residual window in
 * which an external (human) write between the before-hook check and the
 * tool's write was silently overwritten. That path is now REFUSED in
 * `execute.before` (coverage `patch-direct-refused`) and never verified
 * in `execute.after` (coverage `patch-direct-unprotected`, no receipt).
 * The residual window is closed by the refusal: there is no longer a
 * direct-patch path at all. Only `write`/`edit` — staging redirect +
 * T006 atomic commit — are protected writes. This deliberately departs
 * from T009's original "single-file explicit writes are protected"
 * wording for patch; the amendment records the deviation.
 *
 * Hook semantics (per the official server-plugins doc, verified 2026-12-02):
 * - A V2 server plugin is `Plugin.define({ id, setup(ctx) })` from
 *   `@opencode/plugin`; `setup` runs when the plugin loads and may return a
 *   cleanup function. Plugins under `.opencode/plugins/` load automatically.
 * - Tool hooks are registered with `ctx.tool.hook("execute.before", cb)` and
 *   `ctx.tool.hook("execute.after", cb)`. The before event carries
 *   `event.tool` and `event.input` ("Inspect or replace tool input before
 *   execution"); the after event carries `event.status` (`"completed"` /
 *   `"error"`), `event.result` (mutable: the doc's example does
 *   `event.result = { ...event.result, metadata: { observed: true } }`)
 *   and `event.error` (`event.error.message`). A hook that throws rejects
 *   the tool call and the model sees the reason as the tool error (this
 *   throw-to-block behaviour is also how the V1 `tool.execute.before` hook
 *   worked, and is the documented V2 behaviour in the 2.0 plugin-API
 *   migration notes for tag v2.0.29: `ctx.tool.hook("execute.before",
 *   e => { e.tool, e.id, e.input })`, "throw to block").
 * - The doc does NOT spell out the after event's correlation fields, so
 *   this adapter reads them defensively: `event.tool` / `event.input` when
 *   present, else `event.id` / `event.callID` against the pending map the
 *   before hook recorded, else a `filePath`/`path` inside `event.result`,
 *   else (exactly one pending call) that call. When none of those identify
 *   the call, the after hook reports `protected: false` and commits
 *   nothing — never a guess.
 *
 * Tool names and inputs (OpenCode built-in tools, official docs):
 * - V2 canonical names are lowercase: `read`, `write`, `edit`, `patch`,
 *   `bash`/`shell`, `glob`, `grep`, `webfetch`, `task`, ... The V2 `read`
 *   takes `path`; `edit` takes `path`, `oldString`, `newString`,
 *   `replaceAll`; `write` takes `path`, `content`; `patch` takes
 *   `patchText` (`*** Add File` / `*** Update File` / `*** Delete File`
 *   sections, paths relative to the project root; exposed for supported
 *   GPT models, other models receive `edit`/`write` instead).
 * - V1 names still in the wild: `apply_patch` (same `***` patch format,
 *   `patchText`) and `filePath` instead of `path` for read/write/edit.
 *   This adapter accepts both spellings (`path` preferred, `filePath`
 *   as fallback) and both patch names, so one plugin covers V1 and V2
 *   call shapes. `patch`/`apply_patch` share the `edit` permission key.
 *
 * How this adapter uses those semantics (it is the hook *logic*: the
 * plugin entry under `.opencode/plugins/patchrace/` wires these handlers
 * into a real OpenCode runtime; the handlers below are pure functions of
 * the event + workspace, so tests can replay synthetic fixtures without
 * an OpenCode server):
 *
 * - execute.before / read: capture the baseline snapshot (T003) and store
 *   it. The read itself proceeds unchanged; the snapshot is what later
 *   writes are checked against. A read that cannot be snapshotted
 *   (missing file, directory, symlink, binary, ...) still proceeds, but
 *   is explicitly marked unprotected, and any later write without a
 *   baseline is refused.
 * - execute.before / write|edit: the write is NEVER allowed to reach the
 *   target file directly. The intended content is derived from the tool
 *   input (`content` for write; `old_string` -> `new_string` applied to
 *   the captured base for edit), turned into a single-file unified diff,
 *   staged with `preparePatch` (T004) and checked with `performCheck`
 *   (T005 merge). Only when the check is READY is the call allowed —
 *   with `event.input` rewritten so the tool writes a PatchRace staging
 *   file (which holds the base bytes, so an edit's oldString still
 *   matches) instead of the target. Any other outcome (no baseline,
 *   stale base, conflict, unsupported) throws `OpenCodeHookRefusal`,
 *   which OpenCode reports to the model as the tool error; the target
 *   file is left byte-for-byte unchanged.
 * - execute.before / patch|apply_patch: REFUSED, always (FIX-R1, R1
 *   P0-01). The `***` patch text is not even parsed: no patch direct
 *   write can be redirected to the PatchRace staging file (patch paths
 *   are workspace-relative by definition, so the patch text cannot name
 *   a staging file outside the workspace), and a direct write would
 *   leave the before->tool-write window open — an external write
 *   landing there would be silently overwritten and the after hook
 *   could not tell from the final bytes. The hook throws
 *   `OpenCodeHookRefusal` with coverage `patch-direct-refused` and
 *   tells the model to use `write`/`edit` instead (they go through the
 *   staging redirect + T006 atomic commit provider). The target file
 *   is never touched by this branch. Multi-file / Add / Delete / Move
 *   patch distinctions no longer exist: every patch call is refused
 *   for the same reason. The strict `***` parser below is still used
 *   by the after hook, which must re-derive the proposal from the
 *   patch text to report on a direct write it observes.
 * - execute.after / write|edit: the staged bytes are re-derived into a
 *   patch (base -> staged content), re-checked, and — only when READY —
 *   committed through the T006 provider (`explicitApproval: true`: the
 *   tool invocation itself is the explicit write request, already gated
 *   by the before-hook freshness check, and the provider re-verifies
 *   freshness immediately before the exchange). The `ApplyReceipt`
 *   (book §7.1) is attached to `event.result.metadata.patchrace` and
 *   returned. A stale or conflicting check refuses with a check receipt
 *   and the target is left unchanged. If the tool ignored the redirect
 *   and wrote the target directly, that is reported as an unprotected
 *   direct-write bypass — never papered over with a receipt.
 * - execute.after / patch|apply_patch: a direct patch write is NEVER
 *   verified and NEVER receives a receipt (FIX-R1). The target is
 *   re-read: if it still holds the base, nothing was written
 *   (`no-write-observed`, protected — nothing changed). If it holds
 *   something else, the write is reported as unprotected with no
 *   receipt — including the case where the target holds exactly the
 *   staged proposal (`patch-direct-unprotected`): target == proposal
 *   proves nothing, because an external write landing between the
 *   before-hook check and the tool's write is indistinguishable from
 *   the final bytes, and only the base is stored, so an overwritten
 *   human version is NOT recoverable. A mismatch keeps its existing
 *   `patch-result-mismatch` report; a tool error keeps `hook-error`.
 *
 * Residual window (patch/apply_patch only, stated plainly): CLOSED by
 * the FIX-R1 refusal — this path no longer exists. In v1.0.0 the tool
 * wrote the target directly, so an EXTERNAL write landing after the
 * before-hook READY check but before the tool's own write would be
 * overwritten by the tool, and the after hook could not tell from the
 * final bytes (target == proposal either way); the after hook then
 * issued a `TOOL_APPLIED_VERIFIED` receipt that said the tool applied
 * it and PatchRace verified the result. That receipt is gone: since
 * FIX-R1 the before hook refuses every patch/apply_patch call, so no
 * direct patch write is ever authorised, and any direct patch write
 * the after hook observes is reported unprotected with no receipt.
 * For write/edit the staging redirect + provider re-verification
 * closes the window between the before check and the write. Use
 * write/edit for guarded writes; there is no protected patch path.
 *
 * Protection scope — what this adapter does NOT cover (plan rule 11,
 * book §3): bash/shell, any MCP plugin tool, glob, grep, list, webfetch,
 * task, todowrite, and every other tool name are explicitly classified
 * `protected: false` with coverage `"unsupported-tool"`. The adapter
 * never claims they are protected, never silently passes one off as
 * protected. Shell/MCP writes bypass this adapter entirely and must be
 * closed or restricted by the user. The plugin registers the before hook
 * for every tool precisely so an unknown tool is *marked* unprotected in
 * the result metadata instead of passing unseen.
 *
 * Failure posture (fail closed, plan §3.2 / rule 10):
 * - A malformed before event, an unknown hook shape, or an unreadable
 *   workspace throws a refusal (the tool call is rejected).
 * - An after-hook failure can never block retroactively, so its failures
 *   are reported as `protected: false` results, never thrown.
 * - No baseline -> the write is refused, with the remediation in the
 *   reason ("use the read tool first; its hook captures the baseline").
 * - A new file (write to a path that does not exist yet) has no human
 *   content to overwrite, so it is allowed — but explicitly marked
 *   `protected: false`, coverage `"new-file-create"`, never claimed as
 *   a PatchRace transaction. (TOCTOU caveat: a file created at the same
 *   path between the check and the write is outside the v1.0 model.)
 * - A write/edit whose content is byte-identical to the baseline is a
 *   no-op: allowed, marked as such, nothing staged, input unmutated.
 * - A proposal with no trailing newline is staged with git's canonical
 *   `\ No newline at end of file` marker and committed byte-exact
 *   (T004-FIX01 fixed the parser to consume a hunk-final marker and the
 *   builder to emit it — the same fix the T008 Claude adapter took; an
 *   earlier draft of this adapter refused such proposals, which is now
 *   needlessly strict). A base without a trailing newline whose proposal
 *   HAS one stages and commits normally; its `-` marker sits mid-hunk.
 * - A patch chunk whose context does not match the base EXACTLY is
 *   refused (no fuzzy matching, see above).
 */

import { chmod, mkdir, open, readFile, rm, stat } from "node:fs/promises";
import { isAbsolute, join, relative, resolve } from "node:path";
import { createCommitProvider } from "../commit/capability.js";
import { performCheck } from "../cli/index.js";
import { sha256Bytes, sha256Text, type Sha256Hex } from "../core/hash.js";
import { preparePatch, PatchError, patchIdFor } from "../core/patch.js";
import { isValidReceipt, receiptForCheck } from "../core/receipt.js";
import { captureSnapshot, SnapshotError, type CapturedSnapshot } from "../core/snapshot.js";
import { PatchStore } from "../storage/store.js";
import type { ApplyReceipt, CheckResult } from "../core/types.js";

/**
 * OpenCode tools this adapter recognises. `read`/`write`/`edit` are
 * protected; `patch`/`apply_patch` stay in this list ONLY so they reach
 * the FIX-R1 refusal branch (`patch-direct-refused`) instead of falling
 * through to the unknown-tool passthrough — removing them from the list
 * would silently let patch calls through unprotected, which is exactly
 * the R1 P0-01 hole. Anything else is unprotected.
 */
export const SUPPORTED_OPENCODE_TOOLS = ["read", "write", "edit", "patch", "apply_patch"] as const;
export type SupportedOpenCodeTool = (typeof SUPPORTED_OPENCODE_TOOLS)[number];

/** Write channels the adapter explicitly does NOT protect (plan rule 11). */
export const UNPROTECTED_CHANNELS: readonly string[] = [
  "bash/shell (including any shell command, e.g. PowerShell)",
  "any MCP plugin tool",
  "glob, grep, list, webfetch, task, todowrite",
  "any other tool",
] as const;

/** Machine-readable coverage tag on every hook result. */
export type OpenCodeCoverage =
  | "read-baseline"
  | "read-baseline-failed"
  | "staged-redirect"
  | "patch-direct-refused"
  | "patch-direct-unprotected"
  | "noop-identical"
  | "new-file-create"
  | "no-baseline"
  | "prepare-refused"
  | "parse-refused"
  | "unsupported-patch"
  | "check-refused"
  | "committed"
  | "commit-refused"
  | "direct-write-bypass"
  | "patch-result-mismatch"
  | "no-staged-write"
  | "no-write-observed"
  | "cannot-verify"
  | "unsupported-tool"
  | "path-rejected"
  | "hook-error";

/** The PatchRace detail block attached to every hook result / result metadata. */
export interface OpenCodePatchRaceInfo {
  /**
   * True when PatchRace enforced its guard on this call: a baseline
   * was captured, a write was staged/redirected, a no-op was
   * recognised, a stale write was blocked or refused, or a commit
   * landed. False when the call passed through unprotected (unknown
   * tool, new-file create, missing baseline at after time, a
   * direct-write bypass, a patch mismatch, a direct patch write, or
   * a hook error) — never claim protection for those.
   */
  protected: boolean;
  coverage: OpenCodeCoverage;
  tool: string;
  hook: "execute.before" | "execute.after";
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

/** Result of handling one `execute.before` event. `thrown` is never set here; refusals throw. */
export interface OpenCodeBeforeResult {
  patchrace: OpenCodePatchRaceInfo;
  /** Human-readable reason (what the model would see on a refusal; refusals throw it instead). */
  reason: string;
  /** For write/edit redirects: which input field was rewritten to the staging path. */
  redirectedField?: "path" | "filePath";
}

/** Result of handling one `execute.after` event. Never throws. */
export interface OpenCodeAfterResult {
  patchrace: OpenCodePatchRaceInfo;
  /** Human-readable reason. */
  reason: string;
}

/** Thrown by `handleExecuteBefore` to refuse a tool call. OpenCode reports the message to the model as the tool error. */
export class OpenCodeHookRefusal extends Error {
  readonly coverage: OpenCodeCoverage;
  readonly tool: string;
  readonly relativePath?: string;
  constructor(coverage: OpenCodeCoverage, tool: string, message: string, relativePath?: string) {
    super(message);
    this.name = "OpenCodeHookRefusal";
    this.coverage = coverage;
    this.tool = tool;
    if (relativePath !== undefined) this.relativePath = relativePath;
  }
}

/**
 * The `execute.before` event, per the official server-plugins doc
 * (`event.tool`, `event.input`; the 2.0 migration notes also name
 * `event.id`). `callID`/`sessionID` are accepted as fallbacks for
 * correlating before/after; unknown extra fields are ignored.
 */
export interface ToolExecuteBeforeEvent {
  tool: string;
  input: Record<string, unknown>;
  id?: string;
  callID?: string;
  sessionID?: string;
  messageID?: string;
}

/**
 * The `execute.after` event, per the official server-plugins doc
 * (`event.status`, `event.result`, `event.error`). `tool`/`input` are
 * NOT named by the doc for after events, so they are optional here and
 * the handler falls back to the pending map / result fields (see the
 * module header) instead of assuming them.
 */
export interface ToolExecuteAfterEvent {
  tool?: string;
  input?: Record<string, unknown>;
  status: "completed" | "error";
  result?: unknown;
  error?: { message: string };
  id?: string;
  callID?: string;
  sessionID?: string;
  messageID?: string;
}

/** Minimal structural shape of an OpenCode V2 plugin context (`ctx`). Only what this adapter uses. */
export interface OpenCodeToolHookContext {
  hook(
    name: "execute.before",
    callback: (event: ToolExecuteBeforeEvent) => Promise<void> | void,
  ): Promise<unknown>;
  hook(
    name: "execute.after",
    callback: (event: ToolExecuteAfterEvent) => Promise<void> | void,
  ): Promise<unknown>;
}

export interface OpenCodePluginContext {
  tool: OpenCodeToolHookContext;
  location?: {
    directory: string;
    workspaceID?: string;
    project?: { id: string; directory: string; canonical: string };
  };
  options?: Record<string, unknown>;
}

/** One pending before-hook record, carried to the after hook in memory. */
export interface OpenCodePendingRecord {
  key: string;
  tool: string;
  relativePath: string;
  snapshotId: string;
  baseSha256: string;
  patchId: string;
  /** "staging-path": the tool was redirected (write/edit). FIX-R1: no
   * patch pending record is ever created — the before hook refuses
   * patch/apply_patch before recording anything — so there is no
   * "patch-direct" value any more. */
  redirectKind: "staging-path";
  stagingPath?: string;
  proposedSha256: string;
  before: OpenCodeBeforeResult;
}

/** Per-plugin-instance mutable state (pending before->after records). Created by `createAdapterState`; never module-global. */
export interface OpenCodeAdapterState {
  pending: Map<string, OpenCodePendingRecord>;
}

export function createAdapterState(): OpenCodeAdapterState {
  return { pending: new Map() };
}

/** Options for the hook handlers. `state` is the per-plugin pending map; a fresh one is created when omitted. */
export interface OpenCodeAdapterOptions {
  /** Workspace root; defaults to the plugin context's location directory (setup time). */
  workspaceRoot?: string;
  /** Test-only store override; production callers must not pass it. */
  stateRoot?: string;
  /** Per-plugin pending map; defaults to a fresh map (before/after correlation then only works within one handler's own map — pass one shared state for real use). */
  state?: OpenCodeAdapterState;
}

/** Classify a tool name. Only read/write/edit are protected; patch/apply_patch are recognised so they are refused (never silently passed); everything else is explicitly unprotected. */
export function classifyTool(toolName: string): {
  supported: boolean;
  tool: SupportedOpenCodeTool | null;
} {
  if ((SUPPORTED_OPENCODE_TOOLS as readonly string[]).includes(toolName)) {
    return { supported: true, tool: toolName as SupportedOpenCodeTool };
  }
  return { supported: false, tool: null };
}

/**
 * Turn an OpenCode `path`/`filePath` (usually absolute) into a
 * workspace-relative path for the frozen T002 policy, which rejects
 * absolute paths. Returns null when the path escapes the workspace.
 */
export function toWorkspaceRelative(workspaceRoot: string, filePath: string): string | null {
  if (typeof filePath !== "string" || filePath === "") return null;
  const abs = isAbsolute(filePath) ? resolve(filePath) : resolve(workspaceRoot, filePath);
  const root = resolve(workspaceRoot);
  const rel = relative(root, abs);
  if (rel === "" || rel === ".." || rel.startsWith("../") || isAbsolute(rel)) return null;
  return rel.split("\\").join("/");
}

/** The file-path field of a read/write/edit input: V2 `path`, V1 `filePath`. */
export function toolInputPath(input: Record<string, unknown>): string | null {
  const p = input.path;
  if (typeof p === "string" && p !== "") return p;
  const fp = input.filePath;
  if (typeof fp === "string" && fp !== "") return fp;
  return null;
}

/** Which path field(s) an input carries (for redirects: rewrite every field present). */
export function toolInputPathFields(input: Record<string, unknown>): Array<"path" | "filePath"> {
  const fields: Array<"path" | "filePath"> = [];
  if (typeof input.path === "string" && input.path !== "") fields.push("path");
  if (typeof input.filePath === "string" && input.filePath !== "") fields.push("filePath");
  return fields;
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
 * for `git apply` and for the frozen T004 parser (which count-checks
 * hunk bodies), and it needs no diff algorithm — the adapter knows
 * both byte strings exactly. Returns null when base and proposed are
 * byte-identical (there is no patch to stage).
 *
 * Newline markers (git's canonical encoding, T004-FIX01): a side
 * without a trailing newline gets a `\ No newline at end of file`
 * marker directly after its last `-` / `+` line — mid-hunk for the
 * `-` side when the proposal has a newline, hunk-final for the `+`
 * side when the proposal lacks one, and hunk-final for the `-` side
 * when the proposal is empty and the base lacks one. The FIX01 parser
 * consumes a hunk-final marker; without the marker `git apply` would
 * silently append a newline (or reject the marker-less empty-proposal
 * form), so emitting it is what makes the staged proposal byte-exact.
 * (Same builder as the T008 Claude adapter after FIX01.)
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
    // Directly after the last `-` line when the base lacks a trailing
    // newline: mid-hunk when `+` lines follow, hunk-final when the
    // proposal is empty. Valid once per side (FIX01 parser rule).
    if (i === b.lines.length - 1 && !b.endsWithNewline) {
      out.push("\\ No newline at end of file");
    }
  }
  for (let i = 0; i < p.lines.length; i++) {
    out.push(`+${p.lines[i] as string}`);
    // Hunk-final when the proposal lacks a trailing newline.
    if (i === p.lines.length - 1 && !p.endsWithNewline) {
      out.push("\\ No newline at end of file");
    }
  }
  return `${out.join("\n")}\n`;
}

/**
 * True iff the canonical unified diff for base -> proposed needs a
 * `\ No newline at end of file` marker as the hunk's final line.
 * Diagnostic only since T004-FIX01 (the parser now consumes that
 * marker and `buildFullFileDiff` emits it): callers no longer refuse
 * on this predicate — proposals flow into `preparePatch` and commit
 * byte-exact. Kept so tests and diagnostics can name the shape.
 */
export function diffNeedsHunkFinalMarker(base: Buffer, proposed: Buffer): boolean {
  if (base.equals(proposed)) return false;
  if (proposed.length > 0) {
    return proposed[proposed.length - 1] !== 0x0a;
  }
  return base.length > 0 && base[base.length - 1] !== 0x0a;
}

/**
 * Apply an edit tool's `oldString` -> `newString` to the captured
 * base text. Fail closed: an empty `oldString` or one that does not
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
      reason: "Edit oldString is empty; refusing to guess which text to replace",
    };
  }
  if (!baseText.includes(oldString)) {
    return {
      ok: false,
      reason:
        "Edit oldString was not found in the captured base snapshot; the edit cannot apply to the protected baseline (the file may have changed since it was read)",
    };
  }
  const text = replaceAll
    ? baseText.split(oldString).join(newString)
    : baseText.replace(oldString, newString);
  return { ok: true, text };
}

// ---------------------------------------------------------------------------
// OpenCode `***` patch format (Codex-style apply_patch / V2 `patch` tool)
// ---------------------------------------------------------------------------

/** One file section of an OpenCode patch document. */
export interface OpenCodePatchSection {
  kind: "add" | "update" | "delete";
  /** Path exactly as written in the section header (workspace-relative by definition). */
  path: string;
  /** `*** Move to:` target, when present after an Update header (v1 rename — unsupported). */
  moveTo?: string;
  /** Raw body lines of the section (everything up to the next section header / `*** End Patch`). */
  bodyLines: string[];
}

/** Result of parsing an OpenCode patch document. */
export type OpenCodePatchParseResult =
  | { ok: true; sections: OpenCodePatchSection[] }
  | { ok: false; reason: string };

const PATCH_BEGIN = "*** Begin Patch";
const PATCH_END = "*** End Patch";
const PATCH_END_OF_FILE = "*** End of File";

/**
 * Parse an OpenCode patch document strictly (Codex apply_patch format,
 * also used by the V2 `patch` tool):
 *
 * ```
 * *** Begin Patch
 * *** Add File: greeting.txt
 * +Hello
 * *** Update File: src/main.ts
 * @@ function greet() {
 * -  return "Hi";
 * +  return "Hello";
 *    }
 * *** Update File: old-name.txt
 * *** Move to: docs/new-name.txt
 * @@
 *    keep this text
 * *** Delete File: obsolete.txt
 * *** End Patch
 * ```
 *
 * Fail closed: missing `*** Begin Patch` / `*** End Patch`, an unknown
 * `***` marker, a `*** Move to:` outside an Update section, or a body
 * line before any section header is a parse refusal — never a guess.
 * Whitespace around markers is NOT trimmed inside body lines (context
 * and indentation are literal text); only the marker lines themselves
 * are matched after trimming trailing whitespace.
 */
export function parseOpenCodePatch(patchText: string): OpenCodePatchParseResult {
  const rawLines = patchText.split("\n");
  // Drop a single trailing empty line from a final newline; anything else is content.
  const lines =
    rawLines.length > 0 && rawLines[rawLines.length - 1] === "" ? rawLines.slice(0, -1) : rawLines;
  if (lines.length === 0) {
    return { ok: false, reason: "patch text is empty" };
  }
  const first = (lines[0] as string).trim();
  if (first !== PATCH_BEGIN) {
    return {
      ok: false,
      reason: `patch text must start with "${PATCH_BEGIN}", got ${JSON.stringify(first)}`,
    };
  }
  const last = (lines[lines.length - 1] as string).trim();
  if (last !== PATCH_END) {
    return {
      ok: false,
      reason: `patch text must end with "${PATCH_END}", got ${JSON.stringify(last)}`,
    };
  }
  const sections: OpenCodePatchSection[] = [];
  let current: OpenCodePatchSection | null = null;
  for (let i = 1; i < lines.length - 1; i++) {
    const line = lines[i] as string;
    const trimmed = line.trim();
    if (trimmed.startsWith("*** Add File:")) {
      const path = trimmed.slice("*** Add File:".length).trim();
      if (path === "") return { ok: false, reason: `*** Add File: header at line ${i + 1} has no path` };
      current = { kind: "add", path, bodyLines: [] };
      sections.push(current);
      continue;
    }
    if (trimmed.startsWith("*** Update File:")) {
      const path = trimmed.slice("*** Update File:".length).trim();
      if (path === "") return { ok: false, reason: `*** Update File: header at line ${i + 1} has no path` };
      current = { kind: "update", path, bodyLines: [] };
      sections.push(current);
      continue;
    }
    if (trimmed.startsWith("*** Delete File:")) {
      const path = trimmed.slice("*** Delete File:".length).trim();
      if (path === "") return { ok: false, reason: `*** Delete File: header at line ${i + 1} has no path` };
      current = { kind: "delete", path, bodyLines: [] };
      sections.push(current);
      continue;
    }
    if (trimmed.startsWith("*** Move to:")) {
      if (current === null || current.kind !== "update") {
        return { ok: false, reason: `*** Move to: at line ${i + 1} does not follow an *** Update File: header` };
      }
      if (current.moveTo !== undefined) {
        return { ok: false, reason: `duplicate *** Move to: at line ${i + 1}` };
      }
      const target = trimmed.slice("*** Move to:".length).trim();
      if (target === "") return { ok: false, reason: `*** Move to: at line ${i + 1} has no path` };
      current.moveTo = target;
      continue;
    }
    if (trimmed === PATCH_END_OF_FILE) {
      // Body line inside an update section (handled by applyPatchSectionToBase); must follow a section header.
      if (current === null) {
        return { ok: false, reason: `*** End of File at line ${i + 1} appears before any file section header` };
      }
      current.bodyLines.push(line);
      continue;
    }
    if (trimmed.startsWith("***")) {
      return { ok: false, reason: `unknown patch marker at line ${i + 1}: ${JSON.stringify(trimmed)}` };
    }
    if (current === null) {
      return { ok: false, reason: `patch body line ${i + 1} appears before any file section header` };
    }
    current.bodyLines.push(line);
  }
  if (sections.length === 0) {
    return { ok: false, reason: "patch contains no file sections" };
  }
  return { ok: true, sections };
}

/**
 * Apply one `*** Update File:` section to the captured base bytes, with
 * EXACT line matching only (no fuzzy matching).
 *
 * Section body grammar (per chunk, chunks split at `@@` anchor lines):
 * - `@@` or `@@ <text>`: anchor — when `<text>` is non-empty it must
 *   match a base line exactly at or after the cursor; the cursor moves
 *   to the line AFTER the anchor (the anchor names a line, it is not
 *   itself a change line). An empty `@@` seeks nothing.
 * - `" " + text`: context line — must equal the base line at the cursor.
 * - `"-" + text`: removed line — must equal the base line at the cursor.
 * - `"+" + text`: added line — emitted, cursor does not move.
 * - `""` (bare empty line): an empty context line (must equal an empty base line).
 * - `*** End of File`: must be the section's last body line; requires
 *   the cursor to be at end-of-file when reached.
 *
 * Lines after the last chunk that were not consumed are emitted
 * unchanged. The proposal keeps the base's trailing-newline state: if
 * the base ended with `\n` the proposal does too (an update that ends
 * the file with `*** End of File` after a `+` line still ends with
 * `\n`); a base without a trailing newline yields a proposal without
 * one — which `buildFullFileDiff` encodes with git's canonical
 * `\ No newline at end of file` marker (T004-FIX01) and commits
 * byte-exact.
 *
 * Returns `{ ok: false }` on any mismatch instead of guessing: the
 * caller refuses the patch call.
 */
export function applyPatchSectionToBase(
  base: Buffer,
  section: OpenCodePatchSection,
): { ok: true; bytes: Buffer } | { ok: false; reason: string } {
  if (section.kind !== "update") {
    return { ok: false, reason: `only an *** Update File: section can be applied to a base (got ${section.kind})` };
  }
  const { lines: baseLines, endsWithNewline } = splitTextLines(base);
  const out: string[] = [];
  let cursor = 0;
  let sawEndOfFile = false;
  const body = section.bodyLines;
  for (let i = 0; i < body.length; i++) {
    const line = body[i] as string;
    const trimmed = line.trim();
    if (trimmed === PATCH_END_OF_FILE) {
      if (i !== body.length - 1) {
        return { ok: false, reason: "*** End of File must be the last line of the update section" };
      }
      sawEndOfFile = true;
      break;
    }
    if (trimmed === "@@" || trimmed.startsWith("@@ ")) {
      const anchor = trimmed === "@@" ? "" : trimmed.slice(3);
      if (anchor !== "") {
        let found = -1;
        for (let j = cursor; j < baseLines.length; j++) {
          if (baseLines[j] === anchor) {
            found = j;
            break;
          }
        }
        if (found === -1) {
          return {
            ok: false,
            reason: `patch @@ anchor ${JSON.stringify(anchor)} does not match any line of the captured base at or after line ${cursor + 1}; refusing (exact matching only, no fuzzy seek)`,
          };
        }
        // Emit the base lines up to and including the anchor unchanged, then continue after it.
        for (let j = cursor; j <= found; j++) out.push(baseLines[j] as string);
        cursor = found + 1;
      }
      continue;
    }
    if (line.startsWith("+")) {
      out.push(line.slice(1));
      continue;
    }
    if (line.startsWith("-")) {
      const expected = line.slice(1);
      if (cursor >= baseLines.length || baseLines[cursor] !== expected) {
        return {
          ok: false,
          reason: `patch removal at line ${i + 1} does not match the captured base (expected ${JSON.stringify(expected)} at base line ${cursor + 1}); refusing (exact matching only)`,
        };
      }
      cursor += 1;
      continue;
    }
    if (line.startsWith(" ") || line === "") {
      const expected = line.startsWith(" ") ? line.slice(1) : "";
      if (cursor >= baseLines.length || baseLines[cursor] !== expected) {
        return {
          ok: false,
          reason: `patch context at line ${i + 1} does not match the captured base (expected ${JSON.stringify(expected)} at base line ${cursor + 1}); refusing (exact matching only)`,
        };
      }
      out.push(baseLines[cursor] as string);
      cursor += 1;
      continue;
    }
    return { ok: false, reason: `unrecognised patch body line ${i + 1}: ${JSON.stringify(line)} (update hunks use " ", "-", "+" or "@@")` };
  }
  if (sawEndOfFile && cursor !== baseLines.length) {
    return {
      ok: false,
      reason: `*** End of File requires the patch to reach the end of the base, but ${baseLines.length - cursor} base line(s) remain after the last hunk`,
    };
  }
  for (let j = cursor; j < baseLines.length; j++) out.push(baseLines[j] as string);
  const text = out.length === 0 ? "" : `${out.join("\n")}${endsWithNewline ? "\n" : ""}`;
  return { ok: true, bytes: Buffer.from(text, "utf8") };
}

/** Options for the hook handlers. `stateRoot` is a test-only override (see `PatchStore.create`). */
export interface AdapterOptions extends OpenCodeAdapterOptions {}

/** Validate a raw value as an `execute.before` event. Fail closed: any missing/mistyped field is a refusal, never a guess. */
export function parseBeforeEvent(
  value: unknown,
): { ok: true; event: ToolExecuteBeforeEvent } | { ok: false; reason: string } {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return { ok: false, reason: "execute.before event is not an object" };
  }
  const v = value as Record<string, unknown>;
  if (typeof v.tool !== "string" || v.tool === "") {
    return { ok: false, reason: "execute.before event has no tool string" };
  }
  if (typeof v.input !== "object" || v.input === null || Array.isArray(v.input)) {
    return { ok: false, reason: "execute.before event has no input object" };
  }
  return {
    ok: true,
    event: {
      tool: v.tool,
      input: v.input as Record<string, unknown>,
      ...(typeof v.id === "string" ? { id: v.id } : {}),
      ...(typeof v.callID === "string" ? { callID: v.callID } : {}),
      ...(typeof v.sessionID === "string" ? { sessionID: v.sessionID } : {}),
      ...(typeof v.messageID === "string" ? { messageID: v.messageID } : {}),
    },
  };
}

/** Validate a raw value as an `execute.after` event. Fail closed on a missing/mistyped `status`. */
export function parseAfterEvent(
  value: unknown,
): { ok: true; event: ToolExecuteAfterEvent } | { ok: false; reason: string } {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return { ok: false, reason: "execute.after event is not an object" };
  }
  const v = value as Record<string, unknown>;
  if (v.status !== "completed" && v.status !== "error") {
    return {
      ok: false,
      reason: `execute.after event status must be "completed" or "error", got ${JSON.stringify(v.status)}`,
    };
  }
  return {
    ok: true,
    event: {
      ...(typeof v.tool === "string" ? { tool: v.tool } : {}),
      ...(typeof v.input === "object" && v.input !== null && !Array.isArray(v.input)
        ? { input: v.input as Record<string, unknown> }
        : {}),
      status: v.status,
      ...(v.result !== undefined ? { result: v.result } : {}),
      ...(typeof v.error === "object" && v.error !== null && typeof (v.error as Record<string, unknown>).message === "string"
        ? { error: { message: (v.error as Record<string, unknown>).message as string } }
        : {}),
      ...(typeof v.id === "string" ? { id: v.id } : {}),
      ...(typeof v.callID === "string" ? { callID: v.callID } : {}),
      ...(typeof v.sessionID === "string" ? { sessionID: v.sessionID } : {}),
      ...(typeof v.messageID === "string" ? { messageID: v.messageID } : {}),
    },
  };
}

/** Correlation key for a before/after event pair. Prefers the durable call id. */
export function eventKey(event: {
  id?: string;
  callID?: string;
  sessionID?: string;
  messageID?: string;
  tool?: string;
}): string | null {
  if (typeof event.id === "string" && event.id !== "") return `id:${event.id}`;
  if (typeof event.callID === "string" && event.callID !== "") return `callID:${event.callID}`;
  if (
    typeof event.sessionID === "string" &&
    typeof event.messageID === "string" &&
    typeof event.tool === "string"
  ) {
    return `msg:${event.sessionID}:${event.messageID}:${event.tool}`;
  }
  return null;
}

/**
 * Find the latest stored baseline snapshot for a workspace-relative
 * path. Snapshots live under both their snapshot id (`pr_*`) and any
 * patch id that staged them (`pp_*`); the newest `capturedAt` wins.
 * Corrupt or missing entries are skipped, never trusted. Returns null
 * when no baseline exists — the caller must then refuse the write.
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
  return join(store.stateRoot, "staging", `${snapshotId}-${tag}.opencode.staging`);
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

function stateOf(options: AdapterOptions | undefined): OpenCodeAdapterState {
  return options?.state ?? createAdapterState();
}

function refusal(
  coverage: OpenCodeCoverage,
  tool: string,
  message: string,
  relativePath?: string,
): OpenCodeHookRefusal {
  return new OpenCodeHookRefusal(coverage, tool, message, relativePath);
}

function infoBase(
  tool: string,
  hook: "execute.before" | "execute.after",
  coverage: OpenCodeCoverage,
  prot: boolean,
): OpenCodePatchRaceInfo {
  return { protected: prot, coverage, tool, hook };
}

/**
 * Handle one `execute.before` event.
 *
 * Returns normally (possibly after mutating `event.input` to redirect
 * a write/edit to staging) when the call may proceed; throws
 * `OpenCodeHookRefusal` when the call must be rejected — OpenCode
 * reports the refusal message to the model as the tool error.
 * Unknown tools return an unprotected passthrough (never thrown, never
 * claimed protected). `options.workspaceRoot` must be set (from the
 * plugin location at setup); without it every call is refused.
 */
export async function handleExecuteBefore(
  event: ToolExecuteBeforeEvent,
  options?: AdapterOptions,
): Promise<OpenCodeBeforeResult> {
  const workspaceRoot = options?.workspaceRoot;
  const state = stateOf(options);
  const classified = classifyTool(event.tool);
  if (!classified.supported) {
    return {
      patchrace: {
        ...infoBase(event.tool, "execute.before", "unsupported-tool", false),
        unprotectedChannels: UNPROTECTED_CHANNELS,
      },
      reason:
        `PatchRace does NOT protect the ${event.tool} tool: only the explicit read/write/edit file tools are covered (patch/apply_patch are recognised and refused outright). ` +
          `This call passes through unprotected. Unprotected channels include: ${UNPROTECTED_CHANNELS.join("; ")}. ` +
          `Shell, MCP, and other direct file writes bypass PatchRace entirely and must be closed or restricted by the user.`,
    };
  }
  if (workspaceRoot === undefined || workspaceRoot === "") {
    throw refusal(
      "hook-error",
      event.tool,
      "PatchRace cannot guard this call: no workspace root is configured for the plugin (expected the project directory from the plugin location); refusing the tool call.",
    );
  }

  let store: PatchStore;
  try {
    const st = await stat(workspaceRoot);
    if (!st.isDirectory()) throw new Error("workspace root is not a directory");
    store = await openStore(workspaceRoot, options);
  } catch (err) {
    throw refusal(
      "hook-error",
      event.tool,
      `PatchRace cannot guard this call: cannot open workspace "${workspaceRoot}": ${(err as Error).message}`,
    );
  }

  const tool = event.tool as SupportedOpenCodeTool;

  // --- read: capture the baseline; the read itself proceeds unchanged. ---
  if (tool === "read") {
    const rawPath = toolInputPath(event.input);
    if (rawPath === null) {
      throw refusal(
        "hook-error",
        tool,
        "PatchRace cannot capture a baseline: the read input has no path/filePath string; refusing to guess the target.",
      );
    }
    const relativePath = toWorkspaceRelative(workspaceRoot, rawPath);
    if (relativePath === null) {
      throw refusal(
        "path-rejected",
        tool,
        `PatchRace refused the read: "${rawPath}" is outside the workspace "${workspaceRoot}".`,
        rawPath,
      );
    }
    try {
      const captured = await captureSnapshot(workspaceRoot, relativePath);
      await store.saveSnapshot(captured.record.snapshotId, captured);
      return {
        patchrace: {
          ...infoBase(tool, "execute.before", "read-baseline", true),
          relativePath,
          snapshotId: captured.record.snapshotId,
          baseSha256: captured.record.baseSha256,
        },
        reason:
          `PatchRace captured the baseline for "${relativePath}" ` +
            `(snapshot ${captured.record.snapshotId}, base SHA-256 ${captured.record.baseSha256}). ` +
            `Later write/edit calls on this file will be checked against this baseline (patch/apply_patch calls are refused outright).`,
      };
    } catch (err) {
      const reason =
        err instanceof SnapshotError
          ? `could not capture a PatchRace baseline for "${relativePath}": ${err.message} (code ${err.code})`
          : `could not capture a PatchRace baseline for "${relativePath}": ${(err as Error).message}`;
      return {
        patchrace: {
          ...infoBase(tool, "execute.before", "read-baseline-failed", false),
          relativePath,
          detail: reason,
        },
        reason:
          `${reason}. The read itself proceeds (a read harms nothing), but this file has NO PatchRace baseline, ` +
            `so any later write/edit on it will be REFUSED until a baseline is captured (patch/apply_patch are refused regardless).`,
      };
    }
  }

  // --- write / edit / patch / apply_patch: resolve the target + intended content. ---
  let relativePath: string;
  let proposedBytes: Buffer;
  let snapshot: CapturedSnapshot;

  if (tool === "patch" || tool === "apply_patch") {
    // FIX-R1 (R1 P0-01): REFUSE, always, before any parsing, staging,
    // or check. A patch/apply_patch direct write cannot be redirected
    // to the PatchRace staging file — its paths are workspace-relative
    // by definition — so allowing it would leave the before->tool-write
    // window open: an external (human) write landing there would be
    // silently overwritten, and the after hook could not tell from the
    // final bytes (v1.0.0 blessed exactly that outcome with a
    // TOOL_APPLIED_VERIFIED receipt). The target is never touched by
    // this branch, no snapshot is read, nothing is staged. Use write /
    // edit instead: they go through the staging redirect + T006 atomic
    // commit provider. See
    // 01_spec/SPEC_AMENDMENT_A_OPENCODE_PATCH_REFUSAL.md.
    throw refusal(
      "patch-direct-refused",
      tool,
      `PatchRace refused the ${tool} call: ${tool} writes the target file directly and cannot be redirected ` +
        `to a PatchRace staging file (its paths are workspace-relative), so the write is NOT protected — ` +
        `an external edit landing after this check could be silently overwritten and lost. ` +
        `Use write or edit instead: they are staged, redirected, and committed through PatchRace's atomic commit provider. ` +
        `The target was not touched.`,
    );
  } else {
    // write / edit
    const rawPath = toolInputPath(event.input);
    if (rawPath === null) {
      throw refusal(
        "hook-error",
        tool,
        `PatchRace cannot guard this ${tool} call: input has no path/filePath string; refusing to guess the target.`,
      );
    }
    const rel = toWorkspaceRelative(workspaceRoot, rawPath);
    if (rel === null) {
      throw refusal(
        "path-rejected",
        tool,
        `PatchRace refused the ${tool} call: "${rawPath}" is outside the workspace "${workspaceRoot}". The target was not touched.`,
        rawPath,
      );
    }
    relativePath = rel;
    const snap = await findLatestSnapshot(store, relativePath);
    if (snap === null) {
      let targetExists = false;
      try {
        const st = await stat(resolve(workspaceRoot, relativePath));
        targetExists = st.isFile();
      } catch {
        targetExists = false;
      }
      if (tool === "write" && !targetExists) {
        return {
          patchrace: {
            ...infoBase(tool, "execute.before", "new-file-create", false),
            relativePath,
          },
          reason:
            `PatchRace does NOT protect this write: "${relativePath}" does not exist yet, so there is no baseline snapshot and no existing content to overwrite. ` +
              `The file creation passes through unprotected; it is NOT a PatchRace transaction. ` +
              `Once the file exists, use the read tool (its hook captures the baseline) before editing it.`,
        };
      }
      throw refusal(
        "no-baseline",
        tool,
        `PatchRace refused the ${tool} call on "${relativePath}": no baseline snapshot exists for this file, ` +
          `so the write cannot be proven safe against the version the agent read. The target was not touched. ` +
          `Use the read tool on this file first — its hook captures the baseline — then retry the ${tool}.`,
        relativePath,
      );
    }
    snapshot = snap;
    let proposedText: string;
    if (tool === "write") {
      const content = event.input.content;
      if (typeof content !== "string") {
        throw refusal(
          "hook-error",
          tool,
          `PatchRace cannot guard this write call: input has no content string for "${relativePath}"; refusing to guess the intended content.`,
          relativePath,
        );
      }
      proposedText = content;
    } else {
      const oldString = event.input.oldString;
      const newString = event.input.newString;
      if (typeof oldString !== "string" || typeof newString !== "string") {
        throw refusal(
          "hook-error",
          tool,
          `PatchRace cannot guard this edit call: input has no oldString/newString strings for "${relativePath}"; refusing to guess the intended content.`,
          relativePath,
        );
      }
      const replaceAll = event.input.replaceAll === true;
      const applied = applyEditToBase(
        snapshot.bytes.toString("utf8"),
        oldString,
        newString,
        replaceAll,
      );
      if (!applied.ok) {
        throw refusal(
          "prepare-refused",
          tool,
          `PatchRace refused the edit call on "${relativePath}": ${applied.reason}. The target was not touched.`,
          relativePath,
        );
      }
      proposedText = applied.text;
    }
    proposedBytes = Buffer.from(proposedText, "utf8");
  }

  // Shared stage + check for write/edit (base -> proposed). Patch never reaches here (refused above).
  // A proposal without a trailing newline is NOT refused: its
  // canonical diff carries a `\ No newline at end of file` marker
  // (T004-FIX01) and commits byte-exact.
  const diffText = buildFullFileDiff(relativePath, snapshot.bytes, proposedBytes);
  if (diffText === null) {
    return {
      patchrace: {
        ...infoBase(tool, "execute.before", "noop-identical", true),
        relativePath,
        snapshotId: snapshot.record.snapshotId,
        baseSha256: snapshot.record.baseSha256,
      },
      reason:
        `PatchRace: the ${tool} content for "${relativePath}" is byte-identical to the captured baseline ` +
          `(snapshot ${snapshot.record.snapshotId}); the write changes nothing, so nothing was staged and the input was not rewritten.`,
    };
  }

  let prepared;
  try {
    prepared = await preparePatch({
      workspaceRoot,
      snapshot,
      patchText: diffText,
      sourceTool: "opencode-v2",
      store,
    });
    await stageSnapshotUnderPatchId(store, prepared.record.patchId, snapshot);
  } catch (err) {
    const code = err instanceof PatchError ? err.code : "INTERNAL_ERROR";
    throw refusal(
      "prepare-refused",
      tool,
      `PatchRace refused the ${tool} call on "${relativePath}": the patch could not be prepared (${code}: ${(err as Error).message}). The target was not touched.`,
      relativePath,
    );
  }

  let check: CheckResult;
  try {
    check = (await performCheck(store, workspaceRoot, prepared.record.patchId)).check;
  } catch (err) {
    throw refusal(
      "check-refused",
      tool,
      `PatchRace refused the ${tool} call on "${relativePath}": the freshness check failed (${(err as Error).message}). The target was not touched.`,
      relativePath,
    );
  }

  if (check.decision !== "READY") {
    throw refusal(
      "check-refused",
      tool,
      `PatchRace refused the ${tool} call on "${relativePath}": ${describeCheck(check)}. ` +
        `Staged as patch ${prepared.record.patchId}; review it with the PatchRace CLI (check/inspect) — ` +
        `a stale or conflicting patch is never auto-applied. The target was not touched.`,
      relativePath,
    );
  }

  const proposedSha256 = sha256Bytes(proposedBytes);
  const key = eventKey(event);

  // FIX-R1: no patch branch here any more. patch/apply_patch were
  // refused at the top of handleExecuteBefore, before any staging or
  // check, so only write/edit can reach this READY path.

  // write/edit READY: redirect the tool's write into staging. The staging
  // file holds the base bytes so an edit's oldString still matches; the
  // after hook commits the staged result through T006.
  const stagingPath = stagingPathFor(store, snapshot.record.snapshotId, relativePath);
  try {
    await writeStagingFile(store, stagingPath, snapshot.bytes);
  } catch (err) {
    throw refusal(
      "prepare-refused",
      tool,
      `PatchRace refused the ${tool} call on "${relativePath}": the staging file could not be written (${(err as Error).message}). The target was not touched.`,
      relativePath,
    );
  }
  const fields = toolInputPathFields(event.input);
  for (const field of fields) event.input[field] = stagingPath;
  const result: OpenCodeBeforeResult = {
    patchrace: {
      ...infoBase(tool, "execute.before", "staged-redirect", true),
      relativePath,
      snapshotId: snapshot.record.snapshotId,
      baseSha256: snapshot.record.baseSha256,
      patchId: prepared.record.patchId,
      stagingPath,
    },
    reason:
      `PatchRace staged the ${tool} on "${relativePath}" as patch ${prepared.record.patchId} ` +
        `(base SHA-256 ${snapshot.record.baseSha256}; check READY) and redirected the tool's write to the staging file. ` +
        `The target file was NOT written directly; the execute.after hook will commit the staged result through PatchRace.`,
    ...(fields[0] !== undefined ? { redirectedField: fields[0] } : {}),
  };
  if (key !== null) {
    state.pending.set(key, {
      key,
      tool,
      relativePath,
      snapshotId: snapshot.record.snapshotId,
      baseSha256: snapshot.record.baseSha256,
      patchId: prepared.record.patchId,
      redirectKind: "staging-path",
      stagingPath,
      proposedSha256,
      before: result,
    });
  }
  return result;
}

/** Resolve the target path of an after event (input path, result path, or pending record). */
function afterInputPath(event: ToolExecuteAfterEvent): string | null {
  if (event.input !== undefined) {
    const p = toolInputPath(event.input);
    if (p !== null) return p;
  }
  if (typeof event.result === "object" && event.result !== null && !Array.isArray(event.result)) {
    const r = event.result as Record<string, unknown>;
    if (typeof r.filePath === "string" && r.filePath !== "") return r.filePath;
    if (typeof r.path === "string" && r.path !== "") return r.path;
  }
  return null;
}

/**
 * Handle one `execute.after` event. Never throws: every failure is
 * reported as `protected: false` (or as a `commit-refused` receipt for
 * a check/provider refusal), and the result metadata carries the
 * PatchRace verdict when `event.result` is an object. The caller
 * (`registerPatchRaceHooks`) attaches `result.patchrace` to
 * `event.result.metadata.patchrace` from the returned value.
 */
export async function handleExecuteAfter(
  event: ToolExecuteAfterEvent,
  options?: AdapterOptions,
): Promise<OpenCodeAfterResult> {
  const workspaceRoot = options?.workspaceRoot;
  const state = stateOf(options);
  const key = eventKey(event);
  const pending = key !== null ? state.pending.get(key) : undefined;
  // Consume the pending record: one before-hook pairs with one after-hook.
  if (key !== null && pending !== undefined) state.pending.delete(key);

  const toolName = event.tool ?? pending?.tool ?? "";
  if (toolName === "") {
    return {
      patchrace: { ...infoBase("", "execute.after", "hook-error", false), detail: "execute.after event names no tool and no pending before-hook record matches; cannot identify the call" },
      reason:
        "PatchRace execute.after could not verify the tool call: the event names no tool and no pending before-hook record matches. " +
        "No commit was attempted and no receipt exists; the write (if the tool performed one) is NOT protected.",
    };
  }
  const classified = classifyTool(toolName);
  if (!classified.supported) {
    return {
      patchrace: {
        ...infoBase(toolName, "execute.after", "unsupported-tool", false),
        unprotectedChannels: UNPROTECTED_CHANNELS,
      },
      reason:
        `PatchRace does NOT protect the ${toolName} tool: only the explicit read/write/edit file tools are covered (patch/apply_patch are recognised and refused outright). ` +
          `This call passes through unprotected. Unprotected channels include: ${UNPROTECTED_CHANNELS.join("; ")}.`,
    };
  }
  const tool = toolName as SupportedOpenCodeTool;
  if (tool === "read") {
    return {
      patchrace: { ...infoBase(tool, "execute.after", "unsupported-tool", false) },
      reason: "PatchRace execute.after: a read writes nothing, so there is nothing to commit for the read tool.",
    };
  }
  if (workspaceRoot === undefined || workspaceRoot === "") {
    return {
      patchrace: { ...infoBase(tool, "execute.after", "hook-error", false), detail: "no workspace root configured" },
      reason:
        "PatchRace execute.after could not verify the write: no workspace root is configured for the plugin. " +
        "No commit was attempted and no receipt exists; the write is NOT protected.",
    };
  }

  let store: PatchStore;
  try {
    const st = await stat(workspaceRoot);
    if (!st.isDirectory()) throw new Error("workspace root is not a directory");
    store = await openStore(workspaceRoot, options);
  } catch (err) {
    return {
      patchrace: { ...infoBase(tool, "execute.after", "hook-error", false), detail: (err as Error).message },
      reason:
        `PatchRace execute.after could not verify the write: cannot open workspace "${workspaceRoot}" (${(err as Error).message}). ` +
        "No commit was attempted and no receipt exists; the write is NOT protected.",
    };
  }

  // Identify the target file: pending record first (it is authoritative
  // for the call the before hook staged), then the event input/result
  // path, then a single unconsumed pending record.
  let relativePath: string | null = pending?.relativePath ?? null;
  let rawPath: string | null = null;
  if (relativePath === null) {
    rawPath = afterInputPath(event);
    if (rawPath !== null) {
      // The input may name the staging file (the tool was redirected):
      // resolve it back to its target via the stored snapshots.
      if (rawPath.endsWith(".opencode.staging") || rawPath.includes("/staging/") || rawPath.includes("\\staging\\")) {
        const ids = await store.listPatches();
        for (const id of ids) {
          let snap: CapturedSnapshot;
          try {
            snap = await store.readSnapshot(id);
          } catch {
            continue;
          }
          if (stagingPathFor(store, snap.record.snapshotId, snap.record.relativePath) === rawPath) {
            relativePath = snap.record.relativePath;
            break;
          }
        }
        if (relativePath === null) {
          return {
            patchrace: { ...infoBase(tool, "execute.after", "hook-error", false), detail: `staging path ${rawPath} matches no stored snapshot` },
            reason:
              `PatchRace execute.after could not verify the write: the tool input names staging file "${rawPath}", ` +
              "which matches no stored baseline snapshot. No commit was attempted and no receipt exists; the write is NOT protected.",
          };
        }
      } else {
        relativePath = toWorkspaceRelative(workspaceRoot, rawPath);
        if (relativePath === null) {
          return {
            patchrace: { ...infoBase(tool, "execute.after", "path-rejected", false), relativePath: rawPath },
            reason:
              `PatchRace execute.after: "${rawPath}" is outside the workspace "${workspaceRoot}"; no commit was attempted and no receipt exists; the write is NOT protected.`,
          };
        }
      }
    }
  }
  if (relativePath === null) {
    // patch/apply_patch events carry no file path — the target comes
    // from the patch text's own `*** Update File:` header.
    if (
      (tool === "patch" || tool === "apply_patch") &&
      event.input !== undefined &&
      typeof event.input.patchText === "string"
    ) {
      const parsed = parseOpenCodePatch(event.input.patchText);
      if (
        parsed.ok &&
        parsed.sections.length === 1 &&
        (parsed.sections[0] as OpenCodePatchSection).kind === "update"
      ) {
        relativePath = toWorkspaceRelative(workspaceRoot, (parsed.sections[0] as OpenCodePatchSection).path);
      }
      if (relativePath === null) {
        return {
          patchrace: { ...infoBase(tool, "execute.after", "cannot-verify", false), detail: parsed.ok ? `patch touches ${parsed.sections.length} files` : parsed.reason },
          reason:
            `PatchRace execute.after cannot verify the ${tool}: its patch text does not name a single in-workspace file to update. ` +
              "No receipt exists; the write (if the tool performed one) is NOT protected.",
        };
      }
    }
    if (relativePath === null && state.pending.size === 1) {
      const only = [...state.pending.values()][0] as OpenCodePendingRecord;
      relativePath = only.relativePath;
      state.pending.delete(only.key);
    } else if (relativePath === null) {
      return {
        patchrace: { ...infoBase(tool, "execute.after", "hook-error", false), detail: "no tool input path, no result path, and no (unique) pending before-hook record" },
        reason:
          `PatchRace execute.after could not verify the ${tool} call: the event carries no file path and no pending before-hook record identifies it. ` +
          "No commit was attempted and no receipt exists; the write (if the tool performed one) is NOT protected.",
      };
    }
  }

  const snapshot = await findLatestSnapshot(store, relativePath);
  if (snapshot === null) {
    return {
      patchrace: { ...infoBase(tool, "execute.after", "no-baseline", false), relativePath },
      reason:
        `PatchRace execute.after: no baseline snapshot exists for "${relativePath}", so this ${tool} cannot be verified or committed through PatchRace. ` +
          "No receipt exists; the write (if the tool performed it) is NOT protected. Use the read tool first so later writes are staged and committed.",
    };
  }
  const baseSha256 = snapshot.record.baseSha256;
  const stagingPath = stagingPathFor(store, snapshot.record.snapshotId, relativePath);

  // Current target bytes (null when the file is gone).
  let currentBytes: Buffer | null = null;
  try {
    currentBytes = await readFile(resolve(workspaceRoot, relativePath));
  } catch {
    currentBytes = null;
  }
  const targetSha256 = currentBytes === null ? null : sha256Bytes(currentBytes);

  // --- patch / apply_patch: the tool wrote the target directly (or a
  // rogue tool ignored the before-hook refusal). This path NEVER
  // verifies and NEVER issues a receipt (FIX-R1, R1 P0-01): target ==
  // proposal proves nothing, because an external write landing between
  // the before-hook check and the tool's write is indistinguishable
  // from the final bytes. The proposal is re-derived from the event's
  // patchText + base (FIX-R1-P2, P2-R1-06: the old pending-record read was
  // removed — no patch pending record can ever exist, since the before hook
  // refuses every patch before recording anything) so the report can name
  // exactly what the tool claims to have applied. ---
  if (tool === "patch" || tool === "apply_patch") {
    // FIX-R1-P2 (P2-R1-06): the proposal is always re-derived from the
    // event's patchText + base — see the branch header above. The
    // pending-record read removed here was unreachable dead code.
    let proposedSha256: string;
    let patchId: string;
    {
      // Re-derive the proposal from the event input.
      const patchText =
        event.input !== undefined && typeof event.input.patchText === "string"
          ? (event.input.patchText as string)
          : null;
      if (patchText === null) {
        return {
          patchrace: { ...infoBase(tool, "execute.after", "cannot-verify", false), relativePath, snapshotId: snapshot.record.snapshotId, baseSha256 },
          reason:
            `PatchRace execute.after cannot verify the ${tool} on "${relativePath}": no pending before-hook record exists and the event carries no patchText to re-derive the proposal from. ` +
              "No receipt exists; the write (if the tool performed one) is NOT protected.",
        };
      }
      const parsed = parseOpenCodePatch(patchText);
      if (!parsed.ok || parsed.sections.length !== 1) {
        return {
          patchrace: { ...infoBase(tool, "execute.after", "cannot-verify", false), relativePath, snapshotId: snapshot.record.snapshotId, baseSha256, detail: parsed.ok ? `patch touches ${parsed.sections.length} files` : parsed.reason },
          reason:
            `PatchRace execute.after cannot verify the ${tool} on "${relativePath}": the patch text does not re-parse as a single-file update. ` +
              "No receipt exists; the write (if the tool performed one) is NOT protected.",
        };
      }
      const section = parsed.sections[0] as OpenCodePatchSection;
      if (section.kind !== "update" || section.path === undefined) {
        return {
          patchrace: { ...infoBase(tool, "execute.after", "cannot-verify", false), relativePath, snapshotId: snapshot.record.snapshotId, baseSha256 },
          reason:
            `PatchRace execute.after cannot verify the ${tool} on "${relativePath}": the patch text does not re-parse as a single-file update. ` +
              "No receipt exists; the write (if the tool performed one) is NOT protected.",
        };
      }
      const applied = applyPatchSectionToBase(snapshot.bytes, section);
      if (!applied.ok) {
        return {
          patchrace: { ...infoBase(tool, "execute.after", "cannot-verify", false), relativePath, snapshotId: snapshot.record.snapshotId, baseSha256, detail: applied.reason },
          reason:
            `PatchRace execute.after cannot verify the ${tool} on "${relativePath}": ${applied.reason}. ` +
              "No receipt exists; the write (if the tool performed one) is NOT protected.",
        };
      }
      proposedSha256 = sha256Bytes(applied.bytes);
      // The staged patch id is unknown without the pending record; use
      // the deterministic id for this snapshot+proposal (preparePatch's
      // own rule: patchIdFor(snapshotId, sha256(diff text))) so the
      // report names the staged patch. (FIX-R1: no patch is ever staged
      // by the before hook any more — this id only names the proposal
      // the tool claims to have applied.)
      const diff = buildFullFileDiff(relativePath, snapshot.bytes, applied.bytes);
      if (diff === null) {
        return {
          patchrace: { ...infoBase(tool, "execute.after", "cannot-verify", false), relativePath, snapshotId: snapshot.record.snapshotId, baseSha256 },
          reason:
            `PatchRace execute.after cannot verify the ${tool} on "${relativePath}": the re-derived proposal is identical to the base, which contradicts the observed target change. ` +
              "No receipt exists; the write (if the tool performed one) is NOT protected.",
        };
      }
      patchId = patchIdFor(snapshot.record.snapshotId, sha256Text(diff));
    }
    if (event.status === "error") {
      return {
        patchrace: { ...infoBase(tool, "execute.after", "hook-error", false), relativePath, snapshotId: snapshot.record.snapshotId, baseSha256, patchId, detail: event.error?.message ?? "tool reported an error" },
        reason:
          `PatchRace execute.after: the ${tool} on "${relativePath}" reported an error (${event.error?.message ?? "no message"}); nothing was verified and no receipt exists. ` +
            "No patch was staged by the before hook (patch calls are refused before staging); nothing was committed.",
      };
    }
    if (currentBytes === null) {
      return {
        patchrace: { ...infoBase(tool, "execute.after", "hook-error", false), relativePath, snapshotId: snapshot.record.snapshotId, baseSha256, patchId },
        reason:
          `PatchRace execute.after: the target "${relativePath}" cannot be read after the ${tool} completed. No receipt exists; the write is NOT protected.`,
      };
    }
    if (targetSha256 === baseSha256) {
      return {
        patchrace: { ...infoBase(tool, "execute.after", "no-write-observed", true), relativePath, snapshotId: snapshot.record.snapshotId, baseSha256, patchId },
        reason:
          `PatchRace execute.after: no write was observed for "${relativePath}" (the target still holds the base after the ${tool} completed). Nothing to verify.`,
      };
    }
    if (targetSha256 !== proposedSha256) {
      return {
        patchrace: { ...infoBase(tool, "execute.after", "patch-result-mismatch", false), relativePath, snapshotId: snapshot.record.snapshotId, baseSha256, patchId, detail: `target ${targetSha256} != staged proposal ${proposedSha256}` },
        reason:
          `PatchRace execute.after: PATCH-RESULT MISMATCH on "${relativePath}". The tool's result (SHA-256 ${targetSha256}) does not match the staged proposal ` +
            `(SHA-256 ${proposedSha256}) that the before hook checked. The write happened but was NOT the staged one, so no receipt is issued and the write is NOT protected. ` +
              `The baseline is still stored; re-read the file and redo the change with write or edit (a retry of ${tool} will be refused).`,
      };
    }
    // FIX-R1 (R1 P0-01): target == staged proposal. This proves
    // NOTHING about safety and earns NO receipt: an external (human)
    // write that landed between the before-hook check and the tool's
    // write is indistinguishable from the final bytes, so the human
    // version may already be lost — and it is NOT recoverable from the
    // store, which holds only the base. Report unprotected, always.
    return {
      patchrace: {
        ...infoBase(tool, "execute.after", "patch-direct-unprotected", false),
        relativePath,
        snapshotId: snapshot.record.snapshotId,
        baseSha256,
        patchId,
        detail: `target holds the staged proposal (SHA-256 ${proposedSha256}), but a direct ${tool} write is unprotected: an external write between the before-check and the tool write cannot be distinguished from the final bytes (see module header)`,
      },
      reason:
        `PatchRace does NOT protect the ${tool} on "${relativePath}": the tool wrote the target directly (it now holds the staged proposal, ` +
          `SHA-256 ${proposedSha256}), and a direct patch write is never verified and never receives a receipt — ` +
          `an external write landing between the before-hook check and the tool's write cannot be distinguished from the final bytes, ` +
          `so a human version overwritten there is NOT recoverable from the store (only the base, SHA-256 ${baseSha256}, is stored). ` +
          `Re-read the file and redo the change with write or edit, which go through the staging redirect and atomic commit.`,
    };
  }

  // --- write / edit: the tool was redirected to staging; commit the staged result. ---
  let stagedBytes: Buffer;
  try {
    stagedBytes = await readFile(stagingPath);
  } catch {
    return {
      patchrace: { ...infoBase(tool, "execute.after", "no-staged-write", false), relativePath, snapshotId: snapshot.record.snapshotId, baseSha256, stagingPath },
      reason:
        `PatchRace execute.after: no staged write was found for "${relativePath}" (expected staging file missing). ` +
          "The execute.before redirect did not happen — the before hook may not be installed, or the tool did not write to staging. " +
          "No commit was attempted and no receipt exists; the write is NOT protected.",
    };
  }

  if (stagedBytes.equals(snapshot.bytes)) {
    if (targetSha256 !== null && targetSha256 !== baseSha256) {
      return {
        patchrace: { ...infoBase(tool, "execute.after", "direct-write-bypass", false), relativePath, snapshotId: snapshot.record.snapshotId, baseSha256, stagingPath, detail: `target ${targetSha256} != base ${baseSha256}, staged == base` },
        reason:
          `PatchRace execute.after: DIRECT-WRITE BYPASS on "${relativePath}". The tool wrote the target file directly ` +
            `(target SHA-256 ${targetSha256} differs from base ${baseSha256}) while the staging file still holds the base. ` +
            "The execute.before redirect was ignored or not installed. No PatchRace commit happened and no receipt exists; " +
            `this write is NOT protected. Re-read the file and retry the ${tool} with both hooks installed.`,
      };
    }
    return {
      patchrace: { ...infoBase(tool, "execute.after", "no-write-observed", true), relativePath, snapshotId: snapshot.record.snapshotId, baseSha256, stagingPath },
      reason:
        `PatchRace execute.after: no write was observed for "${relativePath}" (staging and target both still hold the base). Nothing to commit.`,
    };
  }

  // The staged bytes are the proposal. Re-derive the patch from the
  // *actual* staged bytes (not from what the before hook predicted), then
  // re-check freshness immediately before any commit. A staged proposal
  // without a trailing newline is NOT refused: its canonical diff
  // carries a `\ No newline at end of file` marker (T004-FIX01) and
  // commits byte-exact.
  const stagedSha256 = sha256Bytes(stagedBytes);
  const diffText = buildFullFileDiff(relativePath, snapshot.bytes, stagedBytes);
  if (diffText === null) {
    return {
      patchrace: { ...infoBase(tool, "execute.after", "hook-error", false), relativePath, snapshotId: snapshot.record.snapshotId, baseSha256 },
      reason:
        `PatchRace execute.after: staged content for "${relativePath}" is identical to the base, but the staging comparison said otherwise; refusing to commit. No receipt exists.`,
    };
  }
  let prepared;
  try {
    prepared = await preparePatch({
      workspaceRoot,
      snapshot,
      patchText: diffText,
      sourceTool: "opencode-v2",
      store,
    });
    await stageSnapshotUnderPatchId(store, prepared.record.patchId, snapshot);
  } catch (err) {
    const code = err instanceof PatchError ? err.code : "INTERNAL_ERROR";
    return {
      patchrace: { ...infoBase(tool, "execute.after", "prepare-refused", false), relativePath, snapshotId: snapshot.record.snapshotId, baseSha256, stagingPath, detail: (err as Error).message },
      reason:
        `PatchRace execute.after: the staged write on "${relativePath}" could not be prepared as a patch (${code}: ${(err as Error).message}). No commit was attempted; the target was not touched by PatchRace and no receipt exists.`,
    };
  }
  if (prepared.proposedSha256 !== stagedSha256) {
    return {
      patchrace: { ...infoBase(tool, "execute.after", "prepare-refused", false), relativePath, snapshotId: snapshot.record.snapshotId, baseSha256, patchId: prepared.record.patchId, stagingPath },
      reason:
        `PatchRace execute.after: the staged proposal for "${relativePath}" does not match its own staged bytes (proposed ${prepared.proposedSha256} != staged ${stagedSha256}); refusing to commit. The target was not touched by PatchRace.`,
    };
  }

  let performed;
  try {
    performed = await performCheck(store, workspaceRoot, prepared.record.patchId);
  } catch (err) {
    return {
      patchrace: { ...infoBase(tool, "execute.after", "hook-error", false), relativePath, snapshotId: snapshot.record.snapshotId, baseSha256, patchId: prepared.record.patchId, detail: (err as Error).message },
      reason:
        `PatchRace execute.after: the freshness check failed for "${relativePath}" (${(err as Error).message}). No commit was attempted; the target was not touched by PatchRace and no receipt exists.`,
    };
  }
  const check = performed.check;
  if (check.decision !== "READY") {
    const receipt = receiptForCheck(prepared.record.patchId, check, "opencode-v2");
    return {
      patchrace: { ...infoBase(tool, "execute.after", "commit-refused", true), relativePath, snapshotId: snapshot.record.snapshotId, baseSha256, patchId: prepared.record.patchId, stagingPath, receipt },
      reason:
        `PatchRace REFUSED to commit the ${tool} on "${relativePath}": ${describeCheck(check)}. ` +
          `The target file was left unchanged; the staged write is retained as patch ${prepared.record.patchId} for review (CLI check/inspect). Receipt: ${JSON.stringify(receipt)}.`,
    };
  }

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
      patchrace: { ...infoBase(tool, "execute.after", "hook-error", false), relativePath, snapshotId: snapshot.record.snapshotId, baseSha256, patchId: prepared.record.patchId, detail: `provider ${provider.name} status ${outcome.status}` },
      reason:
        `PatchRace execute.after: the commit provider returned an invalid receipt for "${relativePath}"; the outcome cannot be trusted. No receipt is reported; inspect the stored patch ${prepared.record.patchId} before retrying.`,
    };
  }
  if (outcome.status === "APPLIED") {
    await rm(stagingPath, { force: true }).catch(() => undefined);
    return {
      patchrace: { ...infoBase(tool, "execute.after", "committed", true), relativePath, snapshotId: snapshot.record.snapshotId, baseSha256, patchId: prepared.record.patchId, receipt: outcome.receipt },
      reason:
        `PatchRace COMMITTED the ${tool} on "${relativePath}" (patch ${prepared.record.patchId}) via provider ${provider.name}: ` +
          `applied SHA-256 ${outcome.receipt.appliedSha256}, displaced SHA-256 ${outcome.receipt.displacedSha256 ?? "(none)"}. Receipt: ${JSON.stringify(outcome.receipt)}.`,
    };
  }
  return {
    patchrace: { ...infoBase(tool, "execute.after", "commit-refused", true), relativePath, snapshotId: snapshot.record.snapshotId, baseSha256, patchId: prepared.record.patchId, stagingPath, receipt: outcome.receipt },
    reason:
      `PatchRace did NOT apply the ${tool} on "${relativePath}": provider ${provider.name} returned ${outcome.status} (${outcome.code}: ${outcome.reason}). ` +
        `The target was left unchanged or restored; the patch stays staged as ${prepared.record.patchId}. Receipt: ${JSON.stringify(outcome.receipt)}.`,
  };
}

/**
 * Attach a PatchRace verdict to an after event's result, following the
 * official doc's pattern (`event.result = { ...event.result, metadata:
 * { ... } }`). Only objects are annotated; a string/other result is
 * left alone (the verdict is still returned by `handleExecuteAfter`).
 */
export function attachResultMetadata(
  event: ToolExecuteAfterEvent,
  info: OpenCodePatchRaceInfo,
): void {
  if (typeof event.result !== "object" || event.result === null || Array.isArray(event.result)) {
    return;
  }
  const result = event.result as Record<string, unknown>;
  const metadata =
    typeof result.metadata === "object" && result.metadata !== null && !Array.isArray(result.metadata)
      ? { ...(result.metadata as Record<string, unknown>) }
      : {};
  metadata.patchrace = info;
  result.metadata = metadata;
}

/**
 * Register the PatchRace hooks on a real OpenCode V2 plugin context.
 * The plugin entry (`.opencode/plugins/patchrace/index.ts`) calls this
 * from `setup(ctx)`; `@opencode/plugin` itself is a runtime dependency
 * of OpenCode, not of PatchRace, so this module never imports it.
 *
 * - `execute.before` throws `OpenCodeHookRefusal` to refuse a call
 *   (OpenCode reports the message to the model as the tool error);
 *   allowed calls return normally (possibly with rewritten input).
 * - `execute.after` never throws; it attaches the verdict to
 *   `event.result.metadata.patchrace` when the result is an object.
 *
 * `workspaceRoot` defaults to `ctx.location.directory`. Without a
 * workspace root the setup throws (fail closed: a plugin that cannot
 * tell which workspace it guards must not load silently unconfigured).
 */
export async function registerPatchRaceHooks(
  ctx: OpenCodePluginContext,
  options?: OpenCodeAdapterOptions,
): Promise<void> {
  const workspaceRoot = options?.workspaceRoot ?? ctx.location?.directory;
  if (workspaceRoot === undefined || workspaceRoot === "") {
    throw new Error(
      "patchrace: cannot register OpenCode hooks without a workspace root (expected ctx.location.directory or an explicit workspaceRoot option)",
    );
  }
  const state = options?.state ?? createAdapterState();
  const opts: AdapterOptions = { workspaceRoot, state, ...(options?.stateRoot !== undefined ? { stateRoot: options.stateRoot } : {}) };
  await ctx.tool.hook("execute.before", async (event) => {
    await handleExecuteBefore(event, opts);
  });
  await ctx.tool.hook("execute.after", async (event) => {
    const result = await handleExecuteAfter(event, opts);
    attachResultMetadata(event, result.patchrace);
  });
}

/**
 * The default plugin definition shape for `.opencode/plugins/patchrace/`:
 * `{ id: "patchrace", setup }`. The real entry point wraps this with
 * `Plugin.define` from `@opencode/plugin` (provided by the OpenCode
 * runtime); this helper exists so the entry stays a one-liner and the
 * wiring is unit-tested here without that package.
 */
export function createPatchRacePlugin(options?: OpenCodeAdapterOptions): {
  id: "patchrace";
  setup: (ctx: OpenCodePluginContext) => Promise<void>;
} {
  return {
    id: "patchrace",
    setup: (ctx: OpenCodePluginContext) => registerPatchRaceHooks(ctx, options),
  };
}
