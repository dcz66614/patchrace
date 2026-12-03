/**
 * P037-T010 race suite (vitest) — `npm run test:race`.
 *
 * Runs the same 100 deterministic cases as `npm run repro:100`
 * (same fixtures, same runner, same oracle cross-checks) in-process,
 * and asserts the §7.4 gates: 0 irrecoverable human content lost,
 * conflict identification >= 99%, normal apply rate >= 99%.
 *
 * The child-process concurrent cases (R091–R095) need the compiled
 * worker at `dist/scripts/race-worker.js`; the `test:race` npm script
 * builds first, and this file also builds on demand if the worker is
 * missing (e.g. when run via a bare `npm test`).
 */

import { execSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { findRepoRoot, racePassed, runRace } from "./runner.js";
import { buildFixtures } from "./scenarios.js";

const REPO_ROOT = findRepoRoot(dirname(fileURLToPath(import.meta.url)));

function ensureWorkerBuilt(): void {
  const workerJs = join(REPO_ROOT, "dist", "scripts", "race-worker.js");
  if (!existsSync(workerJs)) {
    execSync("npm run build", { cwd: REPO_ROOT, stdio: "ignore" });
  }
}

describe("P037-T010 100-case deterministic race suite", () => {
  it(
    "all 100 cases pass the oracle cross-check and the §7.4 gates hold",
    { timeout: 300_000 },
    async () => {
      ensureWorkerBuilt();
      const fixtures = buildFixtures();
      expect(fixtures).toHaveLength(100);
      // Fixture ids are unique and ordered R001..R100.
      expect(fixtures.map((f) => f.id)).toEqual(
        Array.from({ length: 100 }, (_, i) => `R${String(i + 1).padStart(3, "0")}`),
      );
      // Oracle expectations are internally consistent: every case's
      // patch text applies to its base (checked again per-case by the
      // runner via preparePatch), and conflict cases carry blocks.
      for (const f of fixtures) {
        if (f.expected.decision === "STALE_BASE_CONFLICT") {
          expect(f.expected.conflicts.length).toBeGreaterThan(0);
        }
        if (f.expected.decision === "STALE_BASE_CLEAN_REBASE") {
          expect(f.expected.mergedText).not.toBeNull();
          expect(f.expected.mergedSha256).not.toBeNull();
        }
      }

      const run = await runRace({ fixtures });
      const failed = run.results.filter((r) => !r.pass);
      for (const f of failed) {
        const detail = f.checks
          .filter((ch) => !ch.pass)
          .map((ch) => `${ch.name}: ${ch.detail}`)
          .join(" | ");
        // eslint-disable-next-line no-console
        console.log(`FAILED ${f.id}: ${detail}${f.error !== undefined ? ` (threw: ${f.error})` : ""}`);
      }
      expect(failed).toEqual([]);
      expect(run.metrics.lostHumanContent).toBe(0);
      expect(run.metrics.conflictRate).toBeGreaterThanOrEqual(0.99);
      expect(run.metrics.applyRate).toBeGreaterThanOrEqual(0.99);
      expect(racePassed(run)).toBe(true);
    },
  );

  it("oracle is independent of production code", async () => {
    // The oracle module must not import anything from src/: enforce it
    // on the import statements (the substance), not on prose in the
    // header comment, which legitimately names the boundary.
    const { readFileSync } = await import("node:fs");
    const oracleSource = readFileSync(join(REPO_ROOT, "tests", "race", "oracle.ts"), "utf8");
    const imports = [...oracleSource.matchAll(/^import .* from ["']([^"']+)["'];?$/gm)].map((m) => m[1] as string);
    expect(imports).toEqual(["node:crypto"]);
    for (const spec of imports) {
      expect(spec).not.toContain("src");
      expect(spec.startsWith(".")).toBe(false);
    }
    expect(oracleSource).not.toContain("mergeThreeWay");
    expect(oracleSource).not.toContain("parseConflictBlocks");
  });
});
