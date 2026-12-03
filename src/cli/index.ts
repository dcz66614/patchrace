#!/usr/bin/env node
/**
 * P037 PatchRace — CLI (T007).
 *
 * Source of truth:
 * - `01_spec/PROJECT_BOOK.md` §4.4 (CLI interaction contract — the seven
 *   commands, verbatim), §7.1 (`ApplyReceipt`), §7.2 (exit-code table),
 *   §5.4 (conditional commit), §4.2 (stale base: refuse, merge candidate
 *   only, explicit user acceptance before any new commit)
 * - `01_spec/IMPLEMENTATION_PLAN.md` §3 (core interface contract),
 *   §5 T007 (CLI flow complete, JSON schema stable), §3.3 (per-patch
 *   store layout)
 * - Frozen T002 (`types.ts`): `EXIT_CODES`, `exitCodeForDecision`,
 *   `SCHEMA_CHECK`; frozen T003–T006 modules used read-only through
 *   their public APIs (`snapshot.ts`, `patch.ts`, `merge.ts`,
 *   `store.ts`, `commit/capability.ts`, `commit/provider.ts`).
 *
 * Contract:
 * - stdout carries exactly one JSON object per command (stable schema);
 *   human-readable diagnostics go to stderr. `--json` is accepted on
 *   every command for compatibility with the book's examples; stdout is
 *   JSON either way. Exit codes never depend on UI formatting.
 * - The workspace root is the current working directory, overridable
 *   with `--workspace <dir>` or `PATCHRACE_WORKSPACE`. State lives in
 *   the T003 store (environment-derived state dir).
 * - `--confirm` is required for `apply` and `delete`; without it the
 *   command refuses and changes nothing.
 * - There is deliberately NO `--force`, `--ours`, or `--theirs` flag:
 *   passing one is a fatal usage error (exit 20), never an override.
 * - `apply` re-runs the freshness check immediately before committing;
 *   a stale base is refused with the check decision (10/11), never
 *   committed on the strength of an earlier check.
 * - `CommitTestHooks` (T006) are never passed, never exposed, and never
 *   reachable from any flag.
 * - `inspect` renders a static local HTML report (no external scripts,
 *   fonts, or network requests); the full static report module lands in
 *   T011 (`src/report/html.ts`) and will replace this renderer.
 */

import { realpathSync, statSync } from "node:fs";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createCommitProvider } from "../commit/capability.js";
import { sha256Bytes } from "../core/hash.js";
import { mergeOutcomeToCheckResult, stageMerge } from "../core/merge.js";
import { preparePatch, PatchError } from "../core/patch.js";
import { validateTargetFile } from "../core/path-policy.js";
import { receiptForCheck } from "../core/receipt.js";
import { captureSnapshot, SnapshotError } from "../core/snapshot.js";
import { ReportError, renderHtmlReport, type HtmlReportInput, type RecoveryFileEntry } from "../report/html.js";
import { PatchStore, StoreError } from "../storage/store.js";
import {
  EXIT_CODES,
  SCHEMA_CHECK,
  exitCodeForDecision,
  type ApplyReceipt,
  type CheckDecision,
  type CheckResult,
  type ConflictBlock,
} from "../core/types.js";
import type { WitnessDocument } from "../core/witness.js";

/** HTML escaping lives in the T011 report module; re-exported here so existing CLI callers keep working. */
export { escapeHtml } from "../report/html.js";

/** CLI version; must match `package.json` (checked by the CLI tests). */
export const CLI_VERSION = "1.0.0";

/** CLI-output schema literals (stdout envelopes; core schemas live in `types.ts`). */
export const SCHEMA_ERROR = "patchrace.error/1" as const;
export const SCHEMA_INSPECT = "patchrace.inspect/1" as const;
export const SCHEMA_RECOVERY = "patchrace.recovery/1" as const;
export const SCHEMA_DELETE = "patchrace.delete/1" as const;

/** Error thrown for any CLI-level failure. Carries the exit code with it. */
export class CliError extends Error {
  readonly code: string;
  readonly exitCode: number;
  constructor(code: string, exitCode: number, message: string) {
    super(message);
    this.name = "CliError";
    this.code = code;
    this.exitCode = exitCode;
  }
}

/** T002 path-policy rejection codes (frozen set; every one maps to exit 13). */
const PATH_REJECTION_CODES: ReadonlySet<string> = new Set([
  "EMPTY_PATH",
  "ABSOLUTE_PATH",
  "PATH_TRAVERSAL",
  "NUL_BYTE",
  "DIRECTORY_TARGET",
  "NOT_REGULAR_FILE",
  "SYMLINK",
  "HARDLINK",
  "MISSING_FILE",
  "PATH_TOO_LARGE",
  "BINARY_INPUT",
  "MULTI_FILE_DIFF",
  "INVALID_DIFF",
  "NOT_UTF8_TEXT",
]);

