# KNOWN_LIMITATIONS.md — PatchRace (P037) v1.0.0

This file lists everything v1.0 does **not** do, has **not** verified, or
does differently from the frozen spec. It is written for the T013
independent review and the final review: nothing here is hidden,
softened, or deferred to a footnote elsewhere. Items marked
"for T013 to adjudicate" are open questions for the reviewer, not
decisions already taken.

All findings from T001–T011 are carried here verbatim in substance;
T012's own findings are at the end (§9).

## 1. Scope: what is protected, what is not

- **Protected:** single-file UTF-8 text patches (file max 5 MiB, diff
  max 1 MiB) through the CLI, through the Claude Code adapter for
  explicit `Read` / `Write` / `Edit` tools, and through the OpenCode V2
  adapter for explicit `write` / `edit` tools. OpenCode
  `patch` / `apply_patch` are **refused outright** since FIX-R1 (§2):
  they are recognised so they can be refused, never silently passed.
- **Not protected, by design:** Bash / shell, PowerShell, any MCP
  plugin tool, `glob`, `grep`, editors, IDE extensions, and any other
  direct file writer. These channels bypass PatchRace entirely. The
  adapters report them as `protected: false`; they are never claimed as
  protected. If you need a channel covered, close or restrict it — do
  not assume PatchRace covers it.
- **Refused outright:** multi-file diffs, binary patches, renames,
  deletes, mode changes, absolute paths, `..` path escapes, symlinks,
  hardlinks, and non-UTF-8 or oversize inputs. A refused patch changes
  nothing.
- **No multi-file atomicity.** Each transaction covers exactly one
  file. Two files patched "together" are two independent transactions.

## 2. OpenCode `patch` / `apply_patch` — FIXED in FIX-R1 (was the residual window, T009; R1 P0-01)

**Status: FIXED, not a known limitation any more.** In v1.0.0 the
OpenCode adapter let `patch` / `apply_patch` write the target directly
(patch paths are workspace-relative and cannot name the
out-of-workspace staging file), so an external write landing after the
before-hook check but before the tool's own write could not be
distinguished from the final bytes — and the after hook then issued a
receipt saying `TOOL_APPLIED_VERIFIED` (the tool applied it and
PatchRace verified the result, deliberately **not** `OK`, a T006
atomic commit). The final review (R1, P0-01) upgraded the old P2-10
known limitation to a release-blocking defect: a documented dangerous
window is not an eliminated window.

FIX-R1 closes the window by removing the path entirely:

- `execute.before` refuses **every** `patch` / `apply_patch` call with
  `OpenCodeHookRefusal`, coverage `patch-direct-refused`, before any
  parsing, staging, or check. The target is never touched. The refusal
  tells the model to use `write` / `edit` instead (staging redirect +
  T006 atomic commit).
- `execute.after` never verifies a direct patch write and never issues
  a receipt. A target that holds exactly the staged proposal is
  reported as `patch-direct-unprotected`, `protected: false`, with no
  receipt — target == proposal proves nothing about an external write
  in between. A mismatch keeps `patch-result-mismatch`; a tool error
  keeps `hook-error`; no write observed (`no-write-observed`,
  target still == base) keeps `protected: true`.
- The `TOOL_APPLIED_VERIFIED` receipt, the `applied-verified`
  coverage, and the `residualWindow` field are deleted from the
  adapter; `grep` confirms no remaining references in source or tests.

Honest limit that remains (FIX-R1-02 regression test, rogue flow): a
tool that **ignores** the before-hook refusal and writes the target
directly anyway is outside what a hook can enforce. The after hook
reports that write as unprotected with no receipt — it never hides
the loss behind a receipt — but the human version overwritten there
(H) is **not** recoverable: the store holds only the base (B), never
H, because H was written outside PatchRace after the baseline was
captured. What FIX-R1 guarantees is that a *compliant* tool can never
cause this loss, because the patch is refused before it runs. The
deviation from the frozen T009 wording is recorded in
`01_spec/SPEC_AMENDMENT_A_OPENCODE_PATCH_REFUSAL.md`.

Two further T009 limits (unchanged by FIX-R1):

