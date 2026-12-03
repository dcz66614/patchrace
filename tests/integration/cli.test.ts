/**
 * P037-T007 — CLI integration tests (Vitest, real subprocess).
 *
 * Coverage required by plan §5 T007 + task card:
 * - every command's input/output/exit code, end to end through the real
 *   built CLI (`node dist/cli.js`, `npm run test:cli` builds first):
 *   read -> prepare -> check -> inspect -> apply -> recovery -> delete;
 * - exit codes 0 / 10 / 11 / 12 / 13 / 20, stable across runs;
 * - stdout is exactly one JSON object per command (except --help);
 *   diagnostics go to stderr;
 * - stale clean rebase (exit 10, merged candidate staged, target
 *   byte-for-byte unchanged, apply refuses) and stale conflict
 *   (exit 11, witness + HTML report, apply refuses);
 * - --confirm gating (apply/delete without it refuse with 20 and change
 *   nothing); --force/--ours/--theirs rejected with 20;
 * - path rejection (missing file, `..` escape) with exit 13;
 * - invalid diff / unknown snapshot / unknown patch handling.
 *
 * All fixtures are synthetic (book §8 samples) in fresh temp dirs; the
 * state dir is isolated per test via XDG_STATE_HOME. No real user data,
 * no network. The Linux renameat2 provider runs for real on this VM.
 */
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { sha256Bytes, sha256Text } from "../../src/core/hash.js";

const CLI = fileURLToPath(new URL("../../dist/cli.js", import.meta.url));
const TIMEOUT = 30_000;

// Book §8.1 base + §8.2 agent patch + §8.3 human parallel edit.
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
/** Human edit on a different line (clean rebase): prepend a header line. */
const USER_CLEAN =
  "// header\n" +
  "export function total(items: number[]) {\n  return items.reduce((sum, item) => sum + item, 0);\n}\n";
/** Human edit on the same line (conflict): change the initial value. */
const USER_CONFLICT =
  "export function total(items: number[]) {\n  return items.reduce((sum, item) => sum + item, 1);\n}\n";
const BAD_HUNK_PATCH =
  "--- a/src/total.ts\n" +
  "+++ b/src/total.ts\n" +
  "@@ -1,3 +1,3 @@\n" +
  " export function total(items: number[]) {\n" +
  "-  return items.reduce((sum, item) => sum + item, 0);\n" +
  "+  return items.reduce((sum, item) => sum + Math.max(0, item), 0);\n";
const MULTI_FILE_PATCH =
  GOOD_PATCH +
  "--- a/src/other.ts\n" +
  "+++ b/src/other.ts\n" +
  "@@ -1 +1 @@\n" +
  "-x\n" +
  "+y\n";

const tmpDirs: string[] = [];

afterEach(async () => {
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop() as string;
    await rm(dir, { recursive: true, force: true });
  }
});

interface Setup {
  root: string;
  workspace: string;
  state: string;
  patchFile: string;
}

async function setup(): Promise<Setup> {
  const root = await mkdtemp(join(tmpdir(), "patchrace-cli-"));
  tmpDirs.push(root);
  const workspace = join(root, "ws");
  const state = join(root, "state");
  await mkdir(join(workspace, "src"), { recursive: true });
  await mkdir(state, { recursive: true });
  await writeFile(join(workspace, "src", "total.ts"), BASE_TEXT, "utf8");
  const patchFile = join(root, "changes.diff");
  await writeFile(patchFile, GOOD_PATCH, "utf8");
  return { root, workspace, state, patchFile };
}

interface CliRun {
  code: number;
  stdout: string;
  stderr: string;
}

function runCli(s: Setup, args: string[], cwd?: string, extraEnv?: Record<string, string>): CliRun {
  const env: Record<string, string | undefined> = {
    ...process.env,
    XDG_STATE_HOME: s.state,
    ...extraEnv,
  };
  delete env.PATCHRACE_WORKSPACE;
  const result = spawnSync("node", [CLI, ...args], {
    cwd: cwd ?? s.workspace,
    env: env as Record<string, string>,
    encoding: "utf8",
    timeout: 20_000,
  });
  return {
    code: result.status ?? -1,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
  };
}

/** Parse stdout as JSON; fails the test with a readable message when it is not exactly one JSON object. */
function parseStdout(run: CliRun): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(run.stdout) as unknown;
  } catch {
    throw new Error(`stdout is not valid JSON (exit ${run.code}): ${run.stdout.slice(0, 500)}`);
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error(`stdout JSON is not an object: ${run.stdout.slice(0, 200)}`);
  }
  return parsed as Record<string, unknown>;
}

