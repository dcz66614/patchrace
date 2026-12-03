/**
 * P037 PatchRace — local state-directory storage (T003).
 *
 * Source of truth:
 * - `01_spec/IMPLEMENTATION_PLAN.md` §2 (state dir:
 *   `$XDG_STATE_HOME/patchrace/<workspace-hash>/`, fallback
 *   `~/.local/state/patchrace/<workspace-hash>/`; Windows
 *   `%LOCALAPPDATA%\PatchRace\<workspace-hash>\`) and §3.3 (per-patch
 *   layout: `base.bin`, `patch.diff`, `proposed.bin`, `current.bin`,
 *   `merged.bin`, `witness.json`, `receipt.json`, `recovery/`)
 * - `01_spec/PROJECT_BOOK.md` §5.1 (snapshot record), §12 (local-only
 *   storage, current-user-only permissions, per-patch delete and per-
 *   workspace clear, never write snapshots into a Git-tracked area, never
 *   rewrite a project's `.gitignore`, recovery material must not be
 *   auto-deleted)
 * - `docs/THREAT_MODEL.md` T-PATH-05 (leftover item this task closes:
 *   the store must only accept landing points already cleared by the
 *   frozen T002 path policy; any out-of-bounds landing is refused)
 *
 * Landing-point protection (how the T002 leftover is closed):
 * 1. Every stored snapshot's `relativePath` is re-checked with the frozen
 *    `resolveWorkspacePath` against the workspace root before anything is
 *    written; a traversal/absolute/symlink-escaping path is refused.
 * 2. Patch ids are validated against a strict allowlist (`[A-Za-z0-9._-]`,
 *    no `..`, no separators, no leading dot); the patch directory is
 *    always `<stateRoot>/<patchId>` built from that validated id only.
 * 3. File names inside a patch directory come from a fixed allowlist
 *    (`PATCH_FILE_NAMES`); no caller-supplied file name is ever used.
 * 4. Recovery file names are validated the same way as patch ids.
 * 5. The state root itself is resolved from the environment (XDG /
 *    LOCALAPPDATA / home fallback) and never from caller-supplied paths,
 *    except for an explicit test-only override passed to `createStore`.
 *
 * Durability contract:
 * - All store directories are created `0700` and all files `0600`
 *   (current user only, book §12); modes are enforced with `chmod`
 *   after creation so umask cannot silently widen them, and verified by
 *   the tests.
 * - Every file write goes to a temp file in the same directory, is
 *   fsynced, is atomically renamed into place, and is then read back and
 *   re-hashed; a hash mismatch deletes the written file and throws
 *   (`HASH_MISMATCH`). A torn or tampered write can therefore never pass
 *   as stored.
 * - Recovery material is never deleted by any normal operation. Only the
 *   two explicit, confirmation-gated operations — `deletePatch` (one
 *   patch, including its own `recovery/` subdir) and `clearWorkspace`
 *   (the whole workspace state dir) — remove files, and both refuse to
 *   run without `confirm: true`. The single narrow exception is
 *   `deleteStaleMergeArtifacts`, which removes only the two derived
 *   merge artefacts (`witness.json`, `merged.bin`) for one patch — never
 *   `base.bin` / `patch.diff` / `proposed.bin` / `current.bin` /
 *   `receipt.json` / `snapshot.json`, and never anything under
 *   `recovery/` (T013-FIX02, review P1-02).
 * - The store never writes into the workspace itself and never touches
 *   any `.gitignore`.
 */

import { chmod, lstat, mkdir, open, readdir, readFile, rename, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, resolve, sep } from "node:path";
import { randomBytes } from "node:crypto";
import { sha256Bytes, sha256Equal } from "../core/hash.js";
import { resolveWorkspacePath } from "../core/path-policy.js";
import {
  computeWorkspaceId,
  validateSnapshotPath,
  verifySnapshotBytes,
  type CapturedSnapshot,
} from "../core/snapshot.js";
import { SCHEMA_SNAPSHOT, type SnapshotRecord } from "../core/types.js";

