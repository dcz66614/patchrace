/**
 * P037 PatchRace — path policy (frozen by T002).
 *
 * Source of truth:
 * - `01_spec/IMPLEMENTATION_PLAN.md` §5 T002, §3 (interface contract),
 *   §7.1 (unit tests: path normalisation, symlink/hardlink rejection)
 * - `01_spec/PROJECT_BOOK.md` §5.2 step 2, §5.5, §6 (`path-policy.ts`
 *   responsibilities), §12 (path checks must prevent `../`, absolute paths,
 *   symlink escape, workspace-external writes)
 * - `evidence/T001_COMMIT_PROVIDER.md` T4b finding (see `validateExchangePeers`).
 *
 * Fail-closed contract: every function here returns a rejection instead of
 * throwing for attacker-controlled input, and a rejection always means
 * "do not touch the target file". Callers map rejections to CLI exit code
 * 13 (`PATH_REJECTED`) or 12 (`UNSUPPORTED`) — see `docs/INTERFACES.md`.
 *
 * Deliberate strictness (documented, not accidental):
 * - Any `..` segment is rejected, even one that would normalise back inside
 *   the workspace (`a/../b`). The policy is "no parent references at all".
 * - `\` is treated as a path separator, not a filename character, so a
 *   Windows-style `..\secret` cannot smuggle a traversal past the check on
 *   a Linux host. A Linux filename legitimately containing `\` is therefore
 *   rejected; that false positive is accepted (fail closed).
 * - Symlinks are rejected at *every* path component, not only at the final
 *   file, so a symlinked directory inside the workspace cannot escape it.
 * - A hardlink (nlink > 1) is rejected: writing through one name would
 *   silently change the other name's content, which breaks the
 *   "one file, one version" model.
 */

import { lstat, readFile, realpath } from "node:fs/promises";
import { isAbsolute, posix, resolve, sep } from "node:path";
import { MAX_DIFF_BYTES, MAX_FILE_BYTES } from "./types.js";

/** Machine-readable reason for a path rejection. */
export type PathRejectionCode =
  | "EMPTY_PATH"
  | "ABSOLUTE_PATH"
  | "PATH_TRAVERSAL"
  | "NUL_BYTE"
  | "DIRECTORY_TARGET"
  | "NOT_REGULAR_FILE"
  | "SYMLINK"
  | "HARDLINK"
  | "MISSING_FILE"
  | "PATH_TOO_LARGE"
  | "BINARY_INPUT"
  | "MULTI_FILE_DIFF"
  | "INVALID_DIFF"
  | "NOT_UTF8_TEXT";

export interface PathRejection {
  ok: false;
  code: PathRejectionCode;
  /** Human-readable reason; safe to show (never echoes file content). */
  reason: string;
  /** The offending input as supplied, for diagnostics (stderr only). */
  input: string;
}

export interface PathResolution {
  ok: true;
  /** Normalised workspace-relative path, `/`-separated. */
  relativePath: string;
  /** Absolute path inside the workspace. */
  absolutePath: string;
}

export type PathCheck<T> = ({ ok: true } & T) | PathRejection;

/** Result of validating an existing target file on disk. */
export interface TargetFileInfo {
  absolutePath: string;
  relativePath: string;
  sizeBytes: number;
  /** nlink as observed; 1 for an unlinked (non-hardlinked) file. */
  hardlinkCount: number;
}

function reject(code: PathRejectionCode, reason: string, input: string): PathRejection {
  return { ok: false, code, reason, input };
}

/** True for a Windows drive-absolute (`C:\…`, `C:/…`) or UNC (`\\…`) path. */
function isWindowsAbsolute(input: string): boolean {
  return /^[A-Za-z]:[\\/]/.test(input) || input.startsWith("\\\\") || input.startsWith("//");
}

/**
 * Pure normalisation + lexical policy check. No filesystem access, so it
 * cannot be tricked by a path that changes between check and use — but it
 * also cannot see symlinks; callers that touch disk must additionally run
 * the `lstat` checks in `validateTargetFile`.
 */