- **Not run against a real OpenCode server.** The adapter was verified
  against synthetic fixtures only; this task had no live OpenCode
  environment. The plugin entry depends on `@opencode/plugin` provided
  by the OpenCode runtime, and the entry file is not included in the
  `tsconfig` build. PatchRace itself takes no new runtime dependency
  for this adapter.
- **After-event correlation is defensive, not specified.** The official
  OpenCode docs do not spell out the after event's correlation fields,
  so the adapter resolves calls in this order: `event.tool` /
  `event.input` when present, else `event.id` / `event.callID` against
  the pending map, else a `filePath` / `path` inside `event.result`,
  else the single pending call. When none of those identify the call,
  the after hook reports `protected: false` and commits nothing —
  never a guess.

## 3. Platforms

- **Linux: verified.** `renameat2(RENAME_EXCHANGE)` passed 8/8
  real-filesystem probe tests on this machine (T001:
  `evidence/T001_COMMIT_PROVIDER.md`,
  `06_runtime_evidence/t001-probe/result.json`). The probe ran on one
  overlayfs mount (underlying btrfs), kernel 7.0.0-44-generic, Ubuntu
  24.04.5 LTS. That is a claim about *this* machine and *this*
  mount only — not about all Linux filesystems or kernels.
- **Windows: NOT TESTED.** This environment has no Windows host, so
  `ReplaceFileW` was never probed. On Windows (or any filesystem whose
  capability probe fails) live apply is disabled and PatchRace only
  stages (`STAGED_ONLY`). Any release note or packaging that claims
  Windows support without a real Windows probe would be false.
- **Kernel behaviour recorded (T001, T4b):** on this kernel, a bare
  `renameat2(RENAME_EXCHANGE)` *can* swap a regular file with an empty
  directory. T006 therefore never calls the syscall bare: both peers
  must pass a regular-file guard first, and the probe's T4 case
  verifies the guard refuses a file↔directory exchange. The guard is
  load-bearing; removing it would re-open the hole.

## 4. CRLF baselines cannot take LF patches (T010, for T013 to adjudicate)

A CRLF file plus an LF patch fails `git apply --check` (git 2.43.0,
exit 1, "patch does not apply"), so no clean-apply sample could be
constructed for CRLF baselines in the 100-case suite. The snapshot
records `lineEnding: CRLF`, but the patch path cannot apply an LF diff
to it. This is a limitation of the T004 production path, not a race
condition, and it is outside the 100-case coverage. T013 must decide
whether to accept it as a known limitation or open a fix task (for
example, normalising line endings before `git apply`, which would
change the byte-exactness contract and needs its own review).

Related: in HTML reports, content lines of CRLF sources keep their
trailing `\r` and are shown as-is (§7).

- **`lineEnding` is recorded, never consumed (T013 P2-07, accepted as
  a known limitation).** The snapshot records `lineEnding`, but no
  production path reads it — it is a diagnostic field only. A
  mixed line-ending file is recorded as `CRLF` if it contains any
  CRLF line.

## 5. Merge semantics follow git, not the project book's shorthand

- **Project book §8.2 example diff uses a bare `@@` hunk header**
  (no line ranges). The implementation strictly rejects a bare `@@`,
  because real git semantics reject it too (`git apply` does not
  accept that form). If the final review considers the shorthand
  acceptable, a separate task must relax the parser — this is not a
  bug to fix silently.
- **Adjacent-line edits are conflicts under git (T005).** The project
  book §8.2+§8.3 example pair (human edits line 1, agent edits line 2,
  with no unmodified line between them) produces a conflict in
  `git merge-file` (exit 1, one conflict block spanning lines 1–10),
  not a clean merge. The implementation follows git and ships a
  `CONFLICT` regression test for that pair. "Non-overlapping edits
  merge cleanly" in the plan and project book must be read as "edits
  separated by at least one unmodified line"; the 15 non-overlap cases
  in T010 all use separated lines.
- **T004-FIX01 scope edge (for T013 to note):** after the fix, a
  `\ No newline at end of file` marker following a *context* line is
  still refused by design, although git itself accepts an end-of-file
  context-line marker. This is out of scope for the fix; the diagnostic
  predicate (`diffNeedsHunkFinalMarker`) is retained for that case.

