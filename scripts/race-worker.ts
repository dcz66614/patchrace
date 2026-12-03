/**
 * race-worker.ts — P037-T010 child-process commit worker.
 *
 * One worker performs exactly ONE conditional commit against a shared
 * workspace/state directory and prints a single JSON outcome line to
 * stdout. The runner (`tests/race/runner.ts`) spawns N workers at once
 * for the multi-process concurrent cases (R091–R095), so the contention
 * is genuine cross-process contention on the real `renameat2` provider,
 * not in-process `Promise.all`.
 *
 * Usage:
 *   node dist/scripts/race-worker.js \
 *     --workspace <ws> --state <stateRoot> --patch <patchId> \
 *     --candidate <candidateFile> --base-sha <sha256>
 *
 * Stdout is exactly one JSON line: { status, code, targetSha256 }.
 * Diagnostics go to stderr; exit code is 0 on a produced outcome
 * (including STAGED_ONLY / RECOVERY_REQUIRED — those are outcomes,
 * not worker failures) and 1 only when no outcome could be produced.
 */

import { readFile } from "node:fs/promises";
import { LinuxCommitProvider } from "../src/commit/linux.js";
import { PatchStore } from "../src/storage/store.js";

function arg(name: string): string {
  const idx = process.argv.indexOf(name);
  if (idx < 0 || idx + 1 >= process.argv.length) {
    throw new Error(`race-worker: missing required argument ${name}`);
  }
  return process.argv[idx + 1] as string;
}

async function main(): Promise<number> {
  const workspace = arg("--workspace");
  const state = arg("--state");
  const patchId = arg("--patch");
  const candidateFile = arg("--candidate");
  const baseSha = arg("--base-sha");

  const candidateBytes = await readFile(candidateFile);
  const store = await PatchStore.create(workspace, { stateRoot: state });
  await store.saveProposed(patchId, candidateBytes);
  const outcome = await new LinuxCommitProvider().commit({
    patchId,
    workspaceRoot: workspace,
    targetPath: `${workspace}/total.ts`,
    candidateBytes,
    expectedBaseSha256: baseSha,
    explicitApproval: true,
    store,
  });
  process.stdout.write(
    `${JSON.stringify({ status: outcome.status, code: outcome.code, targetSha256: outcome.targetSha256 })}\n`,
  );
  return 0;
}

try {
  process.exitCode = await main();
} catch (err) {
  console.error(`race-worker: ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
}
