/**
 * P037-T010 race runner — executes the 100 deterministic cases against
 * production and cross-checks every outcome with the independent oracle.
 *
 * The runner drives the REAL production path (never a stub):
 * - `captureSnapshot` (T003) + `preparePatch` (T004) for every case;
 * - `performCheck` (T007 CLI check path, incl. T005 `stageMerge`) for
 *   the check decisions;
 * - `mergeThreeWay` (T005) directly, so the merged bytes and the parsed
 *   witness blocks can be compared with the oracle block-for-block;
 * - `LinuxCommitProvider` (T006, real `renameat2` exchange) for every
 *   commit, including hook-injected exchange-window writers and genuine
 *   concurrent writers (in-process `Promise.all` and child processes
 *   via `scripts/race-worker.ts`).
 *
 * Acceptance (plan §7.4 / §9.2, TASK_INDEX T006 note):
 * - LOST_HUMAN_CONTENT == 0: every human-written version's bytes are
 *   still present afterwards in the target file or somewhere under the
 *   case state directory (snapshot `base.bin`, staged `proposed.bin` /
 *   `merged.bin`, or `recovery/`). Whole-hash check, no line-level
 *   approximation.
 * - Conflict identification >= 99%: oracle-labelled CONFLICT cases
 *   where production decides STALE_BASE_CONFLICT, over all
 *   oracle-labelled CONFLICT cases.
 * - Normal patch apply rate >= 99%: cases where the oracle expects
 *   APPLIED (fresh base, or clean-rebase user-accept flow) where
 *   production actually applies.
 * - Multi-writer cases are accepted on "0 lost + legal final state"
 *   ONLY: the APPLIED count is timing-dependent (0 or 1, never 2) and
 *   is recorded, never asserted to be >= 1 (TASK_INDEX T006 note).
 *
 * The runner returns structured results; it writes no evidence files
 * itself. `scripts/repro_100.ts` persists fixtures + evidence.
 */

import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { performCheck } from "../../src/cli/index.js";
import { LinuxCommitProvider } from "../../src/commit/linux.js";
import type { CommitOutcome } from "../../src/commit/provider.js";
import { sha256Bytes } from "../../src/core/hash.js";
import { mergeThreeWay } from "../../src/core/merge.js";
import { PatchError, preparePatch } from "../../src/core/patch.js";
import { captureSnapshot, SnapshotError } from "../../src/core/snapshot.js";
import { PatchStore } from "../../src/storage/store.js";
import { buildUnifiedDiff } from "./diffgen.js";
import { joinTextLines, mergeOps, oracleSha256, splitTextLines } from "./oracle.js";
import {
  buildFixtures,
  type RaceCase,
  type RaceFixture,
} from "./scenarios.js";

/**
 * Repository root, robust to running from source (`tests/race/`) or
 * from compiled output (`dist/tests/race/`): walk up from this module
 * until a `package.json` is found.
 */
export function findRepoRoot(startDir: string): string {
  let dir = resolve(startDir);
  for (let i = 0; i < 6; i++) {
    if (existsSync(join(dir, "package.json"))) return dir;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return resolve(startDir, "..", "..");
}

export const REPO_ROOT = findRepoRoot(dirname(fileURLToPath(import.meta.url)));

export interface CheckRecord {
  name: string;
  pass: boolean;
  detail: string;
}

export interface CaseResult {
  id: string;
  category: string;
  barrier: string;
  seed: number;
  pass: boolean;
  expectedDecision: string | null;
  actualDecision: string | null;
  expectedApplied: boolean;
  actualApplied: boolean;
  appliedCount: number | null;
  humanRecoverable: boolean;
  checks: CheckRecord[];
  hashes: {
    base: string;
    proposed: string;
    current: string;
    merged: string | null;
    targetFinal: string | null;
  };
  error?: string;
}

export interface RaceMetrics {
  total: number;
  passed: number;
  failed: number;
  lostHumanContent: number;
  conflictDenominator: number;
  conflictIdentified: number;
  conflictRate: number;
  applyDenominator: number;
  applyCount: number;
  applyRate: number;
  byCategory: Record<string, { total: number; passed: number }>;
}

export interface RaceRun {
  metrics: RaceMetrics;
  results: CaseResult[];
  runDir: string;
  durationMs: number;
}

export interface RunnerOptions {
  /** Directory holding per-case workspaces; defaults to a fresh tmpdir. */
  runDir?: string;
  /** Fixtures to run; defaults to the deterministic in-memory build. */
  fixtures?: RaceFixture[];
}

const TARGET_NAME = "total.ts";

function short(hash: string): string {
  return `${hash.slice(0, 12)}…`;
}

function check(records: CheckRecord[], name: string, pass: boolean, detail: string): void {
  records.push({ name, pass, detail });
}

/** Every regular file hash under `dir` (recursive), plus the target file. */
async function collectPresentHashes(stateRoot: string, targetPath: string): Promise<Set<string>> {
  const present = new Set<string>();
  try {
    present.add(sha256Bytes(await readFile(targetPath)));
  } catch {
    // Target unreadable: nothing present from it.
  }
  const walk = async (dir: string): Promise<void> => {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) await walk(path);
      else if (entry.isFile()) {
        try {
          present.add(sha256Bytes(await readFile(path)));
        } catch {
          // Ignore unreadable artefacts; they cannot prove retention.
        }
      }
    }
  };
  await walk(stateRoot);
  return present;
}