/** read + prepare; returns the snapshot id and patch id. */
async function prepareFlow(s: Setup): Promise<{ snapshotId: string; patchId: string }> {
  const read = runCli(s, ["read", "src/total.ts", "--json"]);
  expect(read.code).toBe(0);
  const snapshotId = parseStdout(read).snapshotId as string;
  expect(snapshotId.startsWith("pr_")).toBe(true);
  const prepare = runCli(s, ["prepare", "--snapshot", snapshotId, "--patch", s.patchFile]);
  expect(prepare.code).toBe(0);
  const record = parseStdout(prepare);
  expect(record.schema).toBe("patchrace.patch/1");
  expect(record.status).toBe("PREPARED");
  return { snapshotId, patchId: record.patchId as string };
}

async function targetHash(s: Setup): Promise<string> {
  return sha256Bytes(await readFile(join(s.workspace, "src", "total.ts")));
}

/** Find the per-patch state directory for a patch id. */
async function patchDir(s: Setup, patchId: string): Promise<string> {
  const base = join(s.state, "patchrace");
  const workspaces = await readdir(base);
  expect(workspaces.length).toBe(1);
  return join(base, workspaces[0] as string, patchId);
}

describe("--help / --version / usage errors", () => {
  it("--help exits 0 and lists all seven commands", async () => {
    const s = await setup();
    const run = runCli(s, ["--help"]);
    expect(run.code).toBe(0);
    for (const cmd of ["read", "prepare", "check", "inspect", "apply", "recovery", "delete"]) {
      expect(run.stdout).toContain(cmd);
    }
    expect(run.stdout).toContain("Exit codes:");
    expect(run.stdout).toContain("--force");
  });

  it("--version exits 0 and matches package.json", async () => {
    const s = await setup();
    const pkg = JSON.parse(
      await readFile(new URL("../../package.json", import.meta.url), "utf8"),
    ) as { version: string };
    const run = runCli(s, ["--version"]);
    expect(run.code).toBe(0);
    expect(run.stdout.trim()).toBe(`patchrace ${pkg.version}`);
  });

  it("unknown command exits 20 with a JSON error envelope on stdout and a diagnostic on stderr", async () => {
    const s = await setup();
    const run = runCli(s, ["frobnicate"]);
    expect(run.code).toBe(20);
    const out = parseStdout(run);
    expect(out.schema).toBe("patchrace.error/1");
    expect((out.error as Record<string, unknown>).code).toBe("UNKNOWN_COMMAND");
    expect(out.exitCode).toBe(20);
    expect(run.stderr).toContain("UNKNOWN_COMMAND");
  });

  it.each(["--force", "--ours", "--theirs"])(
    "%s is rejected with exit 20 (no automatic override)",
    async (flag) => {
      const s = await setup();
      const run = runCli(s, ["apply", "pp_x", "--confirm", flag]);
      expect(run.code).toBe(20);
      expect((parseStdout(run).error as Record<string, unknown>).code).toBe("FORBIDDEN_FLAG");
      expect(run.stderr).toContain(flag);
    },
  );
});

describe("read", () => {
  it("captures a snapshot: exit 0, snapshot/1 schema, content, stable id", async () => {
    const s = await setup();
    const run = runCli(s, ["read", "src/total.ts", "--json"]);
    expect(run.code).toBe(0);
    const out = parseStdout(run);
    expect(out.schema).toBe("patchrace.snapshot/1");
    expect(out.relativePath).toBe("src/total.ts");
    expect(out.baseSha256).toBe(sha256Text(BASE_TEXT));
    expect(out.content).toBe(BASE_TEXT);
    expect(out.exitCode).toBe(0);
    // Deterministic id: re-reading the same bytes yields the same snapshot id.
    const again = parseStdout(runCli(s, ["read", "src/total.ts", "--json"]));
    expect(again.snapshotId).toBe(out.snapshotId);
  });

  it("honours --workspace from a different cwd", async () => {
    const s = await setup();
    const run = runCli(s, ["read", "src/total.ts", "--json", "--workspace", s.workspace], s.root);
    expect(run.code).toBe(0);
    expect(parseStdout(run).relativePath).toBe("src/total.ts");
  });

  it("missing file exits 13 PATH_REJECTED", async () => {
    const s = await setup();
    const run = runCli(s, ["read", "src/nope.ts", "--json"]);
    expect(run.code).toBe(13);
    expect((parseStdout(run).error as Record<string, unknown>).code).toBe("MISSING_FILE");
  });

  it("`..` escape exits 13 PATH_REJECTED", async () => {
    const s = await setup();
    const run = runCli(s, ["read", "../escape.ts", "--json"]);
    expect(run.code).toBe(13);
    expect((parseStdout(run).error as Record<string, unknown>).code).toBe("PATH_TRAVERSAL");
  });
});