/** Error thrown by the store. Fail closed: no partial write is left behind as valid. */
export class StoreError extends Error {
  readonly code:
    | "INVALID_PATCH_ID"
    | "INVALID_FILE_NAME"
    | "PATH_REJECTED"
    | "WORKSPACE_MISMATCH"
    | "INVALID_SNAPSHOT_SCHEMA"
    | "HASH_MISMATCH"
    | "NOT_FOUND"
    | "CONFIRM_REQUIRED"
    | "UNSAFE_CLEAR_TARGET"
    | "IO_ERROR";
  constructor(code: StoreError["code"], message: string) {
    super(message);
    this.name = "StoreError";
    this.code = code;
  }
}

/** Fixed per-patch file layout — plan §3.3, plus `snapshot.json` (the persisted snapshot record). */
export const PATCH_FILE_NAMES = [
  "base.bin",
  "patch.diff",
  "proposed.bin",
  "current.bin",
  "merged.bin",
  "witness.json",
  "receipt.json",
  "snapshot.json",
] as const;
export type PatchFileName = (typeof PATCH_FILE_NAMES)[number];

const RECOVERY_DIR_NAME = "recovery";
const DIR_MODE = 0o700;
const FILE_MODE = 0o600;

/** A patch id / recovery file name: alphanumerics, `_`, `-`, `.` — no separators, no `..`, no leading dot. */
const SAFE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

function isSafeName(name: string): boolean {
  return SAFE_NAME.test(name) && !name.includes("..") && !name.endsWith(".");
}

function assertSafeName(name: string, what: "patch id" | "recovery file name"): void {
  if (!isSafeName(name)) {
    throw new StoreError(
      "INVALID_PATCH_ID",
      `${what} "${name}" is not allowed: use only letters, digits, "_", "-" and "." with no "..", separators, or leading dot`,
    );
  }
}

/**
 * Base state directory for this platform (before the per-workspace hash):
 * - Windows: `%LOCALAPPDATA%\PatchRace`, fallback `~/AppData/Local/PatchRace`;
 * - Linux/other: `$XDG_STATE_HOME/patchrace` when `XDG_STATE_HOME` is set
 *   to an absolute path, else `~/.local/state/patchrace`.
 */
export function resolveStateBaseDir(): string {
  if (process.platform === "win32") {
    const local = process.env.LOCALAPPDATA;
    if (local) return join(local, "PatchRace");
    return join(homedir(), "AppData", "Local", "PatchRace");
  }
  const xdg = process.env.XDG_STATE_HOME;
  if (xdg !== undefined && xdg !== "" && isAbsolute(xdg)) {
    return join(xdg, "patchrace");
  }
  return join(homedir(), ".local", "state", "patchrace");
}

/** Full per-workspace state dir: `<base>/<sha256(realpath(workspace))>`. */
export async function stateDirForWorkspace(workspaceRoot: string): Promise<string> {
  const workspaceId = await computeWorkspaceId(workspaceRoot);
  return join(resolveStateBaseDir(), workspaceId);
}

export interface CreateStoreOptions {
  /**
   * Test-only override: use this exact directory as the per-workspace
   * state dir instead of resolving it from the environment. Production
   * callers must not pass it — the environment-derived path is the
   * landing-point guarantee.
   */
  stateRoot?: string;
  /**
   * Test-only override: use this directory as the state *base* (the
   * per-workspace hash is still appended). Production callers must not
   * pass it.
   */
  stateBaseDir?: string;
}

async function ensurePrivateDir(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true, mode: DIR_MODE });
  // `mkdir` mode is masked by umask; enforce 0700 explicitly.
  await chmod(dir, DIR_MODE);
}