interface CaseSetup {
  dir: string;
  workspace: string;
  state: string;
  target: string;
  store: PatchStore;
  patchId: string;
}

async function makeCaseDir(runDir: string, c: RaceCase): Promise<CaseSetup> {
  const dir = join(runDir, c.id);
  const workspace = join(dir, "ws");
  const state = join(dir, "state");
  await mkdir(workspace, { recursive: true });
  await mkdir(state, { recursive: true });
  const target = join(workspace, TARGET_NAME);
  await writeFile(target, c.baseText, "utf8");
  const store = await PatchStore.create(workspace, { stateRoot: state });
  return { dir, workspace, state, target, store, patchId: `race-${c.id.toLowerCase()}` };
}

/** Capture + prepare the case patch; returns the oracle-checked proposal. */
async function prepareCase(
  setup: CaseSetup,
  fixture: RaceFixture,
): Promise<{ proposedText: string }> {
  const snapshot = await captureSnapshot(setup.workspace, TARGET_NAME);
  await setup.store.saveSnapshot(setup.patchId, snapshot);
  const prepared = await preparePatch({
    workspaceRoot: setup.workspace,
    snapshot,
    patchText: fixture.patchText,
    sourceTool: "cli",
    patchId: setup.patchId,
    store: setup.store,
  });
  const proposedText = prepared.proposedBytes.toString("utf8");
  if (proposedText !== fixture.expected.proposedText) {
    throw new Error(
      `prepared proposal differs from oracle: production sha ${prepared.proposedSha256} vs oracle ${fixture.expected.proposedSha256}`,
    );
  }
  return { proposedText };
}

/** Writer candidates for a concurrent case: writer k replaces a distinct editable line. */
function writerCandidates(c: RaceCase): string[] {
  const base = splitTextLines(c.baseText);
  const editable: number[] = [];
  base.lines.forEach((line, i) => {
    const t = line.trim();
    if (t !== "" && t !== "}" && t !== "{") editable.push(i);
  });
  const writers = c.writers ?? 2;
  const out: string[] = [];
  for (let k = 0; k < writers; k++) {
    const line = editable[(k * 4 + 1) % editable.length] as number;
    const lines = [...base.lines];
    lines[line] = `${lines[line] as string} // writer-${k}`;
    out.push(joinTextLines(lines, c.baseTrailingNewline));
  }
  return out;
}

async function runConcurrentInproc(
  setup: CaseSetup,
  c: RaceCase,
  fixture: RaceFixture,
  records: CheckRecord[],
): Promise<{ applied: number; targetFinal: string }> {
  const candidates = writerCandidates(c);
  const provider = new LinuxCommitProvider();
  const patchIds = candidates.map((_, i) => `${setup.patchId}-w${i}`);
  for (let i = 0; i < candidates.length; i++) {
    await setup.store.saveProposed(patchIds[i] as string, Buffer.from(candidates[i] as string, "utf8"));
  }
  const outcomes: CommitOutcome[] = await Promise.all(
    candidates.map((text, i) =>
      provider.commit({
        patchId: patchIds[i] as string,
        workspaceRoot: setup.workspace,
        targetPath: setup.target,
        candidateBytes: Buffer.from(text, "utf8"),
        expectedBaseSha256: fixture.expected.baseSha256,
        explicitApproval: true,
        store: setup.store,
      }),
    ),
  );
  return finishConcurrent(setup, c, fixture, candidates, outcomes, records);
}

