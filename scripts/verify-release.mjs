#!/usr/bin/env node
/**
 * P037-T013 — `npm run verify:release`.
 *
 * Release gate for PatchRace (plan §5 T013 / §7, project book §9.2):
 * runs, in order, the typecheck, the full test suite, the 100-case
 * deterministic race regression, the 2-case race test file, the docs
 * gate, and the build. Any step failing exits non-zero immediately
 * and names the failing step; nothing is skipped or relaxed.
 *
 * Steps:
 *   1. `npm run typecheck`     — `tsc --noEmit`
 *   2. `npm test`              — full Vitest suite (339 tests at freeze)
 *   3. `npm run repro:100`     — 100 deterministic race cases + oracle
 *   4. `npm run test:race`     — race test file (2 tests)
 *   5. `npm run verify:docs`   — README/SECURITY/KNOWN_LIMITATIONS/
 *                                THIRD_PARTY_NOTICES + LICENSE checks
 *   6. `npm run build`         — `tsc` + CLI launcher
 *
 * No network use. The repro step writes a new run bundle under
 * `06_runtime_evidence/t010-race/run-<timestamp>/` and rewrites
 * `fixtures/schedules/INDEX.json`'s `generatedAt` timestamp (content
 * unchanged); that timestamp rewrite is a known T010 harness behaviour,
 * recorded in KNOWN_LIMITATIONS.md §8 — restore the file with git
 * after the run if a clean tree is needed.
 */
import { spawnSync } from "node:child_process";

const STEPS = [
  ["typecheck", ["run", "typecheck"]],
  ["test (full suite)", ["test"]],
  ["repro:100", ["run", "repro:100"]],
  ["test:race", ["run", "test:race"]],
  ["verify:docs", ["run", "verify:docs"]],
  ["build", ["run", "build"]],
];

let failed = null;
for (const [name, args] of STEPS) {
  console.log(`verify:release — step: ${name} (npm ${args.join(" ")})`);
  const result = spawnSync("npm", args, { stdio: "inherit" });
  const code = result.status;
  if (result.error !== undefined || code !== 0) {
    console.error(
      `verify:release FAILED at step "${name}" (npm ${args.join(" ")}): ` +
        `exit ${code === null ? "killed" : code}` +
        `${result.error !== undefined ? ` (${result.error.message})` : ""}`,
    );
    failed = name;
    break;
  }
  console.log(`verify:release — step OK: ${name}`);
}

if (failed !== null) process.exit(1);
console.log("verify:release PASS: typecheck + full suite + repro:100 + test:race + verify:docs + build all passed.");
