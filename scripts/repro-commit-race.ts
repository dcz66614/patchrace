/**
 * repro-commit-race.ts — P037-T006 deterministic race reproduction.
 *
 * Runs the commit provider through the race windows of project book §5.4
 * against real files on the real filesystem, using the real
 * `renameat2(RENAME_EXCHANGE)` helper. Race injection is deterministic
 * (provider test hooks), plus one genuine concurrent race (S7) with no
 * hooks at all.
 *
 * Scenarios:
 *   S1  clean commit -> APPLIED, displaced base in recovery.
 *   S2  external edit before commit -> STAGED_ONLY, target unchanged.
 *   S3  external edit between step-2 record and the exchange ->
 *       displaced != BASE -> rollback -> STAGED_ONLY, both versions kept.
 *   S4  external edit after the exchange, before verification ->
 *       RECOVERY_REQUIRED, the newer version is NOT rolled back.
 *   S5  rollback itself broken (staged file removed) ->
 *       RECOVERY_REQUIRED, displaced version already safe in recovery.
 *   S6  staged peer swapped for an empty directory (T001 T4b) ->
 *       GUARD_REFUSE, no syscall, target unchanged.
 *   S7  five concurrent commits on one target, no hooks -> at most one
 *       APPLIED (which commit wins the verification window is timing-
 *       dependent, so the count is 0 or 1, never 2); BASE + all five
 *       candidates retained across target, recovery dirs, and staged
 *       proposed.bin files; no silent overwrite.
 *
 * Usage: `npm run repro:commit-race` (builds, then runs from dist/).
 * Exit 0 only if every scenario passes; exit 1 otherwise. Writes a
 * human log and a full file-hash manifest under
 * `06_runtime_evidence/t006-commit/run-<timestamp>/`.
 *
 * All fixtures are synthetic (book §8 samples); no real user data, no
 * network.
 */

import { mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { sha256Bytes, sha256Text } from "../src/core/hash.js";
import { PatchStore } from "../src/storage/store.js";
import { LinuxCommitProvider } from "../src/commit/linux.js";
import type { CommitInput, CommitOutcome } from "../src/commit/provider.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const RUN_DIR = join(
  ROOT,
  "06_runtime_evidence",
  "t006-commit",
  `run-${new Date().toISOString().replace(/[:.]/g, "-")}`,
);

const BASE =
  "export function total(items: number[]) {\n  return items.reduce((sum, item) => sum + item, 0);\n}\n";
const PROPOSED =
  "export function total(items: number[]) {\n  return items.reduce((sum, item) => sum + Math.max(0, item), 0);\n}\n";
const USER =
  "export function total(items: number[], includeNegative = true) {\n  return items.reduce((sum, item) => sum + item, 0);\n}\n";

const BASE_SHA = sha256Text(BASE);
const PROPOSED_SHA = sha256Text(PROPOSED);
const USER_SHA = sha256Text(USER);

interface ScenarioResult {
  id: string;
  name: string;
  pass: boolean;
  outcome?: { status: string; code: string };
  detail: string;
}

interface FileHashEntry {
  scenario: string;
  path: string;
  sha256: string;
  bytes: number;
}

const results: ScenarioResult[] = [];
const manifest: FileHashEntry[] = [];
let logLines: string[] = [];

function log(msg: string): void {
  logLines.push(msg);
  console.log(msg);
}

function short(hash: string): string {
  return `${hash.slice(0, 16)}…`;
}

function check(id: string, name: string, pass: boolean, detail: string, outcome?: CommitOutcome): void {
  results.push({
    id,
    name,
    pass,
    detail,
    ...(outcome !== undefined ? { outcome: { status: outcome.status, code: outcome.code } } : {}),
  });
  log(`[${pass ? "PASS" : "FAIL"}] ${id} ${name} — ${detail}`);
  if (outcome !== undefined) {
    log(`       status=${outcome.status} code=${outcome.code} target=${short(outcome.targetSha256)}${outcome.displacedSha256 ? ` displaced=${short(outcome.displacedSha256)}` : ""}`);
  }
}