function isPathCode(code: string): boolean {
  return PATH_REJECTION_CODES.has(code);
}

function mapStoreError(err: StoreError): CliError {
  switch (err.code) {
    case "INVALID_PATCH_ID":
    case "PATH_REJECTED":
      return new CliError(err.code, EXIT_CODES.PATH_REJECTED, err.message);
    case "NOT_FOUND":
      return new CliError("NOT_FOUND", EXIT_CODES.INTERNAL_ERROR, err.message);
    default:
      return new CliError(err.code, EXIT_CODES.INTERNAL_ERROR, err.message);
  }
}

function mapPatchError(err: PatchError): CliError {
  if (isPathCode(err.code)) {
    return new CliError(err.code, EXIT_CODES.PATH_REJECTED, err.message);
  }
  // Malformed/empty hunks, git failures, snapshot mismatch, oversize or
  // non-UTF-8 proposal: outside the supported range -> UNSUPPORTED (12).
  return new CliError(err.code, EXIT_CODES.UNSUPPORTED, err.message);
}

function mapSnapshotError(err: SnapshotError): CliError {
  if (isPathCode(err.code)) {
    return new CliError(err.code, EXIT_CODES.PATH_REJECTED, err.message);
  }
  return new CliError(err.code, EXIT_CODES.INTERNAL_ERROR, err.message);
}

/** Parsed command line. */
export interface ParsedArgs {
  command: string | undefined;
  positionals: string[];
  flags: Map<string, string | true>;
}

const BOOLEAN_FLAGS: ReadonlySet<string> = new Set(["json", "confirm", "help", "version"]);
const VALUE_FLAGS: ReadonlySet<string> = new Set(["snapshot", "patch", "html", "workspace"]);
/** Forbidden override shortcuts (book §4.4): never accepted, never added. */
const FORBIDDEN_FLAGS: ReadonlySet<string> = new Set(["force", "ours", "theirs"]);

/**
 * Parse `argv` (without the node/script entries).
 *
 * - The first bare token is the command; later bare tokens are positionals
 *   (`recovery list` -> command `recovery`, positional `list`).
 * - `--flag value` and `--flag=value` are both accepted for value flags.
 * - `-h` is `--help`. `--` ends flag parsing.
 * - Unknown flags, missing flag values, and the forbidden override flags
 *   throw `CliError` (exit 20).
 */
export function parseArgs(argv: string[]): ParsedArgs {
  const flags = new Map<string, string | true>();
  const positionals: string[] = [];
  let command: string | undefined;
  let endOfFlags = false;
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i] as string;
    if (!endOfFlags && token === "--") {
      endOfFlags = true;
      continue;
    }
    if (!endOfFlags && token.startsWith("--")) {
      const body = token.slice(2);
      const eq = body.indexOf("=");
      const name = eq === -1 ? body : body.slice(0, eq);
      const inlineValue = eq === -1 ? undefined : body.slice(eq + 1);
      if (FORBIDDEN_FLAGS.has(name)) {
        throw new CliError(
          "FORBIDDEN_FLAG",
          EXIT_CODES.INTERNAL_ERROR,
          `flag --${name} is not supported by PatchRace: there is no automatic override ` +
            `(no --force/--ours/--theirs). A stale or conflicting patch must be reviewed ` +
            `and re-captured explicitly; nothing is ever auto-resolved.`,
        );
      }
      if (BOOLEAN_FLAGS.has(name)) {
        if (inlineValue !== undefined) {
          throw new CliError("USAGE", EXIT_CODES.INTERNAL_ERROR, `flag --${name} takes no value`);
        }
        flags.set(name, true);
        continue;
      }
      if (VALUE_FLAGS.has(name)) {
        let value = inlineValue;
        if (value === undefined) {
          i += 1;
          if (i >= argv.length) {
            throw new CliError(
              "USAGE",
              EXIT_CODES.INTERNAL_ERROR,
              `flag --${name} requires a value`,
            );
          }
          value = argv[i] as string;
        }
        flags.set(name, value);
        continue;
      }
      throw new CliError(
        "UNKNOWN_FLAG",
        EXIT_CODES.INTERNAL_ERROR,
        `unknown flag --${name}; see --help for the supported flags`,
      );
    }
    if (!endOfFlags && token === "-h") {
      flags.set("help", true);
      continue;
    }
    if (!endOfFlags && token.startsWith("-") && token !== "-") {
      throw new CliError(
        "UNKNOWN_FLAG",
        EXIT_CODES.INTERNAL_ERROR,
        `unknown flag ${token}; see --help for the supported flags`,
      );
    }
    if (command === undefined) {
      command = token;
    } else {
      positionals.push(token);
    }
  }
  return { command, positionals, flags };
}

function flagString(flags: Map<string, string | true>, name: string): string | undefined {
  const value = flags.get(name);
  return typeof value === "string" ? value : undefined;
}