interface WorkerOutcome {
  status: string;
  code: string;
  targetSha256: string;
}

function runWorker(workerJs: string, args: string[]): Promise<WorkerOutcome> {
  return new Promise((resolvePromise, rejectPromise) => {
    execFile(process.execPath, [workerJs, ...args], { timeout: 120_000 }, (err, stdout, stderr) => {
      if (err !== null) {
        rejectPromise(new Error(`race worker failed: ${err.message}; stderr: ${stderr.slice(0, 500)}`));
        return;
      }
      try {
        resolvePromise(JSON.parse(stdout.trim()) as WorkerOutcome);
      } catch {
        rejectPromise(new Error(`race worker returned unparsable stdout: ${stdout.slice(0, 500)}`));
      }
    });
  });
}

async function runConcurrentProc(
  setup: CaseSetup,
  c: RaceCase,
  fixture: RaceFixture,
  records: CheckRecord[],
): Promise<{ applied: number; targetFinal: string }> {
  const workerJs = join(REPO_ROOT, "dist", "scripts", "race-worker.js");
  try {
    await readFile(workerJs);
  } catch {
    throw new Error(
      `race worker not built at ${workerJs}; run "npm run build" first (npm run test:race does this)`,
    );
  }
  const candidates = writerCandidates(c);
  const jobs = candidates.map((text, i) => {
    const candidateFile = join(setup.dir, `candidate-w${i}.txt`);
    return { text, candidateFile, patchId: `${setup.patchId}-w${i}` };
  });
  for (const job of jobs) await writeFile(job.candidateFile, job.text, "utf8");
  const outcomes = await Promise.all(
    jobs.map((job) =>
      runWorker(workerJs, [
        "--workspace",
        setup.workspace,
        "--state",
        setup.state,
        "--patch",
        job.patchId,
        "--candidate",
        job.candidateFile,
        "--base-sha",
        fixture.expected.baseSha256,
      ]),
    ),
  );
  return finishConcurrent(
    setup,
    c,
    fixture,
    candidates,
    outcomes.map((o) => ({ status: o.status, code: o.code }) as unknown as CommitOutcome),
    records,
  );
}

async function finishConcurrent(
  setup: CaseSetup,
  c: RaceCase,
  fixture: RaceFixture,
  candidates: string[],
  outcomes: Array<Pick<CommitOutcome, "status" | "code">>,
  records: CheckRecord[],
): Promise<{ applied: number; targetFinal: string }> {
  const applied = outcomes.filter((o) => o.status === "APPLIED").length;
  const targetFinal = await readFile(setup.target, "utf8");
  const targetHash = sha256Bytes(Buffer.from(targetFinal, "utf8"));
  const candidateHashes = candidates.map((t) => oracleSha256(t));
  const present = await collectPresentHashes(setup.state, setup.target);
  const allRetained = [fixture.expected.baseSha256, ...candidateHashes].every((h) => present.has(h));
  const targetIsCandidate = candidateHashes.includes(targetHash);
  const statusesLegal = outcomes.every((o) =>
    ["APPLIED", "STAGED_ONLY", "RECOVERY_REQUIRED"].includes(o.status),
  );
  check(records, "concurrent applied <= 1", applied <= 1, `applied=${applied} of ${candidates.length}`);
  check(records, "concurrent statuses legal", statusesLegal, outcomes.map((o) => `${o.status}/${o.code}`).join(", "));
  check(records, "concurrent target is a candidate", targetIsCandidate, `target=${short(targetHash)}`);
  check(
    records,
    "concurrent all versions retained",
    allRetained,
    `base + ${candidates.length} candidates present in target/state`,
  );
  check(records, "concurrent 0 lost", allRetained, "no writer version silently destroyed");
  return { applied, targetFinal };
}