interface CaseDir {
  dir: string;
  workspace: string;
  state: string;
  target: string;
  store: PatchStore;
}

async function makeCase(name: string): Promise<CaseDir> {
  const dir = join(RUN_DIR, name);
  const workspace = join(dir, "ws");
  const state = join(dir, "state");
  await mkdir(workspace, { recursive: true });
  await mkdir(state, { recursive: true });
  const target = join(workspace, "total.ts");
  await writeFile(target, BASE, "utf8");
  const store = await PatchStore.create(workspace, { stateRoot: state });
  return { dir, workspace, state, target, store };
}

function input(c: CaseDir, patchId: string, overrides: Partial<CommitInput> = {}): CommitInput {
  return {
    patchId,
    workspaceRoot: c.workspace,
    targetPath: c.target,
    candidateBytes: Buffer.from(PROPOSED, "utf8"),
    expectedBaseSha256: BASE_SHA,
    explicitApproval: true,
    store: c.store,
    ...overrides,
  };
}

async function hashFile(path: string): Promise<string> {
  return sha256Bytes(await readFile(path));
}

/** Record every file under a case dir (target + store artefacts) in the manifest. */
async function recordCaseFiles(scenario: string, c: CaseDir): Promise<void> {
  const walk = async (dir: string, prefix: string): Promise<void> => {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const path = join(dir, entry.name);
      const rel = `${prefix}${entry.name}`;
      if (entry.isDirectory()) {
        await walk(path, `${rel}/`);
      } else if (entry.isFile()) {
        const bytes = await readFile(path);
        manifest.push({ scenario, path: rel, sha256: sha256Bytes(bytes), bytes: bytes.length });
      }
    }
  };
  await walk(c.dir, "");
}

async function scenarioS1(): Promise<void> {
  const c = await makeCase("s1-clean");
  const outcome = await new LinuxCommitProvider().commit(input(c, "patch-s1"));
  const targetOk = (await readFile(c.target, "utf8")) === PROPOSED;
  const rec = await c.store.listRecovery("patch-s1");
  const recOk =
    rec.length === 1 &&
    (await readFile(join(c.store.recoveryDir("patch-s1"), rec[0] as string), "utf8")) === BASE;
  await recordCaseFiles("S1", c);
  check(
    "S1",
    "clean commit applies",
    outcome.status === "APPLIED" && outcome.code === "OK" && targetOk && recOk,
    `target==PROPOSED, recovery holds BASE (${rec.join(",")})`,
    outcome,
  );
}

async function scenarioS2(): Promise<void> {
  const c = await makeCase("s2-pre-commit-edit");
  await writeFile(c.target, USER, "utf8");
  const outcome = await new LinuxCommitProvider().commit(input(c, "patch-s2"));
  const targetOk = (await readFile(c.target, "utf8")) === USER;
  await recordCaseFiles("S2", c);
  check(
    "S2",
    "pre-commit external edit refused, target unchanged",
    outcome.status === "STAGED_ONLY" &&
      outcome.code === "STALE_BASE_PRECHECK" &&
      targetOk &&
      outcome.receipt.targetUnchanged === true,
    `target still holds the user version (${short(USER_SHA)})`,
    outcome,
  );
}

async function scenarioS3(): Promise<void> {
  const c = await makeCase("s3-exchange-window-edit");
  const outcome = await new LinuxCommitProvider().commit(
    input(c, "patch-s3", {
      hooks: {
        beforeExchange: async (ctx) => {
          await writeFile(ctx.targetPath, USER, "utf8");
        },
      },
    }),
  );
  const targetOk = (await readFile(c.target, "utf8")) === USER;
  const rec = await c.store.listRecovery("patch-s3");
  const recHashes = new Set<string>();
  for (const name of rec) recHashes.add(await hashFile(join(c.store.recoveryDir("patch-s3"), name)));
  await recordCaseFiles("S3", c);
  check(
    "S3",
    "exchange-window edit rolls back, both versions retained",
    outcome.status === "STAGED_ONLY" &&
      outcome.code === "STALE_BASE_ROLLBACK" &&
      outcome.displacedSha256 === USER_SHA &&
      targetOk &&
      recHashes.has(USER_SHA) &&
      recHashes.has(PROPOSED_SHA),
    `target restored to USER, recovery holds USER + PROPOSED`,
    outcome,
  );
}