describe("prepare", () => {
  it("stages the patch: exit 0, patch/1 record, target untouched", async () => {
    const s = await setup();
    const before = await targetHash(s);
    const { patchId } = await prepareFlow(s);
    expect(patchId.startsWith("pp_")).toBe(true);
    expect(await targetHash(s)).toBe(before);
    const dir = await patchDir(s, patchId);
    for (const name of ["base.bin", "snapshot.json", "patch.diff", "proposed.bin"]) {
      expect((await readdir(dir)).includes(name)).toBe(true);
    }
    expect(sha256Bytes(await readFile(join(dir, "proposed.bin")))).toBe(
      sha256Text(PROPOSED_TEXT),
    );
  });

  it("unknown snapshot id exits 20 NOT_FOUND", async () => {
    const s = await setup();
    const run = runCli(s, ["prepare", "--snapshot", "pr_00000000000000000000000000000000", "--patch", s.patchFile]);
    expect(run.code).toBe(20);
    expect((parseStdout(run).error as Record<string, unknown>).code).toBe("NOT_FOUND");
  });

  it("truncated hunk exits 12 UNSUPPORTED and stages nothing", async () => {
    const s = await setup();
    const badPatch = join(s.root, "bad.diff");
    await writeFile(badPatch, BAD_HUNK_PATCH, "utf8");
    const read = runCli(s, ["read", "src/total.ts", "--json"]);
    const snapshotId = parseStdout(read).snapshotId as string;
    const run = runCli(s, ["prepare", "--snapshot", snapshotId, "--patch", badPatch]);
    expect(run.code).toBe(12);
    expect(run.stderr).toContain("INVALID_HUNK");
  });

  it("multi-file diff exits 13 PATH_REJECTED (path-policy rejection, INTERFACES.md §3)", async () => {
    const s = await setup();
    const multiPatch = join(s.root, "multi.diff");
    await writeFile(multiPatch, MULTI_FILE_PATCH, "utf8");
    const read = runCli(s, ["read", "src/total.ts", "--json"]);
    const snapshotId = parseStdout(read).snapshotId as string;
    const run = runCli(s, ["prepare", "--snapshot", snapshotId, "--patch", multiPatch]);
    expect(run.code).toBe(13);
    expect((parseStdout(run).error as Record<string, unknown>).code).toBe("MULTI_FILE_DIFF");
  });

  it("missing patch file exits 20 PATCH_FILE_NOT_FOUND", async () => {
    const s = await setup();
    const read = runCli(s, ["read", "src/total.ts", "--json"]);
    const snapshotId = parseStdout(read).snapshotId as string;
    const run = runCli(s, ["prepare", "--snapshot", snapshotId, "--patch", join(s.root, "nope.diff")]);
    expect(run.code).toBe(20);
    expect((parseStdout(run).error as Record<string, unknown>).code).toBe(
      "PATCH_FILE_NOT_FOUND",
    );
  });
});