## 6. Concurrency: APPLIED counts are timing-dependent (T006, T010)

In the multi-process same-path race scenarios (T006 S7, T010
concurrent category), the number of `APPLIED` outcomes is timing
dependent: observed values are 0 or 1, never 2. The first exchanger can
be disturbed by the second exchanger's write before its own step-8
re-verification and then correctly reports `RECOVERY_REQUIRED`
(fail-closed), even though it "won" the exchange. All versions are
retained in every observed run.

Acceptance for these cases is therefore **"0 lost human content + final
state legal"**, not "exactly one APPLIED". Any reviewer or user who
expects a guaranteed single winner from a five-way concurrent commit is
expecting something this design does not promise.

Measured T010 results (evidence:
`06_runtime_evidence/t010-race/run-2026-12-02T21-58-53-879Z/repro-100.json`):

| Metric | Result |
|---|---|
| Cases passed | 100/100 |
| Human content lost | 0 |
| Conflict identification | 25/25 (100%) |
| Normal patch apply rate | 35/35 (100%) |
| By category | clean 20/20, stale 20/20, non-overlap 15/15, overlap 15/15, exchange-window 15/15, concurrent 10/10, unsupported 5/5 |

The 100 cases are deterministic regression fixtures with fixed IDs,
seeds, and writer barriers. They are not a statistical guarantee over
all real filesystems or concurrency schedules.

## 7. Reports: line numbers and CRLF display (T011)

- **Witness line numbers are merged-output line numbers** (the T005
  coordinate system), not per-file line numbers. Every conflict block
  in the HTML report says so next to the block.
- **CRLF content lines keep their trailing `\r`** and are displayed
  as-is in reports.
- **No headless browser exists on this machine.** No screenshots were
  produced and none were mocked: the evidence is the HTML files
  themselves (`06_runtime_evidence/t011-report/`, 0 external links,
  0 raw `<script` in all four evidence reports). The "narrow screen"
  form is the same responsive document (`@media (max-width:720px)` +
  `data-label` attributes, asserted by tests), not a separate render.
- **CLI wiring note (T011):** `src/cli/index.ts`'s old inline renderer
  was moved into `src/report/html.ts`; `inspect` now reads
  `witness.json` / `receipt.json` and delegates to the new renderer.
  The decision path (`cmdCheck` / `performCheck`) was not touched.
  Three old renderer tests in `tests/unit/cli.test.ts` now use real
  text hashes, because the new renderer fail-closed verifies hashes
  and the old constant fake hashes no longer pass.

## 8. Smaller recorded deviations

- **`snapshot.json` is an extra file (T003).** The per-patch directory
  contains `snapshot.json` in addition to the seven files listed in
  plan §3.3 (`base.bin`, `patch.diff`, `proposed.bin`, `current.bin`,
  `merged.bin`, `witness.json`, `receipt.json`, plus `recovery/`).
  §3.3 says the directory "contains" those files rather than "only"
  those files, and `base.bin` alone carries none of the
  `workspace_id` / `relative_path` / file-identity metadata, so the
  snapshot record could not be re-read without it. The store module
  documents the layout (`src/storage/store.ts`). For T013 to confirm
  as acceptable.
- **Unknown tools are `protected: false` (T008).** The Claude Code
  adapter classifies only `Read` / `Write` / `Edit` as supported. A
  `Write` that creates a brand-new file is reported unprotected with
  coverage `"new-file-create"` — there is no baseline to protect yet.
  Unknown tools are never blocked and never claimed as protected.
- **Two `fs.writeFile` calls exist inside `src/commit/` (T006
  clarification).** The T006 handover's claim of "no `fs.writeFile` in
  `src/commit/`" was inaccurate; the coordinator verified both sites
  are compliant: `linux.ts:433` writes a `.patchrace-candidate-*`
  staging file (`wx` exclusive creation, `0600`, fsync, read-back
  hash check), and `capability.ts:73` writes a capability-probe test
  file. No path writes the target directly; the target changes only
  through the guarded exchange.