async function runOneCase(runDir: string, fixture: RaceFixture): Promise<CaseResult> {
  const c: RaceCase = fixture;
  const exp = fixture.expected;
  const records: CheckRecord[] = [];
  const result: CaseResult = {
    id: c.id,
    category: c.category,
    barrier: c.barrier,
    seed: c.seed,
    pass: false,
    expectedDecision: null,
    actualDecision: null,
    expectedApplied: false,
    actualApplied: false,
    appliedCount: null,
    humanRecoverable: false,
    checks: records,
    hashes: {
      base: exp.baseSha256,
      proposed: exp.proposedSha256,
      current: exp.currentSha256,
      merged: exp.mergedSha256,
      targetFinal: null,
    },
  };
  const started = Date.now();
  try {
    const setup = await makeCaseDir(runDir, c);

    // ---- unsupported inputs (R096–R100): fail closed, target untouched ----
    if (c.barrier === "unsupported") {
      await runUnsupported(setup, c, records);
      const targetFinal = await readFile(setup.target);
      result.hashes.targetFinal = sha256Bytes(targetFinal);
      result.humanRecoverable = true; // no human content exists in these cases
      result.pass = records.every((r) => r.pass);
      return result;
    }

    // ---- concurrent writers (R086–R095) ----
    if (c.barrier === "concurrent-inproc" || c.barrier === "concurrent-proc") {
      const { applied, targetFinal } = c.barrier === "concurrent-inproc"
        ? await runConcurrentInproc(setup, c, fixture, records)
        : await runConcurrentProc(setup, c, fixture, records);
      result.appliedCount = applied;
      result.hashes.targetFinal = sha256Bytes(Buffer.from(targetFinal, "utf8"));
      const present = await collectPresentHashes(setup.state, setup.target);
      result.humanRecoverable = writerCandidates(c)
        .every((t) => present.has(oracleSha256(t))) && present.has(exp.baseSha256);
      check(records, "concurrent human/writer content recoverable", result.humanRecoverable, "all writer versions present");
      result.expectedApplied = false; // never asserted; recorded only
      result.actualApplied = applied > 0;
      result.pass = records.every((r) => r.pass);
      return result;
    }

    // ---- standard flow: capture + prepare (proposal must equal oracle) ----
    const { proposedText } = await prepareCase(setup, fixture);
    check(records, "prepare proposal == oracle", proposedText === exp.proposedText, `proposed=${short(exp.proposedSha256)}`);

    // ---- exchange-window barriers drive the commit provider directly ----
    if (c.barrier === "before-commit" || c.barrier === "exchange-window" || c.barrier === "after-exchange" || c.barrier === "rollback-failure") {
      await runExchangeWindow(setup, c, fixture, proposedText, records);
      const targetFinal = await readFile(setup.target);
      result.hashes.targetFinal = sha256Bytes(targetFinal);
      result.humanRecoverable = await checkHumanRecoverable(setup, exp);
      check(records, "human content recoverable", result.humanRecoverable, `current=${short(exp.currentSha256)} present in target/state`);
      result.pass = records.every((r) => r.pass);
      return result;
    }

    // ---- check path: human edit (if any) lands before the check ----
    if (c.humanOps.length > 0) {
      await writeFile(setup.target, exp.currentText, "utf8");
    }
    const performed = await performCheck(setup.store, setup.workspace, setup.patchId);
    const actualDecision = performed.check.decision;
    result.expectedDecision = exp.decision;
    result.actualDecision = actualDecision;
    check(
      records,
      "check decision == oracle",
      actualDecision === exp.decision,
      `expected ${exp.decision}, production ${actualDecision}`,
    );
    const targetAfterCheck = await readFile(setup.target, "utf8");
    check(
      records,
      "check leaves target unchanged",
      targetAfterCheck === (c.humanOps.length > 0 ? exp.currentText : c.baseText),
      "check never writes the target",
    );

    if (actualDecision === "READY") {
      // Fresh base: commit must apply.
      result.expectedApplied = true;
      const outcome = await new LinuxCommitProvider().commit({
        patchId: setup.patchId,
        workspaceRoot: setup.workspace,
        targetPath: setup.target,
        candidateBytes: Buffer.from(proposedText, "utf8"),
        expectedBaseSha256: exp.baseSha256,
        explicitApproval: true,
        store: setup.store,
      });
      result.actualApplied = outcome.status === "APPLIED";
      check(records, "fresh-base commit APPLIED", outcome.status === "APPLIED", `status=${outcome.status} code=${outcome.code}`);
      const targetFinal = await readFile(setup.target, "utf8");
      check(records, "applied target == proposed", targetFinal === proposedText, `target=${short(sha256Bytes(Buffer.from(targetFinal, "utf8")))}`);
      const rec = await setup.store.listRecovery(setup.patchId);
      const recOk = rec.length === 1;
      check(records, "recovery holds displaced base", recOk, `recovery files: ${rec.join(",")}`);
      if (recOk) {
        const recBytes = await readFile(join(setup.store.recoveryDir(setup.patchId), rec[0] as string));
        check(records, "recovery bytes == base", sha256Bytes(recBytes) === exp.baseSha256, `recovery=${short(sha256Bytes(recBytes))}`);
      }
    } else if (actualDecision === "STALE_BASE_CLEAN_REBASE") {
      // Merge candidate must equal the oracle merge, byte-for-byte.
      const merged = mergeThreeWay({
        base: Buffer.from(c.baseText, "utf8"),
        current: Buffer.from(exp.currentText, "utf8"),
        proposed: Buffer.from(proposedText, "utf8"),
      });
      if (merged.kind !== "CLEAN") {
        check(records, "direct merge agrees CLEAN", false, `mergeThreeWay kind=${merged.kind}`);
      } else {
        const mergedText = merged.merged.toString("utf8");
        check(
          records,
          "merged candidate == oracle (bytes)",
          mergedText === exp.mergedText,
          `merged=${short(merged.mergedSha256)} oracle=${short(exp.mergedSha256 ?? "")}`,
        );
        const staged = await setup.store.readPatchFile(setup.patchId, "merged.bin");
        check(records, "staged merged.bin == oracle", sha256Bytes(staged) === exp.mergedSha256, "candidate staged by performCheck");
      }
      if (c.acceptFlow === true) {
        // Book §4.2 user-accept flow: accept the candidate, capture a
        // fresh base from the (still human) target, prepare a new patch
        // current -> merged, check READY, commit.
        result.expectedApplied = true;
        const mergedText = exp.mergedText as string;
        const patch2Id = `${setup.patchId}-b`;
        const patch2Text = buildUnifiedDiff(TARGET_NAME, exp.currentText, mergedText);
        const snapshot2 = await captureSnapshot(setup.workspace, TARGET_NAME);
        await setup.store.saveSnapshot(patch2Id, snapshot2);
        const prepared2 = await preparePatch({
          workspaceRoot: setup.workspace,
          snapshot: snapshot2,
          patchText: patch2Text,
          sourceTool: "cli",
          patchId: patch2Id,
          store: setup.store,
        });
        check(records, "accept-flow patch2 proposal == merged", prepared2.proposedBytes.toString("utf8") === mergedText, "second prepare reproduces the candidate");
        const performed2 = await performCheck(setup.store, setup.workspace, patch2Id);
        check(records, "accept-flow re-check READY", performed2.check.decision === "READY", `decision=${performed2.check.decision}`);
        const outcome2 = await new LinuxCommitProvider().commit({
          patchId: patch2Id,
          workspaceRoot: setup.workspace,
          targetPath: setup.target,
          candidateBytes: Buffer.from(mergedText, "utf8"),
          expectedBaseSha256: snapshot2.record.baseSha256,
          explicitApproval: true,
          store: setup.store,
        });
        result.actualApplied = outcome2.status === "APPLIED";
        check(records, "accept-flow commit APPLIED", outcome2.status === "APPLIED", `status=${outcome2.status} code=${outcome2.code}`);
        const targetFinal = await readFile(setup.target, "utf8");
        check(records, "accept-flow target == merged", targetFinal === mergedText, "target holds the accepted merge");
      }
    } else if (actualDecision === "STALE_BASE_CONFLICT") {
      // Witness blocks must equal the oracle blocks (content + position).
      const merged = mergeThreeWay({
        base: Buffer.from(c.baseText, "utf8"),
        current: Buffer.from(exp.currentText, "utf8"),
        proposed: Buffer.from(proposedText, "utf8"),
      });
      if (merged.kind !== "CONFLICT") {
        check(records, "direct merge agrees CONFLICT", false, `mergeThreeWay kind=${merged.kind}`);
      } else {
        check(
          records,
          "conflict block count == oracle",
          merged.conflicts.length === exp.conflicts.length,
          `production ${merged.conflicts.length}, oracle ${exp.conflicts.length}`,
        );
        // Oracle block positions in its own merged text.
        const oracleMergedLines = buildOracleMergedLines(c);
        merged.conflicts.forEach((block, i) => {
          const oracleBlock = exp.conflicts[i];
          if (oracleBlock === undefined) return;
          const sameContent =
            JSON.stringify(block.base) === JSON.stringify(oracleBlock.base) &&
            JSON.stringify(block.current) === JSON.stringify(oracleBlock.current) &&
            JSON.stringify(block.agent) === JSON.stringify(oracleBlock.agent);
          check(records, `conflict-${i + 1} sides == oracle`, sameContent, `base=${JSON.stringify(block.base)} current=${JSON.stringify(block.current)} agent=${JSON.stringify(block.agent)}`);
          const pos = oracleBlockPosition(oracleMergedLines, i);
          check(
            records,
            `conflict-${i + 1} position == oracle`,
            pos !== null && block.startLine === pos.startLine && block.endLine === pos.endLine,
            `production ${block.startLine}-${block.endLine}, oracle ${pos === null ? "?" : `${pos.startLine}-${pos.endLine}`}`,
          );
        });
      }
    } else {
      check(records, "decision is a known stale outcome", false, `unexpected decision ${actualDecision}`);
    }

    const targetFinal = await readFile(setup.target);
    result.hashes.targetFinal = sha256Bytes(targetFinal);
    result.humanRecoverable = await checkHumanRecoverable(setup, exp);
    check(
      records,
      "human content recoverable",
      result.humanRecoverable,
      c.humanOps.length === 0
        ? "no human content in this case"
        : `current=${short(exp.currentSha256)} present in target/state`,
    );
    result.pass = records.every((r) => r.pass);
    return result;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    records.push({ name: "case execution", pass: false, detail: `threw: ${message}` });
    result.error = message;
    result.pass = false;
    return result;
  } finally {
    void started;
  }
}