function requireFlag(args: ParsedArgs, name: string): string {
  const value = flagString(args.flags, name);
  if (value === undefined || value === "") {
    throw new CliError(
      "USAGE",
      EXIT_CODES.INTERNAL_ERROR,
      `missing required flag --${name}; see --help`,
    );
  }
  return value;
}

function requirePositional(args: ParsedArgs, index: number, what: string): string {
  const value = args.positionals[index] as string | undefined;
  if (value === undefined || value === "") {
    throw new CliError(
      "USAGE",
      EXIT_CODES.INTERNAL_ERROR,
      `missing ${what}; see --help`,
    );
  }
  return value;
}

function requireConfirm(args: ParsedArgs, command: string): void {
  if (!args.flags.has("confirm")) {
    throw new CliError(
      "CONFIRM_REQUIRED",
      EXIT_CODES.INTERNAL_ERROR,
      `${command} requires explicit confirmation (--confirm); nothing was changed`,
    );
  }
}

/** Write one JSON object to stdout (the only stdout shape this CLI emits, besides --help). */
function outJson(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value)}\n`);
}

/** Write a human-readable diagnostic to stderr. */
function diag(message: string): void {
  process.stderr.write(`patchrace: ${message}\n`);
}

async function resolveWorkspaceRoot(args: ParsedArgs): Promise<string> {
  const fromFlag = flagString(args.flags, "workspace");
  const fromEnv = process.env.PATCHRACE_WORKSPACE;
  const candidate =
    fromFlag ?? (fromEnv !== undefined && fromEnv !== "" ? fromEnv : process.cwd());
  let st;
  try {
    st = await stat(candidate);
  } catch {
    throw new CliError(
      "WORKSPACE_ERROR",
      EXIT_CODES.INTERNAL_ERROR,
      `workspace "${candidate}" does not exist or cannot be statted`,
    );
  }
  if (!st.isDirectory()) {
    throw new CliError(
      "WORKSPACE_ERROR",
      EXIT_CODES.INTERNAL_ERROR,
      `workspace "${candidate}" is not a directory`,
    );
  }
  return resolve(candidate);
}

async function openStore(workspaceRoot: string): Promise<PatchStore> {
  return PatchStore.create(workspaceRoot);
}

/** Result of the shared freshness check used by `check`, `inspect`, and `apply`. */
export interface PerformedCheck {
  check: CheckResult;
  patchId: string;
  relativePath: string;
  baseSha256: string;
  currentSha256: string;
  proposedSha256: string;
  baseBytes: Buffer;
  currentBytes: Buffer;
  proposedBytes: Buffer;
}

/**
 * Run the freshness check for a prepared patch, without ever writing the
 * target file.
 *
 * - Loads the stored snapshot (`base.bin`/`snapshot.json`) and the staged
 *   proposal (`proposed.bin`, `patch.diff`).
 * - Re-validates the current target through the frozen T002 path policy,
 *   reads its bytes, and stages them as `current.bin`.
 * - Base still matches -> `READY`. Base differs -> three-way merge via
 *   T005 `stageMerge` (`STALE_BASE_CLEAN_REBASE` / `STALE_BASE_CONFLICT`
 *   / `UNSUPPORTED`); the merged candidate is staged only, never applied.
 * - A `READY` / `UNSUPPORTED` outcome stages no merge, so any
 *   `witness.json` / `merged.bin` left by an earlier stale check is
 *   deleted (T013-FIX02): otherwise `inspect` would read the stale
 *   witness as evidence for the current decision and refuse the report
 *   as a mismatch. The clean / conflict branches stage fresh artefacts
 *   through `stageMerge` instead.
 * - Persists an audit receipt (`receipt.json`, decision = the check
 *   decision) for the outcome.
 *
 * @throws CliError (13 path rejection, 20 unknown patch / store failure).
 */
export async function performCheck(
  store: PatchStore,
  workspaceRoot: string,
  patchId: string,
): Promise<PerformedCheck> {
  let snapshot;
  try {
    snapshot = await store.readSnapshot(patchId);
  } catch (err) {
    if (err instanceof StoreError) throw mapStoreError(err);
    throw err;
  }
  let proposedBytes: Buffer;
  try {
    proposedBytes = await store.readPatchFile(patchId, "proposed.bin");
    // patch.diff must exist for a prepared patch; its presence is the
    // "prepared" marker (its hash is the patch identity).
    await store.readPatchFile(patchId, "patch.diff");
  } catch (err) {
    if (err instanceof StoreError) throw mapStoreError(err);
    throw err;
  }
  const proposedSha256 = sha256Bytes(proposedBytes);
  const baseSha256 = snapshot.record.baseSha256;
  const relativePath = snapshot.record.relativePath;

  const validated = await validateTargetFile(workspaceRoot, relativePath);
  if (!validated.ok) {
    throw new CliError(
      "PATH_REJECTED",
      EXIT_CODES.PATH_REJECTED,
      `cannot check "${relativePath}": ${validated.reason} (code ${validated.code})`,
    );
  }
  let currentBytes: Buffer;
  try {
    currentBytes = await readFile(validated.absolutePath);
  } catch (err) {
    throw new CliError(
      "IO_ERROR",
      EXIT_CODES.INTERNAL_ERROR,
      `cannot read target "${relativePath}": ${(err as Error).message}`,
    );
  }
  const currentSha256 = sha256Bytes(currentBytes);
  try {
    await store.saveCurrent(patchId, currentBytes);
  } catch (err) {
    if (err instanceof StoreError) throw mapStoreError(err);
    throw err;
  }

  let check: CheckResult;
  if (currentSha256 === baseSha256) {
    check = {
      decision: "READY",
      baseSha256,
      currentSha256,
      proposedSha256,
      targetUnchanged: true,
      conflicts: [],
    };
  } else {
    let staged;
    try {
      staged = await stageMerge({
        base: snapshot.bytes,
        current: currentBytes,
        proposed: proposedBytes,
        patchId,
        store,
      });
    } catch (err) {
      throw new CliError(
        "INTERNAL_ERROR",
        EXIT_CODES.INTERNAL_ERROR,
        `three-way merge failed: ${(err as Error).message}`,
      );
    }
    check = mergeOutcomeToCheckResult(staged.outcome, {
      baseSha256,
      currentSha256,
      proposedSha256,
    });
  }

  // T013-FIX02 (review P1-02): a READY / UNSUPPORTED check stages no
  // merge, so a witness.json / merged.bin left by an earlier stale check
  // would otherwise be read back by `inspect` as evidence for the
  // current decision and the report refused as DECISION_MISMATCH. Delete
  // exactly those two derived artefacts (store narrow method: nothing
  // else is touched, recovery material never). A deletion failure is
  // fail-closed: the check errors instead of leaving stale evidence
  // behind for `inspect` to trip over.
  if (check.decision === "READY" || check.decision === "UNSUPPORTED") {
    try {
      await store.deleteStaleMergeArtifacts(patchId);
    } catch (err) {
      if (err instanceof StoreError) throw mapStoreError(err);
      throw err;
    }
  }

  try {
    await store.saveReceipt(patchId, receiptForCheck(patchId, check));
  } catch (err) {
    if (err instanceof StoreError) throw mapStoreError(err);
    throw err;
  }
  return {
    check,
    patchId,
    relativePath,
    baseSha256,
    currentSha256,
    proposedSha256,
    baseBytes: Buffer.from(snapshot.bytes),
    currentBytes,
    proposedBytes: Buffer.from(proposedBytes),
  };
}

async function cmdRead(args: ParsedArgs, workspaceRoot: string): Promise<number> {
  const file = requirePositional(args, 0, "a file path for `read <file>`");
  const store = await openStore(workspaceRoot);
  let captured;
  try {
    captured = await captureSnapshot(workspaceRoot, file);
  } catch (err) {
    if (err instanceof SnapshotError) throw mapSnapshotError(err);
    throw err;
  }
  try {
    await store.saveSnapshot(captured.record.snapshotId, captured);
  } catch (err) {
    if (err instanceof StoreError) throw mapStoreError(err);
    throw err;
  }
  outJson({
    ...captured.record,
    content: captured.bytes.toString("utf8"),
    exitCode: 0,
  });
  return 0;
}

async function cmdPrepare(args: ParsedArgs, workspaceRoot: string): Promise<number> {
  const snapshotId = requireFlag(args, "snapshot");
  const patchPath = requireFlag(args, "patch");
  const store = await openStore(workspaceRoot);
  let patchText: string;
  try {
    const raw = await readFile(resolve(process.cwd(), patchPath));
    try {
      patchText = new TextDecoder("utf-8", { fatal: true }).decode(raw);
    } catch {
      throw new CliError(
        "INVALID_PATCH",
        EXIT_CODES.UNSUPPORTED,
        `patch file "${patchPath}" is not valid UTF-8 text`,
      );
    }
  } catch (err) {
    if (err instanceof CliError) throw err;
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") {
      throw new CliError(
        "PATCH_FILE_NOT_FOUND",
        EXIT_CODES.INTERNAL_ERROR,
        `patch file "${patchPath}" does not exist`,
      );
    }
    throw new CliError(
      "IO_ERROR",
      EXIT_CODES.INTERNAL_ERROR,
      `cannot read patch file "${patchPath}": ${(err as Error).message}`,
    );
  }
  let snapshot;
  try {
    snapshot = await store.readSnapshot(snapshotId);
  } catch (err) {
    if (err instanceof StoreError) throw mapStoreError(err);
    throw err;
  }
  let prepared;
  try {
    prepared = await preparePatch({
      workspaceRoot,
      snapshot,
      patchText,
      sourceTool: "cli",
      store,
    });
  } catch (err) {
    if (err instanceof PatchError) throw mapPatchError(err);
    if (err instanceof StoreError) throw mapStoreError(err);
    throw err;
  }
  // Stage the base snapshot under the patch id as well, so `check` /
  // `apply` can find the base from the patch id alone (plan §3.3 layout).
  try {
    await store.saveSnapshot(prepared.record.patchId, snapshot);
  } catch (err) {
    if (err instanceof StoreError) throw mapStoreError(err);
    throw err;
  }
  outJson({ ...prepared.record, exitCode: 0 });
  return 0;
}

async function cmdCheck(args: ParsedArgs, workspaceRoot: string): Promise<number> {
  const patchId = requirePositional(args, 0, "a patch id for `check <patch-id>`");
  const store = await openStore(workspaceRoot);
  const performed = await performCheck(store, workspaceRoot, patchId);
  const exitCode = exitCodeForDecision(performed.check.decision);
  outJson({ schema: SCHEMA_CHECK, ...performed.check, exitCode });
  return exitCode;
}

/** Input to the static inspect report renderer (T011: delegates to `src/report/html.ts`). */
export interface InspectReportInput {
  patchId: string;
  relativePath: string;
  decision: CheckDecision;
  baseSha256: string;
  currentSha256?: string;
  proposedSha256?: string;
  conflicts: ConflictBlock[];
  /** Parsed `witness.json`, when one was staged. */
  witness?: WitnessDocument;
  /** Parsed `receipt.json`, when one was stored. */
  receipt?: ApplyReceipt;
  baseText: string;
  currentText: string;
  proposedText: string;
  mergedText?: string;
  recoveryFiles: string[];
  /** Recovery-area files with hash + size, when the caller read them. */
  recoveryDetail?: RecoveryFileEntry[];
}

/**
 * Render the static, offline inspect report (book §4.3 shape).
 * Thin delegation to the T011 renderer in `src/report/html.ts`: the
 * report is validated against the supplied witness/receipt (a mismatch
 * throws `ReportError` instead of rendering a misleading report), is
 * fully static with no external references, and is read-only — it
 * offers no button that writes back to the target file.
 */
export function renderInspectHtml(input: InspectReportInput): string {
  const reportInput: HtmlReportInput = {
    patchId: input.patchId,
    relativePath: input.relativePath,
    decision: input.decision,
    baseSha256: input.baseSha256,
    ...(input.currentSha256 !== undefined ? { currentSha256: input.currentSha256 } : {}),
    ...(input.proposedSha256 !== undefined ? { proposedSha256: input.proposedSha256 } : {}),
    conflicts: input.conflicts,
    ...(input.witness !== undefined ? { witness: input.witness } : {}),
    ...(input.receipt !== undefined ? { receipt: input.receipt } : {}),
    baseText: input.baseText,
    currentText: input.currentText,
    proposedText: input.proposedText,
    ...(input.mergedText !== undefined ? { mergedText: input.mergedText } : {}),
    recoveryFiles: input.recoveryFiles,
    ...(input.recoveryDetail !== undefined ? { recoveryDetail: input.recoveryDetail } : {}),
  };
  return renderHtmlReport(reportInput);
}

async function cmdInspect(args: ParsedArgs, workspaceRoot: string): Promise<number> {
  const patchId = requirePositional(args, 0, "a patch id for `inspect <patch-id>`");
  const htmlPath = requireFlag(args, "html");
  const store = await openStore(workspaceRoot);
  const performed = await performCheck(store, workspaceRoot, patchId);
  // The report is rendered from the stored JSON evidence (T011): the
  // witness staged by the merge and the receipt written by this check.
  // A witness is absent when no three-way merge ran (READY / plain
  // STALE_BASE); a malformed stored document is a refusal, never a
  // guessed report.
  let witness: WitnessDocument | undefined;
  try {
    const raw = await store.readPatchFile(patchId, "witness.json");
    witness = JSON.parse(raw.toString("utf8")) as WitnessDocument;
  } catch (err) {
    if (err instanceof StoreError && err.code === "NOT_FOUND") {
      witness = undefined;
    } else if (err instanceof StoreError) {
      throw mapStoreError(err);
    } else {
      throw new CliError(
        "INVALID_WITNESS",
        EXIT_CODES.INTERNAL_ERROR,
        `stored witness.json for patch "${patchId}" is not valid JSON: ${(err as Error).message}`,
      );
    }
  }
  let receipt: ApplyReceipt | undefined;
  try {
    const raw = await store.readPatchFile(patchId, "receipt.json");
    receipt = JSON.parse(raw.toString("utf8")) as ApplyReceipt;
  } catch (err) {
    if (err instanceof StoreError && err.code === "NOT_FOUND") {
      receipt = undefined;
    } else if (err instanceof StoreError) {
      throw mapStoreError(err);
    } else {
      throw new CliError(
        "INVALID_RECEIPT",
        EXIT_CODES.INTERNAL_ERROR,
        `stored receipt.json for patch "${patchId}" is not valid JSON: ${(err as Error).message}`,
      );
    }
  }
  let mergedText: string | undefined;
  if (performed.check.decision === "STALE_BASE_CLEAN_REBASE") {
    try {
      mergedText = (await store.readPatchFile(patchId, "merged.bin")).toString("utf8");
    } catch {
      mergedText = undefined;
    }
  }
  let recoveryFiles: string[] = [];
  try {
    recoveryFiles = await store.listRecovery(patchId);
  } catch {
    recoveryFiles = [];
  }
  let recoveryDetail: RecoveryFileEntry[] | undefined;
  try {
    const entries: RecoveryFileEntry[] = [];
    for (const name of recoveryFiles) {
      const bytes = await readFile(join(store.recoveryDir(patchId), name));
      entries.push({ name, sha256: sha256Bytes(bytes), sizeBytes: bytes.length });
    }
    recoveryDetail = entries;
  } catch {
    recoveryDetail = undefined;
  }
  let html: string;
  try {
    html = renderInspectHtml({
      patchId,
      relativePath: performed.relativePath,
      decision: performed.check.decision,
      baseSha256: performed.baseSha256,
      currentSha256: performed.currentSha256,
      proposedSha256: performed.proposedSha256,
      conflicts: performed.check.conflicts,
      ...(witness !== undefined ? { witness } : {}),
      ...(receipt !== undefined ? { receipt } : {}),
      baseText: performed.baseBytes.toString("utf8"),
      currentText: performed.currentBytes.toString("utf8"),
      proposedText: performed.proposedBytes.toString("utf8"),
      ...(mergedText !== undefined ? { mergedText } : {}),
      recoveryFiles,
      ...(recoveryDetail !== undefined ? { recoveryDetail } : {}),
    });
  } catch (err) {
    if (err instanceof ReportError) {
      throw new CliError(
        "REPORT_MISMATCH",
        EXIT_CODES.INTERNAL_ERROR,
        `cannot render inspect report: the stored evidence disagrees (${err.code}: ${err.message}); the JSON receipt is kept, the report is refused`,
      );
    }
    throw err;
  }
  const absoluteHtml = resolve(process.cwd(), htmlPath);
  try {
    await mkdir(dirname(absoluteHtml), { recursive: true });
    await writeFile(absoluteHtml, html, "utf8");
  } catch (err) {
    throw new CliError(
      "IO_ERROR",
      EXIT_CODES.INTERNAL_ERROR,
      `cannot write report "${htmlPath}": ${(err as Error).message}`,
    );
  }
  const exitCode = exitCodeForDecision(performed.check.decision);
  outJson({
    schema: SCHEMA_INSPECT,
    patchId,
    decision: performed.check.decision,
    relativePath: performed.relativePath,
    reportPath: absoluteHtml,
    exitCode,
  });
  return exitCode;
}

async function cmdApply(args: ParsedArgs, workspaceRoot: string): Promise<number> {
  const patchId = requirePositional(args, 0, "a patch id for `apply <patch-id>`");
  requireConfirm(args, "apply");
  const store = await openStore(workspaceRoot);
  // Freshness is re-checked here, immediately before committing; a stale
  // base is refused with the check decision, never committed on the
  // strength of an earlier check.
  const performed = await performCheck(store, workspaceRoot, patchId);
  if (performed.check.decision !== "READY") {
    const exitCode = exitCodeForDecision(performed.check.decision);
    outJson({ schema: SCHEMA_CHECK, ...performed.check, exitCode });
    return exitCode;
  }
  const provider = await createCommitProvider(workspaceRoot);
  const outcome = await provider.commit({
    patchId,
    workspaceRoot,
    targetPath: resolve(workspaceRoot, performed.relativePath),
    candidateBytes: performed.proposedBytes,
    expectedBaseSha256: performed.baseSha256,
    explicitApproval: true,
    store,
  });
  // No test hooks are passed: the CLI is a production caller.
  outJson(outcome.receipt);
  switch (outcome.status) {
    case "APPLIED":
      return EXIT_CODES.APPLIED;
    case "STAGED_ONLY":
      // Live apply disabled on this platform/filesystem: unsupported (12).
      return EXIT_CODES.UNSUPPORTED;
    case "RECOVERY_REQUIRED":
      return EXIT_CODES.RECOVERY_REQUIRED;
    case "UNSUPPORTED":
      return EXIT_CODES.UNSUPPORTED;
  }
}

async function cmdRecovery(args: ParsedArgs, workspaceRoot: string): Promise<number> {
  const sub = requirePositional(args, 0, "a subcommand for `recovery <list>`");
  if (sub !== "list") {
    throw new CliError(
      "USAGE",
      EXIT_CODES.INTERNAL_ERROR,
      `unknown recovery subcommand "${sub}"; only "list" is supported`,
    );
  }
  const patchId = requireFlag(args, "patch");
  const store = await openStore(workspaceRoot);
  const patches = await store.listPatches();
  if (!patches.includes(patchId)) {
    throw new CliError(
      "NOT_FOUND",
      EXIT_CODES.INTERNAL_ERROR,
      `no stored patch "${patchId}"`,
    );
  }
  let names: string[];
  try {
    names = await store.listRecovery(patchId);
  } catch (err) {
    if (err instanceof StoreError) throw mapStoreError(err);
    throw err;
  }
  const files: Array<{ name: string; sha256: string; sizeBytes: number }> = [];
  for (const name of names) {
    let bytes: Buffer;
    try {
      bytes = await readFile(join(store.recoveryDir(patchId), name));
    } catch (err) {
      throw new CliError(
        "IO_ERROR",
        EXIT_CODES.INTERNAL_ERROR,
        `cannot read recovery file "${name}": ${(err as Error).message}`,
      );
    }
    files.push({ name, sha256: sha256Bytes(bytes), sizeBytes: bytes.length });
  }
  outJson({ schema: SCHEMA_RECOVERY, patchId, files, exitCode: 0 });
  return 0;
}

async function cmdDelete(args: ParsedArgs, workspaceRoot: string): Promise<number> {
  const patchId = requirePositional(args, 0, "a patch id for `delete <patch-id>`");
  requireConfirm(args, "delete");
  const store = await openStore(workspaceRoot);
  const patches = await store.listPatches();
  if (!patches.includes(patchId)) {
    throw new CliError(
      "NOT_FOUND",
      EXIT_CODES.INTERNAL_ERROR,
      `no stored patch "${patchId}"; nothing was deleted`,
    );
  }
  try {
    await store.deletePatch(patchId, { confirm: true });
  } catch (err) {
    if (err instanceof StoreError) throw mapStoreError(err);
    throw err;
  }
  outJson({ schema: SCHEMA_DELETE, patchId, deleted: true, exitCode: 0 });
  return 0;
}

export const HELP_TEXT = `PatchRace ${CLI_VERSION} — local-first patch write-consistency guard