export function resolveWorkspacePath(
  workspaceRoot: string,
  input: string,
): PathResolution | PathRejection {
  if (typeof input !== "string" || input.trim() === "") {
    return reject("EMPTY_PATH", "path is empty", String(input));
  }
  if (input.includes("\0")) {
    return reject("NUL_BYTE", "path contains a NUL byte", input);
  }
  if (isAbsolute(input) || isWindowsAbsolute(input) || input.startsWith("/")) {
    return reject("ABSOLUTE_PATH", "absolute paths are not allowed; use a workspace-relative path", input);
  }
  // Treat backslash as a separator (see module header) before splitting.
  const unified = input.replace(/\\/g, "/");
  const segments = unified.split("/");
  if (segments.some((s) => s === "..")) {
    return reject("PATH_TRAVERSAL", "`..` segments are not allowed in any position", input);
  }
  const normalised = posix.normalize(unified);
  if (normalised === "." || normalised === "./" || normalised === "") {
    return reject(
      "DIRECTORY_TARGET",
      "path resolves to the workspace root, which is a directory, not a file",
      input,
    );
  }
  if (normalised.startsWith("../") || normalised === "..") {
    return reject("PATH_TRAVERSAL", "path escapes the workspace", input);
  }
  const absolutePath = resolve(workspaceRoot, normalised);
  // Defence in depth: the resolved path must stay under the workspace root
  // even if the root itself contains symlinks or trailing separators.
  const root = resolve(workspaceRoot);
  if (absolutePath !== root && !absolutePath.startsWith(root + sep)) {
    return reject("PATH_TRAVERSAL", "resolved path escapes the workspace", input);
  }
  return { ok: true, relativePath: normalised, absolutePath };
}

/** True iff the buffer looks binary: it contains a NUL byte. */
export function isBinaryBuffer(buf: Buffer): boolean {
  return buf.includes(0);
}

/**
 * Walk every component of `absolutePath` below `workspaceRoot` and reject
 * if any of them is a symlink. This is what stops symlink escape: a
 * symlinked *directory* inside the workspace pointing outside it is caught
 * here even though the final file itself is an ordinary file.
 */
async function checkNoSymlinkComponents(
  workspaceRoot: string,
  absolutePath: string,
  input: string,
): Promise<PathRejection | null> {
  const root = resolve(workspaceRoot);
  const rel = absolutePath.slice(root.length + 1);
  const parts = rel.split(sep).filter((p) => p !== "");
  let current = root;
  for (const part of parts) {
    current = resolve(current, part);
    let st;
    try {
      st = await lstat(current);
    } catch {
      // A missing component is reported by the caller's own existence check.
      return null;
    }
    if (st.isSymbolicLink()) {
      return reject(
        "SYMLINK",
        `path component "${part}" is a symbolic link; symlinks are not allowed`,
        input,
      );
    }
  }
  return null;
}

/**
 * Validate an existing target file on disk, fail closed.
 * Rejects: missing file, symlink (any component or the file itself),
 * directory, non-regular file (fifo/socket/device), hardlink (nlink > 1),
 * oversize file (> 5 MiB, book §5.5), binary content (NUL byte).
 * Returns the file info on success; never throws for policy rejections.
 */