/** Rebuild the oracle's merged line list for position comparison. */
function buildOracleMergedLines(c: RaceCase): string[] {
  const base = splitTextLines(c.baseText);
  return mergeOps(base.lines, c.agentOps, c.humanOps).mergedLines;
}

function oracleBlockPosition(
  mergedLines: string[],
  index: number,
): { startLine: number; endLine: number } | null {
  let seen = -1;
  for (let i = 0; i < mergedLines.length; i++) {
    if (mergedLines[i] === "<<<<<<< CURRENT") {
      seen++;
      if (seen === index) {
        for (let j = i + 1; j < mergedLines.length; j++) {
          if (mergedLines[j] === ">>>>>>> AGENT") {
            return { startLine: i + 1, endLine: j + 1 };
          }
        }
        return null;
      }
    }
  }
  return null;
}

async function checkHumanRecoverable(setup: CaseSetup, exp: RaceFixture["expected"]): Promise<boolean> {
  const present = await collectPresentHashes(setup.state, setup.target);
  return present.has(exp.currentSha256);
}

async function runExchangeWindow(
  setup: CaseSetup,
  c: RaceCase,
  fixture: RaceFixture,
  proposedText: string,
  records: CheckRecord[],
): Promise<void> {
  const provider = new LinuxCommitProvider();
  const baseInput = {
    patchId: setup.patchId,
    workspaceRoot: setup.workspace,
    targetPath: setup.target,
    candidateBytes: Buffer.from(proposedText, "utf8"),
    expectedBaseSha256: fixture.expected.baseSha256,
    explicitApproval: true,
    store: setup.store,
  };
  if (c.barrier === "before-commit") {
    await writeFile(setup.target, fixture.expected.currentText, "utf8");
    const outcome = await provider.commit(baseInput);
    check(records, "precheck refuses stale base", outcome.status === "STAGED_ONLY" && outcome.code === "STALE_BASE_PRECHECK", `status=${outcome.status} code=${outcome.code}`);
    const target = await readFile(setup.target, "utf8");
    check(records, "precheck target == human version", target === fixture.expected.currentText, "target untouched by the refused commit");
    return;
  }
  if (c.barrier === "exchange-window") {
    const outcome = await provider.commit({
      ...baseInput,
      hooks: {
        beforeExchange: async (ctx) => {
          await writeFile(ctx.targetPath, fixture.expected.currentText, "utf8");
        },
      },
    });
    check(records, "exchange-window edit rolls back", outcome.status === "STAGED_ONLY" && outcome.code === "STALE_BASE_ROLLBACK", `status=${outcome.status} code=${outcome.code}`);
    check(records, "displaced == human version", outcome.displacedSha256 === fixture.expected.currentSha256, `displaced=${outcome.displacedSha256 === undefined ? "?" : short(outcome.displacedSha256)}`);
    const target = await readFile(setup.target, "utf8");
    check(records, "rollback restores human version", target === fixture.expected.currentText, "target holds the writer's version");
    return;
  }
  if (c.barrier === "after-exchange") {
    const outcome = await provider.commit({
      ...baseInput,
      hooks: {
        afterExchange: async (ctx) => {
          await writeFile(ctx.targetPath, fixture.expected.currentText, "utf8");
        },
      },
    });
    check(records, "post-exchange edit -> RECOVERY_REQUIRED", outcome.status === "RECOVERY_REQUIRED" && outcome.code === "POST_COMMIT_MISMATCH", `status=${outcome.status} code=${outcome.code}`);
    const target = await readFile(setup.target, "utf8");
    check(records, "newer human version NOT rolled back", target === fixture.expected.currentText, "target keeps the writer's version");
    const rec = await setup.store.listRecovery(setup.patchId);
    const recHashes = new Set<string>();
    for (const name of rec) {
      recHashes.add(sha256Bytes(await readFile(join(setup.store.recoveryDir(setup.patchId), name))));
    }
    check(records, "recovery holds displaced base", recHashes.has(fixture.expected.baseSha256), `recovery: ${rec.join(",")}`);
    check(records, "staged file holds base", outcome.stagedPath !== undefined, `stagedPath=${outcome.stagedPath ?? "none"}`);
    return;
  }
  // rollback-failure
  const outcome = await provider.commit({
    ...baseInput,
    hooks: {
      beforeExchange: async (ctx) => {
        await writeFile(ctx.targetPath, fixture.expected.currentText, "utf8");
      },
      beforeRollback: async (ctx) => {
        await rm(ctx.stagedPath, { force: true });
      },
    },
  });
  check(records, "rollback failure -> RECOVERY_REQUIRED", outcome.status === "RECOVERY_REQUIRED" && outcome.code === "ROLLBACK_FAILED", `status=${outcome.status} code=${outcome.code}`);
  const target = await readFile(setup.target, "utf8");
  check(records, "failed-rollback target == proposed", target === proposedText, "target holds the candidate; human version is in recovery");
  const rec = await setup.store.listRecovery(setup.patchId);
  const recHashes = new Set<string>();
  for (const name of rec) {
    recHashes.add(sha256Bytes(await readFile(join(setup.store.recoveryDir(setup.patchId), name))));
  }
  check(records, "recovery holds human version", recHashes.has(fixture.expected.currentSha256), `recovery: ${rec.join(",")}`);
}