describe("full happy-path flow", () => {
  it("read -> prepare -> check -> inspect -> apply -> recovery -> delete, all exit 0", async () => {
    const s = await setup();
    const { patchId } = await prepareFlow(s);

    const check = runCli(s, ["check", patchId, "--json"]);
    expect(check.code).toBe(0);
    const checkOut = parseStdout(check);
    expect(checkOut.schema).toBe("patchrace.check/1");
    expect(checkOut.decision).toBe("READY");
    expect(checkOut.baseSha256).toBe(sha256Text(BASE_TEXT));
    expect(checkOut.currentSha256).toBe(sha256Text(BASE_TEXT));
    expect(checkOut.proposedSha256).toBe(sha256Text(PROPOSED_TEXT));
    expect(checkOut.targetUnchanged).toBe(true);
    expect(checkOut.conflicts).toEqual([]);
    expect(checkOut.exitCode).toBe(0);

    const inspect = runCli(s, ["inspect", patchId, "--html", "report.html"]);
    expect(inspect.code).toBe(0);
    const inspectOut = parseStdout(inspect);
    expect(inspectOut.schema).toBe("patchrace.inspect/1");
    expect(inspectOut.decision).toBe("READY");
    const html = await readFile(join(s.workspace, "report.html"), "utf8");
    expect(html).toContain("READY — BASE STILL VALID");
    expect(html).toContain(patchId);
    expect(html).not.toContain("http://");
    expect(html).not.toContain("<script");

    const apply = runCli(s, ["apply", patchId, "--confirm", "--json"]);
    expect(apply.code).toBe(0);
    const receipt = parseStdout(apply);
    expect(receipt.schema).toBe("patchrace.receipt/1");
    expect(receipt.decision).toBe("OK");
    expect(receipt.baseSha256).toBe(sha256Text(BASE_TEXT));
    expect(receipt.observedSha256).toBe(sha256Text(BASE_TEXT));
    expect(receipt.appliedSha256).toBe(sha256Text(PROPOSED_TEXT));
    expect(receipt.displacedSha256).toBe(sha256Text(BASE_TEXT));
    expect(receipt.provider).toBe("linux-renameat2");
    expect(await readFile(join(s.workspace, "src", "total.ts"), "utf8")).toBe(PROPOSED_TEXT);

    const recovery = runCli(s, ["recovery", "list", "--patch", patchId]);
    expect(recovery.code).toBe(0);
    const recoveryOut = parseStdout(recovery);
    expect(recoveryOut.schema).toBe("patchrace.recovery/1");
    const files = recoveryOut.files as Array<{ name: string; sha256: string; sizeBytes: number }>;
    expect(files.length).toBe(1);
    expect(files[0]?.sha256).toBe(sha256Text(BASE_TEXT));
    expect(files[0]?.sizeBytes).toBe(Buffer.byteLength(BASE_TEXT, "utf8"));
    expect(files[0]?.name.startsWith("displaced-")).toBe(true);

    const del = runCli(s, ["delete", patchId, "--confirm"]);
    expect(del.code).toBe(0);
    expect(parseStdout(del).deleted).toBe(true);

    const afterDelete = runCli(s, ["recovery", "list", "--patch", patchId]);
    expect(afterDelete.code).toBe(20);
    expect((parseStdout(afterDelete).error as Record<string, unknown>).code).toBe("NOT_FOUND");
  }, TIMEOUT);

  it("recovery list on a freshly prepared patch exits 0 with an empty file list", async () => {
    const s = await setup();
    const { patchId } = await prepareFlow(s);
    const run = runCli(s, ["recovery", "list", "--patch", patchId]);
    expect(run.code).toBe(0);
    expect(parseStdout(run).files).toEqual([]);
  });

  it("check on an unknown patch id exits 20 NOT_FOUND", async () => {
    const s = await setup();
    const run = runCli(s, ["check", "pp_00000000000000000000000000000000", "--json"]);
    expect(run.code).toBe(20);
    expect((parseStdout(run).error as Record<string, unknown>).code).toBe("NOT_FOUND");
  });
});

describe("stale base — clean rebase", () => {
  it("check exits 10, merged candidate is staged, apply refuses, target unchanged", async () => {
    const s = await setup();
    const { patchId } = await prepareFlow(s);
    await writeFile(join(s.workspace, "src", "total.ts"), USER_CLEAN, "utf8");
    const before = await targetHash(s);

    const check = runCli(s, ["check", patchId, "--json"]);
    expect(check.code).toBe(10);
    const out = parseStdout(check);
    expect(out.decision).toBe("STALE_BASE_CLEAN_REBASE");
    expect(out.currentSha256).toBe(sha256Text(USER_CLEAN));
    expect(out.targetUnchanged).toBe(true);
    expect(out.conflicts).toEqual([]);
    expect(out.exitCode).toBe(10);
    expect(await targetHash(s)).toBe(before);

    const dir = await patchDir(s, patchId);
    expect((await readdir(dir)).includes("merged.bin")).toBe(true);
    expect((await readdir(dir)).includes("witness.json")).toBe(true);
    const receipt = JSON.parse(
      await readFile(join(dir, "receipt.json"), "utf8"),
    ) as Record<string, unknown>;
    expect(receipt.decision).toBe("STALE_BASE_CLEAN_REBASE");
    expect(receipt.schema).toBe("patchrace.receipt/1");

    const apply = runCli(s, ["apply", patchId, "--confirm", "--json"]);
    expect(apply.code).toBe(10);
    expect(parseStdout(apply).decision).toBe("STALE_BASE_CLEAN_REBASE");
    expect(await targetHash(s)).toBe(before);
    expect(await readFile(join(s.workspace, "src", "total.ts"), "utf8")).toBe(USER_CLEAN);
  }, TIMEOUT);
});