export async function validateTargetFile(
  workspaceRoot: string,
  input: string,
): Promise<PathCheck<TargetFileInfo>> {
  const resolved = resolveWorkspacePath(workspaceRoot, input);
  if (!resolved.ok) return resolved;
  const { absolutePath, relativePath } = resolved;

  const symlinkHit = await checkNoSymlinkComponents(workspaceRoot, absolutePath, input);
  if (symlinkHit !== null) return symlinkHit;

  let st;
  try {
    st = await lstat(absolutePath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") {
      return reject("MISSING_FILE", "target file does not exist", input);
    }
    return reject("NOT_REGULAR_FILE", `cannot stat target file (${code ?? "unknown error"})`, input);
  }
  if (st.isSymbolicLink()) {
    return reject("SYMLINK", "target is a symbolic link; symlinks are not allowed", input);
  }
  if (st.isDirectory()) {
    return reject("DIRECTORY_TARGET", "target is a directory, not a regular file", input);
  }
  if (!st.isFile()) {
    return reject("NOT_REGULAR_FILE", "target is not a regular file (fifo, socket, or device)", input);
  }
  if (st.nlink > 1) {
    return reject(
      "HARDLINK",
      `target has ${st.nlink} hard links; hardlinked files are not allowed`,
      input,
    );
  }
  if (st.size > MAX_FILE_BYTES) {
    return reject(
      "PATH_TOO_LARGE",
      `target is ${st.size} bytes, over the v1.0 limit of ${MAX_FILE_BYTES} bytes`,
      input,
    );
  }
  let content: Buffer;
  try {
    content = await readFile(absolutePath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return reject("NOT_REGULAR_FILE", `cannot read target file (${code ?? "unknown error"})`, input);
  }
  if (isBinaryBuffer(content)) {
    return reject("BINARY_INPUT", "target contains NUL bytes; binary files are not supported", input);
  }
  // UTF-8 validity: a lone-surrogate / invalid sequence decodes with
  // replacement characters; TextDecoder with fatal:true catches it.
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(content);
  } catch {
    return reject("NOT_UTF8_TEXT", "target is not valid UTF-8 text", input);
  }
  return {
    ok: true,
    absolutePath,
    relativePath,
    sizeBytes: st.size,
    hardlinkCount: st.nlink,
  };
}

/** Hunk header, same shape `patch.ts` accepts: `@@ -a[,b] +c[,d] @@`. */
const HUNK_HEADER_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(?: .*)?$/;

/**
 * Count the `--- `/`+++ ` file headers of a unified diff, ignoring lines
 * inside hunk bodies (T013 P1-01).
 *
 * A deletion line `-` + content `-- ...` spells `--- ` at column 0 and an
 * addition line `+` + `++ ...` spells `+++ `, so counting those prefixes
 * over the whole patch overcounts them and rejects a legal single-file
 * diff as `MULTI_FILE_DIFF`. The scan therefore tracks hunk state with
 * the `@@` counts: a header line only counts while outside a hunk body,
 * and once a hunk's declared old/new counts are met the next line is a
 * new hunk header or a new file's header, so a genuine second file's
 * `--- `/`+++ ` pair (after the first hunk) still counts and a true
 * multi-file diff is still rejected.
 *
 * Lines that are not valid hunk-body lines (` ` / `-` / `+` / `\`) leave
 * the counts untouched; `patch.ts` rejects them as `INVALID_HUNK`, so
 * this function never has to decide their meaning.
 */
function countDiffFileHeaders(lines: string[]): { fromLines: string[]; toLines: string[] } {
  const fromLines: string[] = [];
  const toLines: string[] = [];
  let inHunk = false;
  let oldRemaining = 0;
  let newRemaining = 0;
  for (const line of lines) {
    if (inHunk) {
      // The hunk body is finished once both declared counts are met; the
      // next line is a new hunk header or a new file's header, not body.
      if (oldRemaining === 0 && newRemaining === 0) {
        inHunk = false;
      } else if (line.startsWith("\\")) {
        // "\ No newline at end of file" consumes no old/new line.
        continue;
      } else {
        const marker = line.charAt(0);
        if (marker === " ") {
          oldRemaining -= 1;
          newRemaining -= 1;
        } else if (marker === "-") {
          oldRemaining -= 1;
        } else if (marker === "+") {
          newRemaining -= 1;
        }
        continue;
      }
    }
    // Outside a hunk body: header lines count; `@@` opens a hunk.
    if (line.startsWith("--- ")) {
      fromLines.push(line);
    } else if (line.startsWith("+++ ")) {
      toLines.push(line);
    } else {
      const match = HUNK_HEADER_RE.exec(line);
      if (match !== null) {
        inHunk = true;
        oldRemaining = match[2] === undefined ? 1 : Number(match[2]);
        newRemaining = match[4] === undefined ? 1 : Number(match[4]);
      }
    }
  }
  return { fromLines, toLines };
}

