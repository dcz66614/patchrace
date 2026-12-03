# PatchRace — local-first patch write-consistency guard

PatchRace (P037) stops an AI coding agent from silently overwriting human
edits with a patch built from a stale file version. Before a patch is
written, PatchRace proves the file still matches the version the agent
read. If it changed, the patch is refused — never blindly applied — and
PatchRace produces a three-way conflict witness plus recoverable copies of
every version involved.

It is a local CLI and two tool adapters. It is not an IDE, a Git GUI, a
merge tool, or a service. It never calls an LLM, never uploads source
code, and never sends telemetry.

- License: MIT (`LICENSE`; `package.json` says the same).
- Version: 1.0.0.
- Runtime: Node.js ≥ 24 and the Git CLI. Zero npm runtime dependencies.

## What is protected — and what is not

v1.0 protects **single-file, UTF-8 text patches** (max 5 MiB file, max
1 MiB diff) that go through the CLI or one of the two supported adapters:

| Channel | Status |
|---|---|
| `patchrace` CLI (`read` → `prepare` → `check` → `apply`) | Protected |
| Claude Code adapter — explicit `Read` / `Write` / `Edit` tools | Protected |
| OpenCode V2 adapter — explicit `write` / `edit` tools | Protected |
| OpenCode V2 adapter — `patch` / `apply_patch` (single-file updates only) | Refused outright — patch direct writes are refused, use `write` / `edit` (see below) |
| Bash / shell, any MCP plugin tool, `glob`, `grep`, other tools | **Not protected** |
| Multi-file patches, binary files, renames, deletes, symlinks, hardlinks | Refused (`UNSUPPORTED` / `PATH_REJECTED`) |
| Any file write that bypasses the CLI and both adapters | **Not protected** |

The two adapters mark every tool they do not cover as `protected: false`
— they never claim coverage they do not have. For Claude Code, only
`Read`, `Write`, and `Edit` are protected; any unknown tool is reported
unprotected. For OpenCode, `bash`/`shell`, MCP tools, `glob`, `grep`,
`list`, `webfetch`, `task`, `todowrite`, and all other tools pass through
unprotected.

**OpenCode `patch` / `apply_patch` are refused outright (FIX-R1, final
review R1 P0-01):** patch direct writes are refused — a `patch` writes
the target directly (patch paths are workspace-relative and cannot
name the out-of-workspace staging file), so no direct patch write can
be protected. The `execute.before` hook throws
`OpenCodeHookRefusal` (`patch-direct-refused`) before touching the
target, and tells the model to use `edit` / `write` instead (staging
redirect + atomic commit). The `execute.after` hook never verifies a
direct patch write and never issues a receipt: even a target holding
exactly the staged proposal is reported unprotected
(`patch-direct-unprotected`, `protected: false`), because an external
write landing between the before-hook check and the tool's write
cannot be distinguished from the final bytes. In v1.0.0 this was a
documented residual window with a `TOOL_APPLIED_VERIFIED` receipt;
that window is closed by the refusal — there is no protected patch
path. Full detail: `KNOWN_LIMITATIONS.md` §2 and
`01_spec/SPEC_AMENDMENT_A_OPENCODE_PATCH_REFUSAL.md`.

**Platforms:** Linux is verified. The Linux commit provider
(`renameat2(RENAME_EXCHANGE)`) passed 8/8 real-filesystem probe tests on
this machine (T001; `evidence/T001_COMMIT_PROVIDER.md`). Windows
`ReplaceFileW` is **not tested** — this environment has no Windows host —
and is labelled as such everywhere it matters; on an untested or
unsupported platform live apply is disabled and PatchRace only stages
(`STAGED_ONLY`). See `SECURITY.md`.

The precise security promise is in `SECURITY.md` and project book §3.3:
"0 lost human content" means that after any operation, every human
version written so far is still recoverable from the target file or from
the PatchRace recovery area — never silently destroyed.

## Requirements (measured)

| Component | Required | Measured on this machine (T001, 2026-12-02) |
|---|---|---|
| Node.js | ≥ 24 | v24.22.1 |
| npm | ships with Node | 10.9.4 |
| Git CLI | ≥ 2.40 | 2.43.0 |
| OS | Linux (verified) | Ubuntu 24.04.5 LTS, linux x64, kernel 7.0.0-44-generic |
| Windows | — | Not tested (no Windows host in this environment) |

`npm ci` installs 54 packages, all development-only (`typescript`,
`vitest`, `@types/node` and their transitive dependencies). The installed
tree is listed with licenses in `THIRD_PARTY_NOTICES.md`.

## Install

From a checkout of this repository:

```bash
npm ci          # clean install from package-lock.json (verified: exit 0, 54 packages)
npm run build   # compiles TypeScript to dist/ (verified: exit 0)
node dist/cli.js --help
```