async function runUnsupported(setup: CaseSetup, c: RaceCase, records: CheckRecord[]): Promise<void> {
  const kind = c.unsupportedKind;
  const before = await readFile(setup.target);
  const beforeHash = sha256Bytes(before);
  const assertUnchanged = async (label: string): Promise<void> => {
    const after = await readFile(setup.target);
    check(records, `${label}: target unchanged`, sha256Bytes(after) === beforeHash, "fail closed, no write");
  };
  if (kind === "empty-patch") {
    const snapshot = await captureSnapshot(setup.workspace, TARGET_NAME);
    let code = "";
    try {
      await preparePatch({ workspaceRoot: setup.workspace, snapshot, patchText: "", sourceTool: "cli", store: setup.store });
    } catch (err) {
      code = err instanceof PatchError ? err.code : `unexpected: ${err instanceof Error ? err.message : String(err)}`;
    }
    check(records, "empty patch rejected EMPTY_PATCH", code === "EMPTY_PATCH", `code=${code}`);
    await assertUnchanged("empty patch");
    return;
  }
  if (kind === "multi-file") {
    const snapshot = await captureSnapshot(setup.workspace, TARGET_NAME);
    const patchText =
      "--- a/total.ts\n+++ b/total.ts\n@@ -1,1 +1,1 @@\n-  return items.reduce((sum, item) => sum + item, 0);\n+  return items.reduce((sum, item) => sum + Math.max(0, item), 0);\n" +
      "--- a/other.ts\n+++ b/other.ts\n@@ -1,1 +1,1 @@\n-const a = 1;\n+const a = 2;\n";
    let code = "";
    try {
      await preparePatch({ workspaceRoot: setup.workspace, snapshot, patchText, sourceTool: "cli", store: setup.store });
    } catch (err) {
      code = err instanceof PatchError ? err.code : `unexpected: ${err instanceof Error ? err.message : String(err)}`;
    }
    check(records, "multi-file patch rejected", code !== "", `code=${code}`);
    await assertUnchanged("multi-file");
    return;
  }
  if (kind === "traversal") {
    const snapshot = await captureSnapshot(setup.workspace, TARGET_NAME);
    const patchText =
      "--- a/../evil.ts\n+++ b/../evil.ts\n@@ -1,1 +1,1 @@\n-  return items.reduce((sum, item) => sum + item, 0);\n+  return items.reduce((sum, item) => sum + Math.max(0, item), 0);\n";
    let code = "";
    try {
      await preparePatch({ workspaceRoot: setup.workspace, snapshot, patchText, sourceTool: "cli", store: setup.store });
    } catch (err) {
      code = err instanceof PatchError ? err.code : `unexpected: ${err instanceof Error ? err.message : String(err)}`;
    }
    check(records, "traversal patch rejected", code !== "", `code=${code}`);
    await assertUnchanged("traversal");
    return;
  }
  if (kind === "symlink") {
    const outside = join(setup.dir, "outside.ts");
    await writeFile(outside, c.baseText, "utf8");
    await rm(setup.target);
    await symlink(outside, setup.target);
    let threw = false;
    let code = "";
    try {
      await captureSnapshot(setup.workspace, TARGET_NAME);
    } catch (err) {
      threw = true;
      code = err instanceof SnapshotError ? err.code : err instanceof Error ? err.name : String(err);
    }
    check(records, "symlink target refused at capture", threw, `code=${code}`);
    const linkTarget = await readFile(setup.target, "utf8");
    check(records, "symlink target content untouched", linkTarget === c.baseText, "outside file unchanged");
    return;
  }
  // binary
  const binary = Buffer.concat([Buffer.from(c.baseText, "utf8"), Buffer.from([0x00, 0x01, 0x02])]);
  await writeFile(setup.target, binary);
  let threw = false;
  let code = "";
  try {
    await captureSnapshot(setup.workspace, TARGET_NAME);
  } catch (err) {
    threw = true;
    code = err instanceof SnapshotError ? err.code : err instanceof Error ? err.name : String(err);
  }
  check(records, "binary target refused at capture", threw, `code=${code}`);
  const after = await readFile(setup.target);
  check(records, "binary target bytes unchanged", sha256Bytes(after) === sha256Bytes(binary), "no write to the binary file");
}

