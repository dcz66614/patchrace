/**
 * P037-T012-FIX01 — CLI entry-point tests (real subprocesses).
 *
 * Defect (T012, reproduced by the coordinator): the `patchrace` bin
 * (`dist/cli.js`) installed via `npm link` printed nothing and exited 0
 * for `--version` and `--help`, because `isEntryPoint()` in
 * `src/cli/index.ts` compared `process.argv[1]` against the module path
 * without resolving symlinks, so `main()` never ran and the process
 * exited silently.
 *
 * Coverage (this file only; command behaviour lives in
 * `tests/integration/cli.test.ts`):
 * - `node dist/cli.js` and `node dist/src/cli/index.js`, absolute and
 *   relative paths, print `patchrace 1.0.0` for `--version` and exit 0;
 * - a symlink to `dist/cli.js` — the `npm link` shape, including one
 *   named `patchrace` and one with a relative target — prints the
 *   version / help and exits 0, executed directly (shebang) and via
 *   `node <link>`;
 * - a symlink to `dist/src/cli/index.js` and a hard link to `dist/cli.js`
 *   (same file, different path) also work;
 * - importing the built entry module from another script does NOT run
 *   `main()` and does NOT trip the fail-loud guard: the importing
 *   script's own output is all that appears, stderr stays empty.
 *
 * All fixtures are synthetic; no network, no real user data. The tests
 * exercise the built CLI: `beforeAll` rebuilds only when `dist/` is
 * missing or older than `src/cli/index.ts`, so a full `npm test` run
 * does not rewrite `dist/` under test files that are concurrently
 * spawning it (run `npm run build` first for the normal flow).
 */
import { spawnSync, execFileSync } from "node:child_process";
import {
  linkSync,
  mkdtempSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const PROJECT_ROOT = fileURLToPath(new URL("../..", import.meta.url));
const SRC_CLI = join(PROJECT_ROOT, "src", "cli", "index.ts");
const CLI = join(PROJECT_ROOT, "dist", "cli.js");
const ENTRY = join(PROJECT_ROOT, "dist", "src", "cli", "index.js");
const TIMEOUT = 30_000;

type RunResult = { status: number | null; stdout: string; stderr: string };

function run(file: string, args: string[], cwd: string = PROJECT_ROOT): RunResult {
  const res = spawnSync(file, args, { cwd, encoding: "utf8", timeout: TIMEOUT });
  return {
    status: res.status,
    stdout: res.stdout as string,
    stderr: res.stderr as string,
  };
}

let workDir: string;

beforeAll(() => {
  // Rebuild only when dist is missing or stale (see header).
  let fresh = false;
  try {
    const srcTime = statSync(SRC_CLI).mtimeMs;
    fresh = statSync(CLI).mtimeMs >= srcTime && statSync(ENTRY).mtimeMs >= srcTime;
  } catch {
    fresh = false;
  }
  if (!fresh) {
    execFileSync("npm", ["run", "build"], {
      cwd: PROJECT_ROOT,
      stdio: "pipe",
      timeout: 120_000,
    });
  }
  workDir = mkdtempSync(join(tmpdir(), "patchrace-entry-"));
}, 120_000);

afterAll(() => {
  if (workDir !== undefined) rmSync(workDir, { recursive: true, force: true });
});

describe("CLI entry point (T012-FIX01)", () => {
  it("prints the version for node dist/cli.js (absolute path)", () => {
    const res = run("node", [CLI, "--version"]);
    expect(res.status).toBe(0);
    expect(res.stdout).toBe("patchrace 1.0.0\n");
    expect(res.stderr).toBe("");
  });

  it("prints the version for node dist/cli.js (relative path)", () => {
    const res = run("node", ["dist/cli.js", "--version"]);
    expect(res.status).toBe(0);
    expect(res.stdout).toBe("patchrace 1.0.0\n");
    expect(res.stderr).toBe("");
  });

  it("prints the version for node dist/src/cli/index.js (absolute and relative)", () => {
    for (const target of [ENTRY, "dist/src/cli/index.js"]) {
      const res = run("node", [target, "--version"]);
      expect(res.status).toBe(0);
      expect(res.stdout).toBe("patchrace 1.0.0\n");
      expect(res.stderr).toBe("");
    }
  });

  it("works through a symlink named patchrace (the npm link shape)", () => {
    const link = join(workDir, "patchrace");
    symlinkSync(CLI, link);
    // Direct execution (shebang), as a linked bin is invoked.
    for (const args of [["--version"], ["--help"]]) {
      const res = run(link, args);
      expect(res.status).toBe(0);
      expect(res.stderr).toBe("");
      if (args[0] === "--version") {
        expect(res.stdout).toBe("patchrace 1.0.0\n");
      } else {
        expect(res.stdout).toContain("Usage:");
        expect(res.stdout).toContain("PatchRace 1.0.0");
      }
    }
    // Same link driven explicitly through node.
    const viaNode = run("node", [link, "--version"]);
    expect(viaNode.status).toBe(0);
    expect(viaNode.stdout).toBe("patchrace 1.0.0\n");
    expect(viaNode.stderr).toBe("");
  });

  it("works through a symlink with a relative target", () => {
    const link = join(workDir, "patchrace-rel");
    symlinkSync(relative(workDir, CLI), link);
    const res = run(link, ["--version"]);
    expect(res.status).toBe(0);
    expect(res.stdout).toBe("patchrace 1.0.0\n");
    expect(res.stderr).toBe("");
  });

  it("works through a symlink to dist/src/cli/index.js", () => {
    const link = join(workDir, "patchrace-index");
    symlinkSync(ENTRY, link);
    // Driven through node: the compiled entry module itself carries no
    // exec bit by design (only the generated launcher does), so direct
    // execution is not a supported morphology for it — what matters is
    // that argv[1] arriving via the symlink is recognised as the entry.
    const res = run("node", [link, "--version"]);
    expect(res.status).toBe(0);
    expect(res.stdout).toBe("patchrace 1.0.0\n");
    expect(res.stderr).toBe("");
  });

  it("works through a hard link to dist/cli.js (same file, different path)", () => {
    // A hard link must live on the same filesystem as dist/, so it is
    // created next to the launcher and removed afterwards (dist/ is
    // gitignored build output).
    const hardlink = join(dirname(CLI), "patchrace-hardlink-test");
    try {
      linkSync(CLI, hardlink);
      const res = run(hardlink, ["--version"]);
      expect(res.status).toBe(0);
      expect(res.stdout).toBe("patchrace 1.0.0\n");
      expect(res.stderr).toBe("");
    } finally {
      unlinkSync(hardlink);
    }
  });

  it("does not run main() when the built entry module is imported", () => {
    const importer = join(workDir, "import-cli.mjs");
    writeFileSync(
      importer,
      `import ${JSON.stringify(pathToFileURL(ENTRY).href)};\nprocess.stdout.write("imported-ok\\n");\n`,
      "utf8",
    );
    const res = run("node", [importer]);
    expect(res.status).toBe(0);
    expect(res.stdout).toBe("imported-ok\n");
    // No CLI output and no fail-loud diagnostic: importing must be silent.
    expect(res.stderr).toBe("");
  });
});