describe("stale base — conflict", () => {
  it("check exits 11 with one conflict block, inspect renders it, apply refuses, target unchanged", async () => {
    const s = await setup();
    const { patchId } = await prepareFlow(s);
    await writeFile(join(s.workspace, "src", "total.ts"), USER_CONFLICT, "utf8");
    const before = await targetHash(s);

    const check = runCli(s, ["check", patchId, "--json"]);
    expect(check.code).toBe(11);
    const out = parseStdout(check);
    expect(out.decision).toBe("STALE_BASE_CONFLICT");
    expect(out.targetUnchanged).toBe(true);
    const conflicts = out.conflicts as Array<Record<string, unknown>>;
    expect(conflicts.length).toBe(1);
    expect(conflicts[0]?.id).toBe("conflict-1");
    expect(conflicts[0]?.current).toEqual([
      "  return items.reduce((sum, item) => sum + item, 1);",
    ]);
    expect(conflicts[0]?.agent).toEqual([
      "  return items.reduce((sum, item) => sum + Math.max(0, item), 0);",
    ]);
    expect(await targetHash(s)).toBe(before);

    const inspect = runCli(s, ["inspect", patchId, "--html", "report.html"]);
    expect(inspect.code).toBe(11);
    expect(parseStdout(inspect).decision).toBe("STALE_BASE_CONFLICT");
    const html = await readFile(join(s.workspace, "report.html"), "utf8");
    expect(html).toContain("PATCH REJECTED — STALE BASE CONFLICT");
    expect(html).toContain("conflict-1");
    expect(html).not.toContain("http://");
    expect(html).not.toContain("<script");

    const apply = runCli(s, ["apply", patchId, "--confirm", "--json"]);
    expect(apply.code).toBe(11);
    expect(parseStdout(apply).decision).toBe("STALE_BASE_CONFLICT");
    expect(await targetHash(s)).toBe(before);
  }, TIMEOUT);
});