Run the CLI as `node dist/cli.js` from the repository root. The package
also declares a `patchrace` bin: `npm link` used to install a binary
that did nothing when invoked (exit 0, no output) — a known limitation
recorded in `KNOWN_LIMITATIONS.md` — but that defect was fixed in
T012-FIX01 (`69ff2ff`, realpath comparison plus a fail-loud guard), and
the linked binary now prints `patchrace 1.0.0` for `--version` and
normal output for `--help`. `node dist/cli.js` remains the documented
invocation; note `~/.npm-global/bin` is not on this environment's
default `PATH`, so a linked binary needs a `PATH` adjustment to run
by bare name.

There is no installer, no account, no background service, and nothing to
register. PatchRace keeps all state under the local state directory (see
"Where data lives" below).

## Quick start

All commands below were run end to end on 2026-12-02 (T012) against a
synthetic workspace; the full transcript is
`06_runtime_evidence/t012-docs/smoke-run.log`.

```bash
# 1. Capture the baseline of the file the agent is about to patch.
node dist/cli.js read src/total.ts --json
# -> {"schema":"patchrace.snapshot/1","snapshotId":"pr_...","baseSha256":"8e22...",
#     "sizeBytes":96,"encoding":"utf-8","lineEnding":"LF", ...}

# 2. Prepare a unified diff against that snapshot (target file untouched).
node dist/cli.js prepare --snapshot pr_... --patch changes.diff
# -> {"schema":"patchrace.patch/1","patchId":"pp_...","status":"PREPARED", ...}

# 3. Check whether the file still matches the baseline.
node dist/cli.js check pp_... --json
# -> {"schema":"patchrace.check/1","decision":"READY","targetUnchanged":true,"conflicts":[]}

# 4. Commit only if the baseline is still valid.
node dist/cli.js apply pp_... --confirm --json
# -> {"schema":"patchrace.receipt/1","decision":"OK","provider":"linux-renameat2",
#     "appliedSha256":"fbd2...","displacedSha256":"8e22...",
#     "recoverableVersions":["8e22...","fbd2..."]}

# 5. Inspect a rejected/conflicting patch as a static offline HTML report.
node dist/cli.js inspect pp_... --html report.html

# 6. List the recoverable versions kept for a patch, and delete a patch record.
node dist/cli.js recovery list --patch pp_...
node dist/cli.js delete pp_... --confirm
```

`--json` is accepted on every command. stdout carries exactly one JSON
object per command (stable schema); diagnostics go to stderr. `apply` and
`delete` require `--confirm`; without it they refuse and change nothing.
There is no `--force`, `--ours`, or `--theirs` flag: stale or conflicting
patches are never auto-resolved.

## What happens when the file changed

If `SHA256(current) != SHA256(base)` at check time:

- The patch is **not** applied and the target file is left byte-for-byte
  unchanged.
- PatchRace runs `git merge-file -p --diff3` over base / current /
  agent-proposed and reports either `STALE_BASE_CLEAN_REBASE` (a merge
  candidate is generated, but **not** auto-applied — you must explicitly
  accept it and re-capture a fresh baseline) or `STALE_BASE_CONFLICT`
  with numbered conflict blocks.
- `patchrace inspect` renders the three versions, the conflict blocks,
  and the recovery material as a static HTML page with no external
  scripts, fonts, or network requests.

## Exit codes

| Code | Meaning |
|---:|---|
| 0 | `APPLIED` — commit succeeded and passed verification |
| 10 | `STALE_BASE` — base is stale; target was not overwritten |
| 11 | `CONFLICT` — three-way conflict; human review required |
| 12 | `UNSUPPORTED` — file, filesystem, or patch outside v1.0 support |
| 13 | `PATH_REJECTED` — path escapes the workspace or is unsafe |
| 14 | `RECOVERY_REQUIRED` — transaction raced; versions retained, human must recover |
| 20 | `INTERNAL_ERROR` — unclassified internal error (includes unknown ids, missing `--confirm`, unknown command/flag) |

Exit codes never depend on UI formatting.

## Adapters

### Claude Code

`src/adapters/claude-code.ts`, settings example
`examples/claude-code-settings.json`. Configure hooks in Claude Code
settings (project `.claude/settings.json`, user `~/.claude/settings.json`,
or local `.claude/settings.local.json`):

- `PreToolUse` with matcher `*` captures baselines on `Read` and stages
  `Write`/`Edit` through PatchRace.
- `PostToolUse` with matcher `Write|Edit` commits or refuses with a
  receipt.
- Any other tool is classified unprotected (`protected: false`,
  coverage `"unsupported-tool"`); it is never blocked and never claimed
  as protected.

Hook semantics follow the official Claude Code Hooks article, read live
on 2026-12-02 (T008). New files created by `Write` are reported
unprotected with coverage `"new-file-create"` — there is no baseline to
protect yet.

### OpenCode V2

`.opencode/plugins/patchrace/` (example plugin: `index.ts` plus its own
`README.md`). Copy that directory to
`<your-project>/.opencode/plugins/patchrace/`; plugins there load
automatically. Build PatchRace once (`npm run build`) and adjust the
relative import in `index.ts` if the plugin lives outside this repo.
`@opencode/plugin` is provided by the OpenCode runtime, not by PatchRace —
PatchRace takes no new runtime dependency for this adapter.

