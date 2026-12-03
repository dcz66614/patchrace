/**
 * P037-T002 — runnable interface example.
 *
 * Demonstrates the frozen contract from `src/core/types.ts` and
 * `src/core/path-policy.ts` without touching any real user file:
 * everything runs inside a fresh temp directory with synthetic content.
 *
 * Run: `npx tsc -p tsconfig.json --outDir /tmp/patchrace-example-out`
 * (strict project config; do NOT compile this file standalone without
 * `--strict` — the `PathCheck` discriminated union only narrows under
 * strict mode) then `node /tmp/patchrace-example-out/examples/interface-example.js`.
 */
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveWorkspacePath, validateDiffTargets, validateTargetFile } from "../src/core/path-policy.js";
import {
  EXIT_CODES,
  SCHEMA_CHECK,
  exitCodeForDecision,
  isValidTransition,
  type CheckResult,
} from "../src/core/types.js";

const SAMPLE_DIFF = [
  "diff --git a/src/total.ts b/src/total.ts",
  "--- a/src/total.ts",
  "+++ b/src/total.ts",
  "@@ -1,3 +1,3 @@",
  " export function total(items: number[]) {",
  "-  return items.reduce((sum, item) => sum + item, 0);",
  "+  return items.reduce((sum, item) => sum + Math.max(0, item), 0);",
  " }",
  "",
].join("\n");

async function main(): Promise<void> {
  const workspace = await mkdtemp(join(tmpdir(), "patchrace-example-"));
  try {
    await writeFile(
      join(workspace, "total.ts"),
      "export function total(items: number[]) {\n  return items.reduce((sum, item) => sum + item, 0);\n}\n",
    );

    // 1. A legal relative path resolves inside the workspace.
    console.log("resolve ok:", JSON.stringify(resolveWorkspacePath(workspace, "total.ts")));

    // 2. A traversal attempt is rejected, not normalised away.
    console.log("resolve ../ :", JSON.stringify(resolveWorkspacePath(workspace, "../secret.txt")));

    // 3. The target file passes the on-disk policy (regular UTF-8 text file).
    const target = await validateTargetFile(workspace, "total.ts");
    console.log("target ok:", target.ok, target.ok ? `size=${target.sizeBytes} nlink=${target.hardlinkCount}` : target.code);

    // 4. A single-file diff passes the diff-target policy.
    console.log("diff ok:", JSON.stringify(validateDiffTargets(workspace, SAMPLE_DIFF)));

    // 5. A CheckResult in the frozen shape, with its exit code.
    const check: CheckResult = {
      decision: "READY",
      baseSha256: "a".repeat(64),
      targetUnchanged: true,
      conflicts: [],
    };
    console.log(
      "check:",
      JSON.stringify({ schema: SCHEMA_CHECK, ...check, exitCode: exitCodeForDecision(check.decision) }),
    );
    console.log("exit codes:", JSON.stringify(EXIT_CODES));
    console.log("transition CHECK->READY valid:", isValidTransition("CHECK", "READY"));
    console.log("transition CHECK->APPLIED valid (must be false):", isValidTransition("CHECK", "APPLIED"));
  } finally {
    await rm(workspace, { force: true, recursive: true });
  }
}

await main();