/** Result of validating a unified diff's target paths (no disk access). */
export interface DiffValidation {
  /** Workspace-relative path of the single file the diff targets. */
  relativePath: string;
}

/**
 * Validate the target paths declared by a unified diff, fail closed.
 * Rejects (book §5.2 step 2): absolute paths, `..` traversal, NUL, more
 * than one target file, binary patches, rename/delete/new-file/mode-change
 * headers. The diff *content* (hunks) is validated by T004 (`patch.ts`);
 * this function only freezes which file a diff may claim to touch.
 * `--- `/`+++ ` headers are counted only outside hunk bodies (see
 * `countDiffFileHeaders`): a hunk-body deletion/addition of a `-- ...` /
 * `++ ...` line spells the header prefix and must not be counted (T013
 * P1-01). The `diff --git` / binary / rename-delete-mode checks below
 * still scan whole lines: a body line always starts with ` ` / `-` /
 * `+` / `\`, so it can never spell one of those line-start prefixes.
 */
export function validateDiffTargets(
  workspaceRoot: string,
  patchText: string,
): PathCheck<DiffValidation> {
  if (typeof patchText !== "string" || patchText === "") {
    return reject("INVALID_DIFF", "patch is empty", "");
  }
  if (patchText.includes("\0")) {
    return reject("NUL_BYTE", "patch contains a NUL byte", patchText.slice(0, 80));
  }
  if (Buffer.byteLength(patchText, "utf8") > MAX_DIFF_BYTES) {
    return reject(
      "PATH_TOO_LARGE",
      `patch is over the v1.0 limit of ${MAX_DIFF_BYTES} bytes`,
      patchText.slice(0, 80),
    );
  }
  const lines = patchText.split("\n");
  const gitDiffHeaders = lines.filter((l) => l.startsWith("diff --git "));
  if (gitDiffHeaders.length > 1) {
    const firstHeader = gitDiffHeaders[0] as string;
    return reject(
      "MULTI_FILE_DIFF",
      `patch touches ${gitDiffHeaders.length} files; v1.0 supports exactly one file`,
      firstHeader,
    );
  }
  if (lines.some((l) => l.startsWith("Binary files ") && l.includes(" differ"))) {
    return reject("BINARY_INPUT", "patch is a binary patch; binary files are not supported", "");
  }
  if (lines.some((l) => l.startsWith("GIT binary patch"))) {
    return reject("BINARY_INPUT", "patch is a binary patch; binary files are not supported", "");
  }
  const forbidden = lines.find(
    (l) =>
      l.startsWith("rename from ") ||
      l.startsWith("rename to ") ||
      l.startsWith("deleted file mode") ||
      l.startsWith("new file mode") ||
      l.startsWith("old mode") ||
      l.startsWith("new mode"),
  );
  if (forbidden !== undefined) {
    return reject(
      "INVALID_DIFF",
      `patch declares a rename/delete/create/mode change (${forbidden}); v1.0 supports only in-place edits of one existing file`,
      forbidden,
    );
  }
  // Only lines outside hunk bodies count as file headers (T013 P1-01):
  // a body deletion `-` + `-- ...` spells `--- ` and a body addition
  // `+` + `++ ...` spells `+++ `, and must not be counted.
  const { fromLines, toLines } = countDiffFileHeaders(lines);
  if (fromLines.length === 0 || toLines.length === 0) {
    return reject("INVALID_DIFF", "patch has no ---/+++ file headers", patchText.slice(0, 80));
  }
  if (fromLines.length > 1 || toLines.length > 1) {
    const firstFrom = fromLines[0] as string;
    return reject(
      "MULTI_FILE_DIFF",
      `patch declares ${fromLines.length} source and ${toLines.length} target files; v1.0 supports exactly one file`,
      firstFrom,
    );
  }
  // Header form is `--- a/<path>` / `+++ b/<path>` (or `/dev/null`, already
  // rejected above as delete/create). Strip the `a/`/`b/` prefix, then run
  // the same workspace policy as a direct path argument.
  const stripPrefix = (header: string): string => {
    const raw = (header.slice(4).trim().split("\t")[0] as string).trim();
    if (raw === "/dev/null") return raw;
    return raw.replace(/^[ab]\//, "");
  };
  const fromHeader = fromLines[0] as string;
  const toHeader = toLines[0] as string;
  const fromPath = stripPrefix(fromHeader);
  const toPath = stripPrefix(toHeader);
  if (fromPath !== toPath) {
    return reject(
      "INVALID_DIFF",
      `patch source (${fromPath}) and target (${toPath}) differ; renames are not supported`,
      fromHeader,
    );
  }
  const resolved = resolveWorkspacePath(workspaceRoot, toPath);
  if (!resolved.ok) return resolved;
  return { ok: true, relativePath: resolved.relativePath };
}

/**
 * T4b guard — validate the two peers of an atomic exchange *before* any
 * syscall runs.
 *
 * T001 finding (`evidence/T001_COMMIT_PROVIDER.md`, test T4b): on this
 * kernel/filesystem a bare `renameat2(RENAME_EXCHANGE)` **succeeds** when
 * swapping a regular file with an empty directory — the directory entries
 * simply trade places. The kernel does not protect us here, so the guard
 * must: both peers must exist, both must be regular files (not symlinks,
 * not directories, not fifos/devices), neither may be hardlinked, and both
 * must live in the same directory (same filesystem, same parent). The
 * commit provider (T006) must call this and refuse to call the syscall on
 * any rejection. A directory target is rejected outright, never exchanged.
 */
export async function validateExchangePeers(
  absoluteA: string,
  absoluteB: string,
): Promise<PathCheck<{ absoluteA: string; absoluteB: string }>> {
  const peers: Array<{ label: string; path: string }> = [
    { label: "first peer", path: absoluteA },
    { label: "second peer", path: absoluteB },
  ];
  for (const { label, path } of peers) {
    let st;
    try {
      st = await lstat(path);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ENOTDIR") {
        return reject("MISSING_FILE", `${label} does not exist: ${path}`, path);
      }
      return reject("NOT_REGULAR_FILE", `${label} cannot be statted (${code ?? "unknown error"})`, path);
    }
    if (st.isSymbolicLink()) {
      return reject("SYMLINK", `${label} is a symbolic link; exchange peers must be regular files`, path);
    }
    if (st.isDirectory()) {
      // T4b: a bare exchange of a file with a directory succeeds on this
      // kernel, so the directory case must be refused here, in the guard,
      // and never reach the syscall.
      return reject(
        "DIRECTORY_TARGET",
        `${label} is a directory; exchange peers must both be regular files (bare renameat2 would swap a file with an empty directory)`,
        path,
      );
    }
    if (!st.isFile()) {
      return reject("NOT_REGULAR_FILE", `${label} is not a regular file`, path);
    }
    if (st.nlink > 1) {
      return reject("HARDLINK", `${label} has ${st.nlink} hard links; exchange peers must not be hardlinked`, path);
    }
  }
  // Same-directory requirement: the exchange must stay on one filesystem,
  // and the candidate must sit next to the target (book §5.4 step 1).
  const dirA = resolve(absoluteA, "..");
  const dirB = resolve(absoluteB, "..");
  let realA: string;
  let realB: string;
  try {
    [realA, realB] = await Promise.all([realpath(dirA), realpath(dirB)]);
  } catch {
    return reject("NOT_REGULAR_FILE", "exchange peers are not in an accessible directory", absoluteA);
  }
  if (realA !== realB) {
    return reject(
      "PATH_TRAVERSAL",
      "exchange peers must be in the same directory (same filesystem)",
      `${absoluteA} vs ${absoluteB}`,
    );
  }
  return { ok: true, absoluteA, absoluteB };
}