async function scenarioS4(): Promise<void> {
  const c = await makeCase("s4-post-exchange-edit");
  const outcome = await new LinuxCommitProvider().commit(
    input(c, "patch-s4", {
      hooks: {
        afterExchange: async (ctx) => {
          await writeFile(ctx.targetPath, USER, "utf8");
        },
      },
    }),
  );
  const targetOk = (await readFile(c.target, "utf8")) === USER;
  const rec = await c.store.listRecovery("patch-s4");
  const recOk =
    rec.length === 1 &&
    (await readFile(join(c.store.recoveryDir("patch-s4"), rec[0] as string), "utf8")) === BASE;
  const stagedOk =
    outcome.stagedPath !== undefined &&
    existsSync(outcome.stagedPath) &&
    (await readFile(outcome.stagedPath, "utf8")) === BASE;
  await recordCaseFiles("S4", c);
  check(
    "S4",
    "post-exchange edit -> RECOVERY_REQUIRED, newer version not rolled back",
    outcome.status === "RECOVERY_REQUIRED" &&
      outcome.code === "POST_COMMIT_MISMATCH" &&
      targetOk &&
      recOk &&
      stagedOk,
    `target keeps USER, recovery + staged file hold BASE`,
    outcome,
  );
}

async function scenarioS5(): Promise<void> {
  const c = await makeCase("s5-rollback-failure");
  const outcome = await new LinuxCommitProvider().commit(
    input(c, "patch-s5", {
      hooks: {
        beforeExchange: async (ctx) => {
          await writeFile(ctx.targetPath, USER, "utf8");
        },
        beforeRollback: async (ctx) => {
          await rm(ctx.stagedPath, { force: true });
        },
      },
    }),
  );
  const targetOk = (await readFile(c.target, "utf8")) === PROPOSED;
  const rec = await c.store.listRecovery("patch-s5");
  const recOk =
    rec.length === 1 &&
    (await readFile(join(c.store.recoveryDir("patch-s5"), rec[0] as string), "utf8")) === USER;
  const rollbacks = outcome.steps.filter((st) => st.name === "rollback");
  await recordCaseFiles("S5", c);
  check(
    "S5",
    "rollback failure -> RECOVERY_REQUIRED, displaced version safe in recovery",
    outcome.status === "RECOVERY_REQUIRED" &&
      outcome.code === "ROLLBACK_FAILED" &&
      targetOk &&
      recOk &&
      rollbacks.length === 1 &&
      rollbacks[0]?.ok === false,
    `target holds PROPOSED, recovery holds USER, exactly one rollback attempt`,
    outcome,
  );
}

async function scenarioS6(): Promise<void> {
  const c = await makeCase("s6-guard-directory-peer");
  const outcome = await new LinuxCommitProvider().commit(
    input(c, "patch-s6", {
      hooks: {
        beforeExchange: async (ctx) => {
          await rm(ctx.stagedPath, { force: true });
          await mkdir(ctx.stagedPath);
        },
      },
    }),
  );
  const targetOk = (await readFile(c.target, "utf8")) === BASE;
  await recordCaseFiles("S6", c);
  check(
    "S6",
    "staged peer swapped for a directory -> GUARD_REFUSE, no syscall",
    outcome.status === "STAGED_ONLY" && outcome.code === "GUARD_REFUSE" && targetOk,
    `target still BASE; bare renameat2 would have swapped file<->dir (T001 T4b)`,
    outcome,
  );
}

