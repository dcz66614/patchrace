/**
 * repro_100.ts — P037-T010 100-case deterministic race reproduction.
 *
 * Steps:
 * 1. Build the 100 fixtures deterministically (seeded, no wall-clock
 *    in fixture content) and write them to `fixtures/schedules/`
 *    (`R001.json` … `R100.json` plus `INDEX.json`). Re-running
 *    produces byte-identical fixtures; the script verifies this by
 *    hashing the previous files when they exist.
 * 2. Run all 100 cases through the real production path
 *    (`tests/race/runner.ts`) and cross-check every outcome against
 *    the independent oracle.
 * 3. Write the evidence bundle under
 *    `06_runtime_evidence/t010-race/run-<timestamp>/`:
 *    `repro-100.json` (per-case ids, seeds, barriers, expected/actual
 *    decisions, target/recovery hashes, metrics) and `repro-100.log`
 *    (human-readable PASS/FAIL lines).
 *
 * Usage: `npm run repro:100` (builds, then runs from dist/).
 * Exit 0 only if every case passes and the §7.4 gates hold
 * (0 lost, conflict identification >= 99%, normal apply >= 99%).
 * Any failure also leaves a reproducible failure bundle in the run
 * dir; assertions are never relaxed.
 *
 * All fixtures are synthetic; no real user data, no network, no LLM.
 */

import { execSync } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { racePassed, findRepoRoot, runRace } from "../tests/race/runner.js";
import { buildFixtures } from "../tests/race/scenarios.js";

const ROOT = findRepoRoot(dirname(fileURLToPath(import.meta.url)));
const RUN_DIR = join(
  ROOT,
  "06_runtime_evidence",
  "t010-race",
  `run-${new Date().toISOString().replace(/[:.]/g, "-")}`,
);
const FIXTURE_DIR = join(ROOT, "fixtures", "schedules");

function gitVersion(): string {
  try {
    return execSync("git --version", { encoding: "utf8" }).trim();
  } catch {
    return "git not found";
  }
}

async function main(): Promise<number> {
  const logLines: string[] = [];
  const log = (msg: string): void => {
    logLines.push(msg);
    console.log(msg);
  };
  await mkdir(RUN_DIR, { recursive: true });
  await mkdir(FIXTURE_DIR, { recursive: true });

  log("P037-T010 repro:100 — 100 deterministic race cases + independent oracle");
  log(`run dir: ${RUN_DIR}`);
  log(`node: ${process.version}  platform: ${process.platform}  ${gitVersion()}`);

  // ---- 1. Fixtures (deterministic; verify byte-stability) ----
  const fixtures = buildFixtures();
  let fixtureChanged = 0;
  for (const fixture of fixtures) {
    const path = join(FIXTURE_DIR, `${fixture.id}.json`);
    const content = `${JSON.stringify(fixture, null, 2)}\n`;
    let previous: string | null = null;
    try {
      previous = await readFile(path, "utf8");
    } catch {
      previous = null;
    }
    if (previous !== null && previous !== content) fixtureChanged++;
    await writeFile(path, content, "utf8");
  }
  const index = {
    generatedAt: new Date().toISOString(),
    taskId: "P037-T010",
    count: fixtures.length,
    cases: fixtures.map((f) => ({
      id: f.id,
      category: f.category,
      barrier: f.barrier,
      seed: f.seed,
      template: f.template,
      expectedDecision: f.expected.decision,
      baseSha256: f.expected.baseSha256,
      proposedSha256: f.expected.proposedSha256,
      currentSha256: f.expected.currentSha256,
      mergedSha256: f.expected.mergedSha256,
      conflictBlocks: f.expected.conflicts.length,
      acceptFlow: f.acceptFlow ?? false,
      writers: f.writers ?? null,
      unsupportedKind: f.unsupportedKind ?? null,
      notes: f.notes,
    })),
  };
  await writeFile(join(FIXTURE_DIR, "INDEX.json"), `${JSON.stringify(index, null, 2)}\n`, "utf8");
  log(`fixtures: ${fixtures.length} written to fixtures/schedules/ (changed vs previous run: ${fixtureChanged})`);
  if (fixtureChanged > 0) {
    log("WARNING: fixture content changed vs the previous run — determinism breach, failing");
  }

  // ---- 2. Run ----
  const workDir = join(RUN_DIR, "work");
  const run = await runRace({ runDir: workDir, fixtures });
  for (const r of run.results) {
    const failedChecks = r.checks.filter((ch) => !ch.pass);
    log(`[${r.pass ? "PASS" : "FAIL"}] ${r.id} ${r.category} barrier=${r.barrier} expected=${r.expectedDecision ?? "-"} actual=${r.actualDecision ?? "-"} applied=${r.actualApplied} recoverable=${r.humanRecoverable}`);
    for (const fc of failedChecks) {
      log(`       FAIL-CHECK ${fc.name} — ${fc.detail}`);
    }
    if (r.error !== undefined) log(`       ERROR ${r.error}`);
  }

  const m = run.metrics;
  const pct = (rate: number): string => `${(rate * 100).toFixed(1)}%`;
  log("");
  log(`METRICS: ${m.passed}/${m.total} cases passed (${m.failed} failed) in ${(run.durationMs / 1000).toFixed(1)}s`);
  log(`LOST_HUMAN_CONTENT: ${m.lostHumanContent} (gate: 0)`);
  log(`CONFLICT_IDENTIFICATION: ${m.conflictIdentified}/${m.conflictDenominator} = ${pct(m.conflictRate)} (gate: >= 99%)`);
  log(`NORMAL_APPLY_RATE: ${m.applyCount}/${m.applyDenominator} = ${pct(m.applyRate)} (gate: >= 99%)`);
  for (const [cat, counts] of Object.entries(m.byCategory)) {
    log(`  category ${cat}: ${counts.passed}/${counts.total}`);
  }
  const ok = racePassed(run) && fixtureChanged === 0;
  log(`REPRO_RESULT: ${ok ? "PASS" : "FAIL"}`);

  // ---- 3. Evidence ----
  const evidence = {
    generatedAt: new Date().toISOString(),
    taskId: "P037-T010",
    node: process.version,
    platform: process.platform,
    git: gitVersion(),
    runDir: RUN_DIR,
    workDir,
    fixtureDir: "fixtures/schedules",
    fixtureChanged,
    metrics: m,
    durationMs: run.durationMs,
    result: ok ? "PASS" : "FAIL",
    cases: run.results.map((r) => ({
      id: r.id,
      category: r.category,
      barrier: r.barrier,
      seed: r.seed,
      pass: r.pass,
      expectedDecision: r.expectedDecision,
      actualDecision: r.actualDecision,
      expectedApplied: r.expectedApplied,
      actualApplied: r.actualApplied,
      appliedCount: r.appliedCount,
      humanRecoverable: r.humanRecoverable,
      hashes: r.hashes,
      checks: r.checks,
      ...(r.error !== undefined ? { error: r.error } : {}),
    })),
  };
  const evidencePath = join(RUN_DIR, "repro-100.json");
  await writeFile(evidencePath, `${JSON.stringify(evidence, null, 2)}\n`, "utf8");
  log(`evidence: ${evidencePath}`);
  const logPath = join(RUN_DIR, "repro-100.log");
  log(`log: ${logPath}`);
  await writeFile(logPath, `${logLines.join("\n")}\n`, "utf8");
  return ok ? 0 : 1;
}

process.exitCode = await main();