async function writeVerifiedFile(dir: string, name: string, data: Buffer): Promise<void> {
  await ensurePrivateDir(dir);
  const finalPath = join(dir, name);
  const tmpPath = join(dir, `.${name}.tmp-${process.pid}-${randomBytes(8).toString("hex")}`);
  const expectedHash = sha256Bytes(data);
  try {
    const handle = await open(tmpPath, "w", FILE_MODE);
    try {
      await handle.writeFile(data);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await chmod(tmpPath, FILE_MODE);
    await rename(tmpPath, finalPath);
    await chmod(finalPath, FILE_MODE);
  } catch (err) {
    await rm(tmpPath, { force: true }).catch(() => undefined);
    if (err instanceof StoreError) throw err;
    throw new StoreError(
      "IO_ERROR",
      `cannot write "${name}" in "${dir}": ${(err as Error).message}`,
    );
  }
  // Read back and re-hash: a torn, truncated, or tampered write must never
  // pass as stored (plan §3.3 / task card: "写完后重新计算哈希核验").
  let written: Buffer;
  try {
    written = await readFile(finalPath);
  } catch (err) {
    throw new StoreError(
      "IO_ERROR",
      `cannot read back "${name}" after writing it: ${(err as Error).message}`,
    );
  }
  if (!sha256Equal(sha256Bytes(written), expectedHash)) {
    await rm(finalPath, { force: true }).catch(() => undefined);
    throw new StoreError(
      "HASH_MISMATCH",
      `hash verification failed after writing "${name}": written bytes do not match the supplied bytes; the file was removed`,
    );
  }
}

function toJsonBytes(value: unknown): Buffer {
  return Buffer.from(`${JSON.stringify(value, null, 2)}\n`, "utf8");
}

/**
 * Local state store for one workspace.
 *
 * Create with `PatchStore.create(workspaceRoot)` — the async factory
 * resolves `workspace_id` and the environment-derived state dir. The
 * constructor is intentionally not public API: a store without a resolved
 * workspace id could store a snapshot under the wrong workspace.
 */
export class PatchStore {
  readonly workspaceRoot: string;
  readonly workspaceId: string;
  readonly stateRoot: string;

  private constructor(workspaceRoot: string, workspaceId: string, stateRoot: string) {
    this.workspaceRoot = workspaceRoot;
    this.workspaceId = workspaceId;
    this.stateRoot = stateRoot;
  }

  static async create(workspaceRoot: string, options?: CreateStoreOptions): Promise<PatchStore> {
    const workspaceId = await computeWorkspaceId(workspaceRoot);
    const stateRoot =
      options?.stateRoot !== undefined
        ? resolve(options.stateRoot)
        : options?.stateBaseDir !== undefined
          ? join(resolve(options.stateBaseDir), workspaceId)
          : join(resolveStateBaseDir(), workspaceId);
    await ensurePrivateDir(stateRoot);
    return new PatchStore(resolve(workspaceRoot), workspaceId, stateRoot);
  }

  /** Absolute patch directory for a validated patch id. Throws on any unsafe id. */
  patchDir(patchId: string): string {
    assertSafeName(patchId, "patch id");
    return join(this.stateRoot, patchId);
  }

  /** Absolute recovery directory for a patch (created on demand, never auto-deleted). */
  recoveryDir(patchId: string): string {
    return join(this.patchDir(patchId), RECOVERY_DIR_NAME);
  }

  /**
   * Store a captured base snapshot under `patchId`.
   *
   * T002 leftover enforcement, in order:
   * 1. The snapshot's `relativePath` must pass the frozen T002
   *    `resolveWorkspacePath` against this store's workspace root.
   * 2. The snapshot's `workspaceId` must equal this store's workspace id.
   * 3. `base.bin` is written verified (hash re-checked after the write)
   *    and `snapshot.json` holds the frozen record.
   *
   * @throws StoreError `PATH_REJECTED` / `WORKSPACE_MISMATCH` / `HASH_MISMATCH`.
   */
  async saveSnapshot(patchId: string, captured: CapturedSnapshot): Promise<void> {
    const dir = this.patchDir(patchId);
    const pathCheck = validateSnapshotPath(this.workspaceRoot, captured.record);
    if (!pathCheck.ok) {
      throw new StoreError(
        "PATH_REJECTED",
        `refusing to store snapshot for "${captured.record.relativePath}": ${pathCheck.reason} (code ${pathCheck.code})`,
      );
    }
    if (captured.record.workspaceId !== this.workspaceId) {
      throw new StoreError(
        "WORKSPACE_MISMATCH",
        `snapshot workspace_id does not match this store's workspace; refusing to store a snapshot from another workspace`,
      );
    }
    if (!verifySnapshotBytes(captured.record, captured.bytes)) {
      throw new StoreError(
        "HASH_MISMATCH",
        `snapshot bytes do not match snapshot record hash for "${captured.record.relativePath}"; refusing to store`,
      );
    }
    await writeVerifiedFile(dir, "base.bin", Buffer.from(captured.bytes));
    await writeVerifiedFile(dir, "snapshot.json", toJsonBytes(captured.record));
  }

  /**
   * Read a stored snapshot back and verify it (T013-FIX06, review P2-05):
   * the stored record itself is validated, not just the bytes —
   * 1. `record.schema` must be the frozen `SCHEMA_SNAPSHOT` literal;
   * 2. `record.workspaceId` must equal this store's workspace id;
   * 3. `record.relativePath` must pass the frozen T002
   *    `resolveWorkspacePath` against this store's workspace root
   *    (same `validateSnapshotPath` check `saveSnapshot` applies on write);
   * 4. `base.bin` must hash to the record's `baseSha256` and match its
   *    `sizeBytes`.
   * Any mismatch throws a `StoreError` — a tampered stored snapshot never
   * reads as valid, and no field is silently accepted or guessed at.
   *
   * @throws StoreError `INVALID_SNAPSHOT_SCHEMA` / `WORKSPACE_MISMATCH` /
   *   `PATH_REJECTED` / `HASH_MISMATCH`.
   */
  async readSnapshot(patchId: string): Promise<CapturedSnapshot> {
    const dir = this.patchDir(patchId);
    let recordJson: Buffer;
    let bytes: Buffer;
    try {
      recordJson = await readFile(join(dir, "snapshot.json"));
      bytes = await readFile(join(dir, "base.bin"));
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ENOTDIR") {
        throw new StoreError("NOT_FOUND", `no stored snapshot for patch "${patchId}"`);
      }
      throw new StoreError("IO_ERROR", `cannot read stored snapshot for patch "${patchId}": ${(err as Error).message}`);
    }
    let record: SnapshotRecord;
    try {
      record = JSON.parse(recordJson.toString("utf8")) as SnapshotRecord;
    } catch {
      throw new StoreError("HASH_MISMATCH", `stored snapshot.json for patch "${patchId}" is not valid JSON`);
    }
    // T013-FIX06: validate the stored record fields before trusting the
    // bytes. `saveSnapshot` enforces the same three checks on write; a
    // record tampered after the write must not read back as valid.
    if (record.schema !== SCHEMA_SNAPSHOT) {
      throw new StoreError(
        "INVALID_SNAPSHOT_SCHEMA",
        `stored snapshot.json for patch "${patchId}" has schema "${String(record.schema)}", expected "${SCHEMA_SNAPSHOT}"; refusing to read a record from an unknown schema version`,
      );
    }
    if (record.workspaceId !== this.workspaceId) {
      throw new StoreError(
        "WORKSPACE_MISMATCH",
        `stored snapshot.json for patch "${patchId}" belongs to another workspace; refusing to read a snapshot from a different workspace`,
      );
    }
    const pathCheck = validateSnapshotPath(this.workspaceRoot, record);
    if (!pathCheck.ok) {
      throw new StoreError(
        "PATH_REJECTED",
        `stored snapshot.json for patch "${patchId}" has unsafe relativePath "${String(record.relativePath)}": ${pathCheck.reason} (code ${pathCheck.code}); refusing to read`,
      );
    }
    if (!verifySnapshotBytes(record, bytes)) {
      throw new StoreError(
        "HASH_MISMATCH",
        `stored base.bin for patch "${patchId}" does not match its snapshot record hash; the stored snapshot is corrupt or tampered with`,
      );
    }
    return { record, bytes: Buffer.from(bytes) };
  }

  /** Write one of the fixed per-patch files (plan §3.3 layout), hash-verified after the write. */
  async writePatchFile(patchId: string, name: PatchFileName, data: Buffer | string): Promise<void> {
    const dir = this.patchDir(patchId);
    const bytes = typeof data === "string" ? Buffer.from(data, "utf8") : Buffer.from(data);
    await writeVerifiedFile(dir, name, bytes);
  }

  /** Read one of the fixed per-patch files. Throws `NOT_FOUND` when absent. */
  async readPatchFile(patchId: string, name: PatchFileName): Promise<Buffer> {
    const path = join(this.patchDir(patchId), name);
    try {
      return await readFile(path);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ENOTDIR") {
        throw new StoreError("NOT_FOUND", `no stored file "${name}" for patch "${patchId}"`);
      }
      throw new StoreError("IO_ERROR", `cannot read "${name}" for patch "${patchId}": ${(err as Error).message}`);
    }
  }

  /** True iff the named per-patch file exists (regular file, not a directory). */
  async hasPatchFile(patchId: string, name: PatchFileName): Promise<boolean> {
    try {
      const st = await lstat(join(this.patchDir(patchId), name));
      return st.isFile();
    } catch {
      return false;
    }
  }

  /** Convenience wrappers over `writePatchFile` for the §3.3 artefacts. */
  async savePatchDiff(patchId: string, patchText: string): Promise<void> {
    await this.writePatchFile(patchId, "patch.diff", patchText);
  }

  async saveProposed(patchId: string, bytes: Buffer): Promise<void> {
    await this.writePatchFile(patchId, "proposed.bin", bytes);
  }

  async saveCurrent(patchId: string, bytes: Buffer): Promise<void> {
    await this.writePatchFile(patchId, "current.bin", bytes);
  }

  async saveMerged(patchId: string, bytes: Buffer): Promise<void> {
    await this.writePatchFile(patchId, "merged.bin", bytes);
  }

  async saveWitness(patchId: string, witness: unknown): Promise<void> {
    await this.writePatchFile(patchId, "witness.json", toJsonBytes(witness));
  }

  async saveReceipt(patchId: string, receipt: unknown): Promise<void> {
    await this.writePatchFile(patchId, "receipt.json", toJsonBytes(receipt));
  }

  /**
   * Save a recovery artefact under `<patch>/recovery/<name>`. Recovery
   * material is never deleted by any other store operation — only an
   * explicit, confirmed `deletePatch` / `clearWorkspace` removes it.
   */
  async saveRecovery(patchId: string, name: string, data: Buffer | string): Promise<void> {
    assertSafeName(name, "recovery file name");
    const dir = this.recoveryDir(patchId);
    const bytes = typeof data === "string" ? Buffer.from(data, "utf8") : Buffer.from(data);
    await writeVerifiedFile(dir, name, bytes);
  }

  /** List recovery file names for a patch (empty array when none exist). */
  async listRecovery(patchId: string): Promise<string[]> {
    try {
      const entries = await readdir(this.recoveryDir(patchId), { withFileTypes: true });
      return entries.filter((e) => e.isFile()).map((e) => e.name).sort();
    } catch {
      return [];
    }
  }

  /** List stored patch ids (subdirectories of the state root with safe names). */
  async listPatches(): Promise<string[]> {
    let entries;
    try {
      entries = await readdir(this.stateRoot, { withFileTypes: true });
    } catch {
      return [];
    }
    return entries
      .filter((e) => e.isDirectory() && isSafeName(e.name))
      .map((e) => e.name)
      .sort();
  }

  /**
   * Delete the stale derived merge artefacts of one patch — `witness.json`
   * and `merged.bin` only (T013-FIX02, review P1-02).
   *
   * A `check` that ends READY or UNSUPPORTED stages no merge, so a
   * witness / candidate left by an earlier stale check would otherwise be
   * read back by `inspect` as if it belonged to the current decision and
   * the report refused as a mismatch. Removing exactly these two derived
   * files keeps the stored evidence consistent with the latest check
   * decision.
   *
   * Narrow by construction: the two names are fixed literals, the patch
   * id is validated by `patchDir`, and nothing else is touched —
   * `base.bin` / `patch.diff` / `proposed.bin` / `current.bin` /
   * `receipt.json` / `snapshot.json` and everything under `recovery/`
   * are never deleted by this method. Missing files are not an error
   * (a first check stages nothing to clean up).
   *
   * @throws StoreError `IO_ERROR` when a removal fails.
   */
  async deleteStaleMergeArtifacts(patchId: string): Promise<void> {
    const dir = this.patchDir(patchId);
    for (const name of ["witness.json", "merged.bin"] as const) {
      try {
        await rm(join(dir, name), { force: true });
      } catch (err) {
        throw new StoreError(
          "IO_ERROR",
          `cannot delete stale "${name}" for patch "${patchId}": ${(err as Error).message}`,
        );
      }
    }
  }

  /**
   * Delete one patch's whole directory (including its `recovery/` subdir).
   * Requires explicit confirmation: `deletePatch(id, { confirm: true })`.
   * Without it, throws `CONFIRM_REQUIRED` and deletes nothing. This is
   * the only whole-patch removal path; the only other operation that
   * deletes anything is the narrow `deleteStaleMergeArtifacts` (derived
   * merge artefacts only, never recovery material).
   */
  async deletePatch(patchId: string, options: { confirm: boolean }): Promise<void> {
    if (options.confirm !== true) {
      throw new StoreError(
        "CONFIRM_REQUIRED",
        `deletePatch("${patchId}") requires explicit confirmation ({ confirm: true }); nothing was deleted`,
      );
    }
    const dir = this.patchDir(patchId);
    await rm(dir, { recursive: true, force: true });
  }

  /**
   * Delete the whole per-workspace state directory. Requires explicit
   * confirmation (`{ confirm: true }`); without it, throws and deletes
   * nothing. Refuses to run when the state root is `/` or the user's
   * home directory (a misconfigured override must never wipe those).
   * The CLI (T007) will expose this behind its own `--confirm` flag.
   */
  async clearWorkspace(options: { confirm: boolean }): Promise<void> {
    if (options.confirm !== true) {
      throw new StoreError(
        "CONFIRM_REQUIRED",
        `clearWorkspace requires explicit confirmation ({ confirm: true }); nothing was deleted`,
      );
    }
    const root = resolve(this.stateRoot);
    if (root === sep || root === resolve(homedir())) {
      throw new StoreError(
        "UNSAFE_CLEAR_TARGET",
        `refusing to clear unsafe state root "${root}"`,
      );
    }
    await rm(root, { recursive: true, force: true });
  }

  /** Re-verify every stored artefact of a patch against its snapshot record (base hash). */
  async verifyPatch(patchId: string): Promise<{ ok: true; baseSha256: string }> {
    const { record } = await this.readSnapshot(patchId);
    return { ok: true, baseSha256: record.baseSha256 };
  }
}

/** Re-export of the path-policy check, for callers that must validate a landing path before storing. */
export { resolveWorkspacePath };