async function scenarioS7(): Promise<void> {
  const c = await makeCase("s7-concurrent-race");
  const provider = new LinuxCommitProvider();
  const candidates = [1, 2, 3, 4, 5].map(
    (n) =>
      `export function total(items: number[]) {\n  return items.reduce((sum, item) => sum + ${n}, 0);\n}\n`,
  );
  const candidateShas = candidates.map((text) => sha256Text(text));
  for (let i = 0; i < candidates.length; i++) {
    await c.store.saveProposed(`patch-c${i}`, Buffer.from(candidates[i] as string, "utf8"));
  }
  const outcomes = await Promise.all(
    candidates.map((text, i) =>
      provider.commit({
        patchId: `patch-c${i}`,
        workspaceRoot: c.workspace,
        targetPath: c.target,
        candidateBytes: Buffer.from(text, "utf8"),
        expectedBaseSha256: BASE_SHA,
        explicitApproval: true,
        store: c.store,
      }),
    ),
  );
  const applied = outcomes.filter((o) => o.status === "APPLIED");
  const stagedOnly = outcomes.filter((o) => o.status === "STAGED_ONLY");
  const recoveryRequired = outcomes.filter((o) => o.status === "RECOVERY_REQUIRED");
  const retained = new Set<string>();
  retained.add(await hashFile(c.target));
  for (let i = 0; i < candidates.length; i++) {
    const names = await c.store.listRecovery(`patch-c${i}`);
    for (const name of names) retained.add(await hashFile(join(c.store.recoveryDir(`patch-c${i}`), name)));
    retained.add(sha256Bytes(await c.store.readPatchFile(`patch-c${i}`, "proposed.bin")));
  }
  const allRetained = [BASE_SHA, ...candidateShas].every((h) => retained.has(h));
  const targetIsCandidate = candidateShas.includes(await hashFile(c.target));
  await recordCaseFiles("S7", c);
  check(
    "S7",
    "five concurrent commits: at most one APPLIED, zero versions lost",
    applied.length <= 1 &&
      applied.length + stagedOnly.length + recoveryRequired.length === candidates.length &&
      stagedOnly.every((o) => /STALE_BASE_PRECHECK|STALE_BASE_ROLLBACK/.test(o.code)) &&
      recoveryRequired.every((o) => o.code === "POST_COMMIT_MISMATCH") &&
      targetIsCandidate &&
      allRetained,
    `applied=${applied.length} staged-only=${stagedOnly.length} recovery-required=${recoveryRequired.length} retained=${retained.size}/6 versions`,
  );
  outcomes.forEach((o, i) => {
    log(`       patch-c${i}: status=${o.status} code=${o.code}`);
  });
}

async function main(): Promise<number> {
  logLines = [];
  await mkdir(RUN_DIR, { recursive: true });
  log("P037-T006 repro-commit-race — deterministic race reproduction (real renameat2 helper)");
  log(`run dir: ${RUN_DIR}`);
  log(`BASE=${short(BASE_SHA)} PROPOSED=${short(PROPOSED_SHA)} USER=${short(USER_SHA)}`);
  await scenarioS1();
  await scenarioS2();
  await scenarioS3();
  await scenarioS4();
  await scenarioS5();
  await scenarioS6();
  await scenarioS7();

  const passed = results.filter((r) => r.pass).length;
  const failed = results.filter((r) => !r.pass);
  log(`\nREPRO_RESULT: ${failed.length === 0 ? "PASS" : "FAIL"} (${passed}/${results.length} scenarios passed)`);
  if (failed.length > 0) {
    for (const f of failed) log(`  FAILED: ${f.id} ${f.name} — ${f.detail}`);
  }

  const manifestPath = join(RUN_DIR, "hash-manifest.json");
  await writeFile(
    manifestPath,
    `${JSON.stringify({ generatedAt: new Date().toISOString(), baseSha256: BASE_SHA, proposedSha256: PROPOSED_SHA, userSha256: USER_SHA, results, files: manifest }, null, 2)}\n`,
    "utf8",
  );
  const logPath = join(RUN_DIR, "repro-commit-race.log");
  log(`manifest: ${manifestPath}`);
  log(`log: ${logPath}`);
  await writeFile(logPath, `${logLines.join("\n")}\n`, "utf8");
  return failed.length === 0 ? 0 : 1;
}

process.exitCode = await main();
