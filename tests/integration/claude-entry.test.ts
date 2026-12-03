/**
 * P037-T013-FIX03 — Claude Code adapter entry-point tests (real subprocesses).
 *
 * Defect (T013, reproduced by the reviewer): `isEntryPoint()` in
 * `src/adapters/claude-code.ts` compared `process.argv[1]` against the
 * module path with `resolve()` only, without resolving symlinks, so a
 * hook command reached through a symlink never ran `main()` and exited
 * 0 with 0 bytes on stdout/stderr. Claude Code reads an empty stdout +
 * exit 0 as "hook succeeded, no decision", so the PreToolUse hook
 * silently never ran and the tool call proceeded with no protection at
 * all (fail-open).
 *
 * Coverage (this file only; hook behaviour lives in
 * `tests/unit/adapters/claude.test.ts`):
 * - `node dist/src/adapters/claude-code.js`, absolute and relative
 *   paths, answers a PreToolUse Read with hook JSON and exits 0;
 * - a symlink to the built adapter — including one with a relative
 *   target — answers with byte-identical hook JSON and exits 0;
 * - a hard link to the built adapter (same file, different path) also
 *   works;
 * - importing the built adapter module from another script does NOT
 *   run `main()` and does NOT trip the fail-loud guard: the importing
 *   script's own output is all that appears, stderr stays empty;
 * - a script in the adapter's own directory that imports the module
 *   and is run directly DOES trip the fail-loud guard: stderr carries
 *   the diagnostic and the process exits 2 instead of exiting 0
 *   silently (the guard's reachable formulation; the `invoked === self`
 *   formulation is a tripwire for future edits to `isEntryPoint()`).
 *
 * All fixtures are synthetic; no network, no real user data. The tests
 * exercise the built adapter: `beforeAll` rebuilds only when `dist/` is
 * missing or older than `src/adapters/claude-code.ts`, so a full
 * `npm test` run does not rewrite `dist/` under test files that are
 * concurrently spawning it (run `npm run build` first for the normal
 * flow). The hook input reads a file that does not exist, so no
 * baseline is captured and no state is written; `XDG_STATE_HOME` is
 * still pointed at the temp dir for isolation.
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
const SRC_ADAPTER = join(PROJECT_ROOT, "src", "adapters", "claude-code.ts");
const ENTRY = join(PROJECT_ROOT, "dist", "src", "adapters", "claude-code.js");
const TIMEOUT = 30_000;

type RunResult = { status: number | null; stdout: string; stderr: string };

let workDir: string;

function hookInput(): string {
  return JSON.stringify({
    hook_event_name: "PreToolUse",
    tool_name: "Read",
    tool_input: { file_path: join(workDir, "does-not-matter.txt") },
    cwd: workDir,
  });
}

function run(file: string, args: string[], cwd: string = PROJECT_ROOT): RunResult {
  const res = spawnSync(file, args, {
    cwd,
    encoding: "utf8",
    timeout: TIMEOUT,
    input: hookInput(),
    env: { ...process.env, XDG_STATE_HOME: join(workDir, "state") },
  });
  return {
    status: res.status,
    stdout: res.stdout as string,
    stderr: res.stderr as string,
  };
}

beforeAll(() => {
  // Rebuild only when dist is missing or stale (see header).
  let fresh = false;
  try {
    const srcTime = statSync(SRC_ADAPTER).mtimeMs;
    fresh = statSync(ENTRY).mtimeMs >= srcTime;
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
  workDir = mkdtempSync(join(tmpdir(), "patchrace-claude-entry-"));
}, 120_000);

afterAll(() => {
  if (workDir !== undefined) rmSync(workDir, { recursive: true, force: true });
});

describe("Claude Code adapter entry point (T013-FIX03)", () => {
  it("answers hook JSON for node dist/src/adapters/claude-code.js (absolute path)", () => {
    const res = run("node", [ENTRY, "--hook-event", "PreToolUse"]);
    expect(res.status).toBe(0);
    expect(res.stderr).toBe("");
    const out = JSON.parse(res.stdout) as { decision: string; patchrace: { tool: string } };
    expect(out.decision).toBe("approve");
    expect(out.patchrace.tool).toBe("Read");
  });

  it("answers hook JSON for node dist/src/adapters/claude-code.js (relative path)", () => {
    const res = run("node", [
      "dist/src/adapters/claude-code.js",
      "--hook-event",
      "PreToolUse",
    ]);
    expect(res.status).toBe(0);
    expect(res.stderr).toBe("");
    expect(JSON.parse(res.stdout) as { decision: string }).toHaveProperty(
      "decision",
      "approve",
    );
  });

  it("works through a symlink with an absolute target (byte-identical output)", () => {
    const direct = run("node", [ENTRY, "--hook-event", "PreToolUse"]);
    expect(direct.status).toBe(0);
    const link = join(workDir, "claude-hook-link.js");
    symlinkSync(ENTRY, link);
    const res = run("node", [link, "--hook-event", "PreToolUse"]);
    expect(res.status).toBe(0);
    expect(res.stderr).toBe("");
    expect(res.stdout).toBe(direct.stdout);
  });

  it("works through a symlink with a relative target", () => {
    const direct = run("node", [ENTRY, "--hook-event", "PreToolUse"]);
    expect(direct.status).toBe(0);
    const link = join(workDir, "claude-hook-rel.js");
    symlinkSync(relative(workDir, ENTRY), link);
    const res = run("node", [link, "--hook-event", "PreToolUse"]);
    expect(res.status).toBe(0);
    expect(res.stderr).toBe("");
    expect(res.stdout).toBe(direct.stdout);
  });

  it("works through a hard link to the built adapter (same file, different path)", () => {
    // A hard link must live on the same filesystem as dist/, so it is
    // created next to the adapter and removed afterwards (dist/ is
    // gitignored build output).
    const direct = run("node", [ENTRY, "--hook-event", "PreToolUse"]);
    expect(direct.status).toBe(0);
    const hardlink = join(dirname(ENTRY), "claude-code-hardlink-test.js");
    try {
      linkSync(ENTRY, hardlink);
      const res = run("node", [hardlink, "--hook-event", "PreToolUse"]);
      expect(res.status).toBe(0);
      expect(res.stderr).toBe("");
      expect(res.stdout).toBe(direct.stdout);
    } finally {
      unlinkSync(hardlink);
    }
  });

  it("does not run main() when the built adapter module is imported", () => {
    const importer = join(workDir, "import-claude.mjs");
    writeFileSync(
      importer,
      `import ${JSON.stringify(pathToFileURL(ENTRY).href)};\nprocess.stdout.write("imported-ok\\n");\n`,
      "utf8",
    );
    const res = run("node", [importer]);
    expect(res.status).toBe(0);
    expect(res.stdout).toBe("imported-ok\n");
    // No hook output and no fail-loud diagnostic: importing must be silent.
    expect(res.stderr).toBe("");
  });

  it("fails loudly (stderr + exit 2) for an unrecognised invocation from the adapter directory", () => {
    // A script sitting in the adapter's own directory that imports this
    // module and is run directly: the resolved argv[1] is unmistakably
    // in hook territory, yet it is not the entry point — the process
    // must not exit 0 silently.
    const probe = join(dirname(ENTRY), "claude-entry-guard-probe-test.mjs");
    try {
      writeFileSync(
        probe,
        `import ${JSON.stringify(pathToFileURL(ENTRY).href)};\nprocess.stdout.write("probe-ok\\n");\n`,
        "utf8",
      );
      const res = run("node", [probe]);
      expect(res.status).toBe(2);
      expect(res.stdout).toBe("");
      expect(res.stderr).toContain("did not recognise it");
      expect(res.stderr).toContain("refusing to exit silently");
    } finally {
      unlinkSync(probe);
    }
  });
});