- **T010 harness notes (not product defects).** Two harness bugs were
  fixed during T010 (`preparePatch` not passing `patchId`, so
  artefacts landed in the wrong directory; `findRepoRoot` miscounting
  one level under `dist/`). Re-running `npm run repro:100` rewrites
  `fixtures/schedules/INDEX.json`'s `generatedAt` timestamp (content
  unchanged); the file was restored to its committed state after the
  verified run. Oracle independence is enforced by vitest (the oracle
  test asserts its imports are exactly `["node:crypto"]`).
- **Recovery determination is whole-hash.** In T010, a human version
  counts as recovered only if its exact bytes appear in the target
  file or in that case's state directory.
- **The state-machine transition table is declarative only (T013
  P2-06, accepted as design).** `src/core/types.ts`
  `STATE_TRANSITIONS` / `isValidTransition` are asserted in tests but
  are not consulted at runtime by production flows; the invariants
  are enforced by control flow instead (`apply` re-checks READY
  immediately before committing, and there is no stale→commit path).
  T013 accepted this as design: the table plus its tests plus the
  100-case regression jointly cover the invariants, and no runtime
  table-lookup task is planned.
- **Crash residue: transient tmp files may remain (T013 P2-09,
  accepted as a known limitation).** The capability probe's tmp
  directory (inside the workspace) and the store's `.<name>.tmp-*`
  write files are cleaned up on every normal path (finally /
  rename), but a process crash mid-probe or mid-write can leave them
  behind. They are small transient files, and the store never treats
  a `.<name>.tmp-*` file as committed state.

## 9. T012 findings (this task)

- **`npm link` binary silently did nothing — FIXED in T012-FIX01
  (`69ff2ff`).** The package declares a `patchrace` bin
  (`dist/cli.js`), and `npm link` installs it (symlink verified at
  `~/.npm-global/bin/patchrace`), but invoking it used to print
  nothing and exit 0 — for `--version` and `--help` alike (0 bytes on
  stdout and stderr, exit 0), while `node dist/cli.js --version`
  from the repository printed `patchrace 0.1.0` correctly. Root cause:
  `src/cli/index.ts` `isEntryPoint()` compared the invoked path
  against the module's own path without resolving symlinks, so a
  symlinked invocation failed the check and `main()` never ran.
  Fix (T012-FIX01, `69ff2ff`): the invoked path is realpath'd before
  comparing, plus a same-file (dev+ino) check covering hard links
  and bind mounts; an unrecognised invocation that unmistakably IS
  this CLI now fails loudly (stderr + exit 20) instead of exiting 0
  silently. Verification: 8 new real-subprocess tests in
  `tests/integration/cli-entry.test.ts` (direct / relative /
  absolute / symlink / hard-link invocation; importing the module
  does not run main); full suite 339/339; real `npm link` /
  `npm unlink` end-to-end verified. The coordinator independently
  re-verified: a linked binary `--version` prints `patchrace 0.1.0`
  and `--help` prints normally, both exit 0. Original defect
  evidence (pre-fix): `06_runtime_evidence/t012-docs/npm-link-version.out`
  (0 bytes), `npm-link-help.out` (0 bytes), `npm-link.log`. T013
  (P2-04) accepted this as fixed; this section was updated by
  T013-FIX05.
- **The global npm bin directory is not on this shell's `PATH`.**
  `~/.npm-global/bin` is where `npm link` puts the binary, but it is
  not in the default `PATH` of this environment, so a linked binary
  still needs a `PATH` adjustment (or an absolute path) to run by
  bare name. `node dist/cli.js` remains the documented invocation.

## 10. What "0 lost human content" does and does not cover

It covers protected transactions on a probed filesystem, within the
v1.0 scope above. It does not cover: writes through unprotected
channels; files the adapters never saw; a direct OpenCode `patch`
write by a tool that ignored the before-hook refusal (§2 — reported
unprotected, never hidden, but the overwritten human version is not
recoverable); filesystems whose capability probe was never run; or a
host whose Git binary or Node runtime is compromised. The 100-case
suite measures the protected paths only.