Usage:
  patchrace read <file> [--json] [--workspace <dir>]
  patchrace prepare --snapshot <snapshot-id> --patch <diff-file> [--workspace <dir>]
  patchrace check <patch-id> [--json] [--workspace <dir>]
  patchrace inspect <patch-id> --html <report.html> [--workspace <dir>]
  patchrace apply <patch-id> --confirm [--json] [--workspace <dir>]
  patchrace recovery list --patch <patch-id> [--workspace <dir>]
  patchrace delete <patch-id> --confirm [--workspace <dir>]
  patchrace --help
  patchrace --version

Flow: read -> prepare -> check -> apply (or refuse) -> receipt.
The workspace root defaults to the current directory; override it with
--workspace <dir> or PATCHRACE_WORKSPACE. Local state lives in the T003
store ($XDG_STATE_HOME/patchrace/<workspace-hash>/ by default).

Output: stdout carries exactly one JSON object per command (stable
schema); human-readable diagnostics go to stderr. --json is accepted on
every command. Exit codes never depend on UI formatting.

Confirmation: apply and delete require --confirm; without it they refuse
and change nothing. There is no --force, --ours, or --theirs flag:
stale or conflicting patches are never auto-resolved.

Exit codes:
  0  APPLIED             commit succeeded and passed verification
  10 STALE_BASE          base is stale; target was not overwritten
  11 CONFLICT            three-way conflict; human review required
  12 UNSUPPORTED         file, filesystem, or patch outside v1.0 support
  13 PATH_REJECTED       path escapes the workspace or is unsafe
  14 RECOVERY_REQUIRED   transaction raced; versions retained, human must recover
  20 INTERNAL_ERROR      unclassified internal error (includes unknown ids,
                         missing --confirm, unknown command/flag)