describe("stale witness cleanup (T013-FIX02, review P1-02)", () => {
  /** A PATH containing only a `node` shim, so the CLI runs but `git` is not found. */
  async function noGitEnv(s: Setup): Promise<Record<string, string>> {
    const bin = join(s.root, "nogit-bin");
    await mkdir(bin, { recursive: true });
    await symlink(process.execPath, join(bin, "node"));
    return { PATH: bin };
  }

  it("conflict -> restore base -> check READY -> inspect exits 0 with decision READY", async () => {
    const s = await setup();
    const { patchId } = await prepareFlow(s);

    // Conflict check stages witness.json (review P1-02 repro, first half).
    await writeFile(join(s.workspace, "src", "total.ts"), USER_CONFLICT, "utf8");
    const check1 = runCli(s, ["check", patchId, "--json"]);
    expect(check1.code).toBe(11);
    expect(parseStdout(check1).decision).toBe("STALE_BASE_CONFLICT");
    const dir = await patchDir(s, patchId);
    expect((await readdir(dir)).includes("witness.json")).toBe(true);

    const inspect1 = runCli(s, ["inspect", patchId, "--html", "r1.html"]);
    expect(inspect1.code).toBe(11);
    expect(parseStdout(inspect1).decision).toBe("STALE_BASE_CONFLICT");

    // Human restores the file to base: the next check is READY, and the
    // stale witness must be gone before inspect reads the evidence.
    await writeFile(join(s.workspace, "src", "total.ts"), BASE_TEXT, "utf8");
    const check2 = runCli(s, ["check", patchId, "--json"]);
    expect(check2.code).toBe(0);
    expect(parseStdout(check2).decision).toBe("READY");
    const afterReady = await readdir(dir);
    expect(afterReady.includes("witness.json")).toBe(false);
    expect(afterReady.includes("merged.bin")).toBe(false);
    // The cleanup is narrow: the rest of the patch evidence survives.
    for (const name of ["base.bin", "patch.diff", "proposed.bin", "current.bin", "receipt.json"]) {
      expect(afterReady.includes(name)).toBe(true);
    }
    const receipt = JSON.parse(await readFile(join(dir, "receipt.json"), "utf8")) as Record<
      string,
      unknown
    >;
    expect(receipt.decision).toBe("READY");

    const inspect2 = runCli(s, ["inspect", patchId, "--html", "r2.html"]);
    expect(inspect2.code).toBe(0);
    expect(parseStdout(inspect2).decision).toBe("READY");
    const html = await readFile(join(s.workspace, "r2.html"), "utf8");
    expect(html).toContain("READY — BASE STILL VALID");
    expect(html).not.toContain("STALE_BASE_CONFLICT");
  }, TIMEOUT);

  it("UNSUPPORTED after a conflict clears the stale witness; inspect exits 12", async () => {
    const s = await setup();
    const { patchId } = await prepareFlow(s);

    await writeFile(join(s.workspace, "src", "total.ts"), USER_CONFLICT, "utf8");
    const check1 = runCli(s, ["check", patchId, "--json"]);
    expect(check1.code).toBe(11);
    const dir = await patchDir(s, patchId);
    expect((await readdir(dir)).includes("witness.json")).toBe(true);

    // With git missing, the three-way merge is UNSUPPORTED (fail closed,
    // no candidate, no witness staged) — the stale witness must be
    // deleted so inspect does not trip over it.
    const noGit = await noGitEnv(s);
    const check2 = runCli(s, ["check", patchId, "--json"], undefined, noGit);
    expect(check2.code).toBe(12);
    expect(parseStdout(check2).decision).toBe("UNSUPPORTED");
    expect((await readdir(dir)).includes("witness.json")).toBe(false);

    const inspect = runCli(s, ["inspect", patchId, "--html", "r-unsupported.html"], undefined, noGit);
    expect(inspect.code).toBe(12);
    expect(parseStdout(inspect).decision).toBe("UNSUPPORTED");
    const html = await readFile(join(s.workspace, "r-unsupported.html"), "utf8");
    expect(html).toContain("UNSUPPORTED — REFUSED");
  }, TIMEOUT);

  it("a tampered witness cannot forge a report: inspect re-derives it and reports the true decision", async () => {
    const s = await setup();
    const { patchId } = await prepareFlow(s);

    await writeFile(join(s.workspace, "src", "total.ts"), USER_CONFLICT, "utf8");
    const check = runCli(s, ["check", patchId, "--json"]);
    expect(check.code).toBe(11);
    const dir = await patchDir(s, patchId);
    const witnessPath = join(dir, "witness.json");
    const tampered = JSON.parse(await readFile(witnessPath, "utf8")) as Record<string, unknown>;
    tampered.decision = "READY";
    await writeFile(witnessPath, JSON.stringify(tampered), "utf8");

    // inspect re-runs the check, which re-stages the true witness; the
    // forgery is overwritten, never rendered as a READY report.
    const inspect = runCli(s, ["inspect", patchId, "--html", "r-tampered.html"]);
    expect(inspect.code).toBe(11);
    expect(parseStdout(inspect).decision).toBe("STALE_BASE_CONFLICT");
    const html = await readFile(join(s.workspace, "r-tampered.html"), "utf8");
    expect(html).toContain("PATCH REJECTED — STALE BASE CONFLICT");
    expect(html).not.toContain("READY — BASE STILL VALID");
    const stored = JSON.parse(await readFile(witnessPath, "utf8")) as Record<string, unknown>;
    expect(stored.decision).toBe("STALE_BASE_CONFLICT");
  }, TIMEOUT);
});

describe("--confirm gating", () => {
  it("apply without --confirm exits 20 and changes nothing", async () => {
    const s = await setup();
    const { patchId } = await prepareFlow(s);
    const before = await targetHash(s);
    const run = runCli(s, ["apply", patchId, "--json"]);
    expect(run.code).toBe(20);
    expect((parseStdout(run).error as Record<string, unknown>).code).toBe("CONFIRM_REQUIRED");
    expect(await targetHash(s)).toBe(before);
    expect(await readFile(join(s.workspace, "src", "total.ts"), "utf8")).toBe(BASE_TEXT);
  });

  it("delete without --confirm exits 20 and deletes nothing", async () => {
    const s = await setup();
    const { patchId } = await prepareFlow(s);
    const run = runCli(s, ["delete", patchId]);
    expect(run.code).toBe(20);
    expect((parseStdout(run).error as Record<string, unknown>).code).toBe("CONFIRM_REQUIRED");
    // The patch is still there: recovery list still finds it.
    expect(runCli(s, ["recovery", "list", "--patch", patchId]).code).toBe(0);
  });
});