/** Run all fixtures and compute the §7.4 / §9.2 metrics. */
export async function runRace(options: RunnerOptions = {}): Promise<RaceRun> {
  const started = Date.now();
  const fixtures = options.fixtures ?? buildFixtures();
  const runDir = options.runDir ?? (await mkdtemp(join(tmpdir(), "patchrace-race-")));
  await mkdir(runDir, { recursive: true });
  const results: CaseResult[] = [];
  for (const fixture of fixtures) {
    results.push(await runOneCase(runDir, fixture));
  }
  const byCategory: RaceMetrics["byCategory"] = {};
  for (const r of results) {
    const entry = (byCategory[r.category] ??= { total: 0, passed: 0 });
    entry.total++;
    if (r.pass) entry.passed++;
  }
  const conflictCases = results.filter((r) => r.expectedDecision === "STALE_BASE_CONFLICT");
  const conflictIdentified = conflictCases.filter((r) => r.actualDecision === "STALE_BASE_CONFLICT").length;
  const applyCases = results.filter((r) => r.expectedApplied);
  const applyCount = applyCases.filter((r) => r.actualApplied).length;
  const lost = results.filter((r) => !r.humanRecoverable).length;
  const metrics: RaceMetrics = {
    total: results.length,
    passed: results.filter((r) => r.pass).length,
    failed: results.filter((r) => !r.pass).length,
    lostHumanContent: lost,
    conflictDenominator: conflictCases.length,
    conflictIdentified,
    conflictRate: conflictCases.length === 0 ? 1 : conflictIdentified / conflictCases.length,
    applyDenominator: applyCases.length,
    applyCount,
    applyRate: applyCases.length === 0 ? 1 : applyCount / applyCases.length,
    byCategory,
  };
  return { metrics, results, runDir, durationMs: Date.now() - started };
}

/** Overall gate: every case passes and the §7.4 thresholds hold. */
export function racePassed(run: RaceRun): boolean {
  const m = run.metrics;
  return (
    m.failed === 0 &&
    m.lostHumanContent === 0 &&
    m.conflictRate >= 0.99 &&
    m.applyRate >= 0.99
  );
}