- `read` captures the baseline (the read itself is unchanged).
- `write` / `edit` are staged, redirected to a PatchRace staging file,
  then committed through the atomic commit provider. Only a `READY`
  freshness check reaches the target.
- `patch` / `apply_patch` accept no `***` sections at all since FIX-R1:
  every patch call is refused in `execute.before`
  (`patch-direct-refused`); multi-file patches, `*** Add File:`,
  `*** Delete File:`, and `*** Move to:` sections are refused along
  with every other patch call. See the patch-refusal note above.
- The plugin was verified against synthetic fixtures only; it has **not**
  been run against a real OpenCode server (T009).

## Where data lives

Local state only, under the per-workspace state directory:

- Linux: `$XDG_STATE_HOME/patchrace/<workspace-hash>/`, or
  `~/.local/state/patchrace/<workspace-hash>/` when `XDG_STATE_HOME` is
  not set.
- Windows: `%LOCALAPPDATA%\PatchRace\<workspace-hash>\` (provider not
  tested; see above).

Each patch directory holds `base.bin`, `patch.diff`, `proposed.bin`,
`current.bin` (when observed), `merged.bin` (when generated),
`witness.json`, `receipt.json`, `snapshot.json`, and `recovery/` with the
displaced versions. State directories are created `0700` and state files
`0600` (verified in the T012 smoke run). Snapshots and recovery material
may contain source code; they are never written into a Git-tracked area
and PatchRace never modifies your `.gitignore`.

## Privacy

Local-first by design: no telemetry, no crash reporting, no accounts, no
cloud database, no LLM at runtime, no network calls. The source tree was
audited for network APIs in T012 (no `fetch` / `http.request` /
`WebSocket` / DNS calls in `src/` or `scripts/`). The core flow
(read → prepare → check → apply) was run inside a network namespace with
no network interfaces at all (`unshare -n`) and completed normally. Full
detail and evidence: `SECURITY.md` and
`06_runtime_evidence/t012-docs/smoke-run.log`.

## Uninstall

PatchRace installs nothing outside the repository checkout and the state
directory, and runs no service, so uninstalling is deleting two things:

```bash
# 1. Delete all PatchRace state (snapshots, patches, receipts, recovery copies).
rm -rf ~/.local/state/patchrace
#    (or $XDG_STATE_HOME/patchrace if XDG_STATE_HOME is set)

# 2. Delete the checkout (and, if you used it, the global link):
npm unlink -g patchrace   # only if you ran `npm link`; removes the bin symlink
rm -rf /path/to/patchrace
```

Verified in T012: after `rm -rf` of the state directory, no state files
remain and no `patchrace` process is left running (the CLI is short-lived;
there is nothing to stop). Individual patch records can be removed with
`patchrace delete <patch-id> --confirm`.

## Verification results (measured, not claimed)

| Check | Result | Evidence |
|---|---|---|
| S0 atomic-commit probe (Linux `renameat2`) | 8/8 PASS | `evidence/T001_COMMIT_PROVIDER.md`, `06_runtime_evidence/t001-probe/result.json` |
| 100-case deterministic race regression (T010) | 100/100 PASS, human content lost 0 | `06_runtime_evidence/t010-race/run-2026-12-02T21-58-53-879Z/repro-100.json` |
| Conflict identification (T010) | 25/25 (100%) | same as above |
| Normal patch apply rate (T010) | 35/35 (100%) | same as above |
| Full unit + integration suite (T012 re-run) | 331/331, 14 files | `06_runtime_evidence/t012-docs/npm-test-full.log` |
| Typecheck | 0 errors | `06_runtime_evidence/t012-docs/npm-typecheck.log` |
| Build | exit 0 | `06_runtime_evidence/t012-docs/npm-build.log` |
| Docs verification | `npm run verify:docs` exit 0 | `scripts/verify-docs.mjs` |
| Dependency tree | `npm ls --all` exit 0, no extraneous/missing | `06_runtime_evidence/t012-docs/npm-ls-all.txt` |
| Offline core flow (`unshare -n`) | PASS, apply exit 0 | `06_runtime_evidence/t012-docs/smoke-run.log` |

The 100 race cases are deterministic regression fixtures, not a
statistical guarantee over all real filesystems or concurrency schedules.
Category breakdown: clean 20/20, stale 20/20, non-overlap 15/15,
overlap 15/15, exchange-window 15/15, concurrent 10/10, unsupported 5/5.

## Docs map

- `README.md` — this file: install, run, uninstall.
- `SECURITY.md` — security boundary, threat model summary, privacy,
  disclosure notes.
- `KNOWN_LIMITATIONS.md` — everything v1.0 does not do or has not
  verified, including all findings from T001–T011. Read this before
  relying on PatchRace.
- `THIRD_PARTY_NOTICES.md` — every installed dependency and its license,
  generated from the real installed tree.
- `docs/INTERFACES.md`, `docs/THREAT_MODEL.md` — frozen interface and
  threat-model specs (T002).
- `01_spec/PROJECT_BOOK.md`, `01_spec/IMPLEMENTATION_PLAN.md` — the
  frozen product spec and implementation plan (v1.0.0).