`;

/** Run the CLI with the given argv (without node/script entries). Returns the process exit code. */
export async function main(argv: string[]): Promise<number> {
  try {
    const args = parseArgs(argv);
    if (args.flags.has("help")) {
      process.stdout.write(HELP_TEXT);
      return 0;
    }
    if (args.flags.has("version")) {
      process.stdout.write(`patchrace ${CLI_VERSION}\n`);
      return 0;
    }
    if (args.command === undefined) {
      process.stderr.write(HELP_TEXT);
      return EXIT_CODES.INTERNAL_ERROR;
    }
    const workspaceRoot = await resolveWorkspaceRoot(args);
    switch (args.command) {
      case "read":
        return await cmdRead(args, workspaceRoot);
      case "prepare":
        return await cmdPrepare(args, workspaceRoot);
      case "check":
        return await cmdCheck(args, workspaceRoot);
      case "inspect":
        return await cmdInspect(args, workspaceRoot);
      case "apply":
        return await cmdApply(args, workspaceRoot);
      case "recovery":
        return await cmdRecovery(args, workspaceRoot);
      case "delete":
        return await cmdDelete(args, workspaceRoot);
      default:
        throw new CliError(
          "UNKNOWN_COMMAND",
          EXIT_CODES.INTERNAL_ERROR,
          `unknown command "${args.command}"; see --help for the supported commands`,
        );
    }
  } catch (err) {
    if (err instanceof CliError) {
      diag(`${err.code}: ${err.message}`);
      outJson({
        schema: SCHEMA_ERROR,
        error: { code: err.code, message: err.message },
        exitCode: err.exitCode,
      });
      return err.exitCode;
    }
    const message = err instanceof Error ? err.message : String(err);
    diag(`INTERNAL_ERROR: ${message}`);
    outJson({
      schema: SCHEMA_ERROR,
      error: { code: "INTERNAL_ERROR", message },
      exitCode: EXIT_CODES.INTERNAL_ERROR,
    });
    return EXIT_CODES.INTERNAL_ERROR;
  }
}

/**
 * Auto-run only when this file is the actual entry point (T012-FIX01:
 * symlinks are resolved before comparing, so an `npm link` install works):
 * - `node dist/src/cli/index.js ...` (compiled entry, direct or reached
 *   through a symlink / hard link / bind mount to it), or
 * - `node dist/cli.js ...` (the generated launcher next to `dist/src/`,
 *   direct or reached through a symlink to it — e.g. `npm link`'s
 *   `~/.npm-global/bin/patchrace` -> `dist/cli.js`).
 * Relative and absolute invocations are equivalent: the invoked path is
 * resolved against the cwd first, then realpath'd. Importing this module
 * from tests (or any other script) does not run the CLI.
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

/** Absolute path of the generated launcher (`dist/cli.js`) for this module's `dist/` tree. */
function launcherPath(self: string): string {
  return resolve(dirname(self), "..", "..", "cli.js");
}

function isEntryPoint(): boolean {
  const invoked = process.argv[1];
  if (invoked === undefined) return false;
  const self = selfPath();
  const invokedReal = realpathOrResolve(resolve(invoked));
  if (invokedReal === self) return true;
  if (isSameFile(invokedReal, self)) return true;
  const launcher = launcherPath(self);
  if (invokedReal === launcher) return true;
  if (isSameFile(invokedReal, launcher)) return true;
  // Legacy layout check, kept as a second formulation: a `cli.js` whose
  // sibling `src/cli/index.js` is this module. (Subsumed by the launcher
  // check above for the standard `dist/` layout.)
  return (
    basename(invokedReal) === "cli.js" &&
    resolve(dirname(invokedReal), "src", "cli", "index.js") === self
  );
}

/**
 * True when the process was unmistakably launched as this CLI — the
 * resolved argv[1] IS the entry module, or a file named `cli.js` sitting
 * directly in this package's `dist/` directory (the generated launcher,
 * checked here by directory membership rather than by the sibling-path
 * formulation `isEntryPoint` uses) — yet `isEntryPoint()` did not
 * recognise it. That can only mean the entry check itself is broken, so
 * the process must fail loudly instead of exiting 0 silently (T012).
 *
 * Deliberately narrow, so importing this module never trips it:
 * - vitest imports (argv[1] is a vitest worker file), imports from any
 *   other script, and adapter imports never match — their resolved
 *   argv[1] is neither this module nor a `cli.js` in this package's
 *   `dist/`.
 * - A script merely *named* `patchrace` that imports this module does
 *   not match either: only the resolved path counts, never the
 *   unresolved basename.
 * With the current matching logic both formulations agree, so this is a
 * defensive tripwire for future edits to `isEntryPoint()`: unreachable
 * through any invocation constructible today, and loud if it ever fires.
 */
function isUnrecognisedCliInvocation(): boolean {
  const invoked = process.argv[1];
  if (invoked === undefined) return false;
  const self = selfPath();
  const invokedReal = realpathOrResolve(resolve(invoked));
  if (invokedReal === self) return true;
  const distDir = dirname(launcherPath(self));
  return basename(invokedReal) === "cli.js" && dirname(invokedReal) === distDir;
}

if (isEntryPoint()) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (err) => {
      process.stderr.write(
        `patchrace: INTERNAL_ERROR: ${err instanceof Error ? err.message : String(err)}\n`,
      );
      process.exit(EXIT_CODES.INTERNAL_ERROR);
    },
  );
} else if (isUnrecognisedCliInvocation()) {
  // T012-FIX01: never exit 0 silently when launched as the CLI but not
  // recognised as the entry point — that was the `npm link` defect.
  process.stderr.write(
    `patchrace: INTERNAL_ERROR: invoked as the patchrace CLI (${process.argv[1]}) ` +
      `but the entry-point check did not recognise it; refusing to exit silently\n`,
  );
  process.exit(EXIT_CODES.INTERNAL_ERROR);
}
