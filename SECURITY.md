# SECURITY.md — PatchRace (P037) v1.0.0

## Security boundary (what PatchRace actually guarantees)

PatchRace protects **one thing**: a single-file patch transaction that
goes through the CLI or one of the two supported adapters, on a local
filesystem whose atomic-commit capability has been probed and passed.

The guarantee, in the project's own words (project book §3.3):

> "0 lost human content" means that after any operation, every human
> version written so far is still recoverable from the target file or
> from the PatchRace recovery area — never silently destroyed. For a
> normal stale-base refusal, the target file must stay byte-for-byte
> unchanged.

Concretely, for a protected transaction:

1. The agent's patch is bound to an immutable baseline snapshot
   (`base.bin` + SHA-256). A patch that does not reference a snapshot
   cannot be applied.
2. At check time, `SHA256(current)` must equal `SHA256(base)` or the
   patch is refused; the target file is not written.
3. If the baseline is stale, PatchRace computes a three-way merge
   (`git merge-file -p --diff3`) and either offers a merge candidate
   (`STALE_BASE_CLEAN_REBASE`, never auto-applied) or reports numbered
   conflict blocks (`STALE_BASE_CONFLICT`).
4. A commit goes through the probed atomic provider (Linux:
   `renameat2(RENAME_EXCHANGE)`), the displaced version is hashed and
   kept in `recovery/`, and the commit is verified after the fact. If
   the displaced version is not the expected base, PatchRace rolls back;
   if rollback fails it enters `RECOVERY_REQUIRED` and keeps every
   version instead of reporting success.
5. There is no `--force`, `--ours`, or `--theirs` flag anywhere in the
   CLI. Stale or conflicting patches are never auto-resolved.

## What is explicitly out of scope

Read `KNOWN_LIMITATIONS.md` for the full list. The short version:

- **Unprotected write channels.** Bash / shell, PowerShell, any MCP
  plugin tool, `glob`, editors, IDE extensions, and any other direct
  file writer are **not** intercepted. If a channel is not routed
  through PatchRace, it can still overwrite a file. Close or restrict
  those channels if you need them covered; PatchRace will not pretend
  they are covered.
- **OpenCode `patch` / `apply_patch` are refused outright (FIX-R1).**
  A patch writes the target directly and cannot be redirected to the
  staging file, so no direct patch write can be protected: the
  before hook refuses every patch call before touching the target, and
  the after hook never verifies one and never issues a receipt. Use
  `edit` / `write`.
- **Windows.** `ReplaceFileW` is **not tested** (no Windows host in this
  environment). On Windows, or on any filesystem whose capability probe
  fails, live apply is disabled (`STAGED_ONLY`).
- **Scope limits.** Single file per transaction; UTF-8 text only (max
  5 MiB file, 1 MiB diff); no binary files, no renames/deletes, no
  symlinks or hardlinks, no multi-file atomicity, no network or cloud
  filesystems. Multi-file diffs, binary patches, and path escapes are
  refused.
- **The commit provider is only as good as its probe.** The Linux probe
  passed 8/8 on one machine, one overlayfs mount, one kernel version
  (T001). It is not a claim about all Linux filesystems or kernels.

## Threat model (summary)

The frozen threat model is `docs/THREAT_MODEL.md` (T002). The threats
PatchRace is built against:

| Threat | Defence |
|---|---|
| Agent applies a patch built from a stale read, overwriting human edits | SHA-256 baseline check before commit; stale base refused, target unchanged |
| A write lands between the freshness check and the commit | Atomic exchange + displaced-version hash verification + rollback; `RECOVERY_REQUIRED` if rollback fails |
| A malicious or malformed diff escapes the workspace (`../`, absolute paths, symlink) | Path policy: workspace-relative only, symlink/hardlink refused, multi-file and binary diffs refused |
| A patch partially applies and corrupts the file | Diffs are validated with `git apply --check` and applied only to a temp copy; `git apply --reject` is never used |
| A bad merge silently picks one side | Conflicts are reported with numbered blocks and a witness; no auto `ours`/`theirs` |
| Snapshot or recovery material leaks to other local users | State dirs `0700`, state files `0600`; state never written into a Git-tracked area |
| Source code or hashes leave the machine | No network calls, no telemetry, no accounts, no cloud storage (see Privacy) |

Threats PatchRace does **not** defend against: a compromised Git binary
or Node runtime on the host; a user who deliberately runs an unprotected
write channel; concurrent writes to a file that no adapter and no CLI
call ever touches; filesystems that lie about atomic rename; and any
attack that requires the agent model itself to be trustworthy (PatchRace
checks bytes, not intentions).

## Privacy

- **Local-first.** All snapshots, patches, receipts, and recovery
  copies live in the local state directory
  (`$XDG_STATE_HOME/patchrace/<workspace-hash>/`, default
  `~/.local/state/patchrace/<workspace-hash>/`). Nothing is uploaded.
- **No telemetry, no crash reporting, no accounts, no cloud database,
  no LLM at runtime.** PatchRace makes no network calls at all: a
  source audit in T012 found no `fetch`, `http.request`, `WebSocket`,
  or DNS use in `src/` or `scripts/`, and the core flow
  (read → prepare → check → apply) was run inside a network namespace
  with no network interfaces (`unshare -n`) and completed normally.
  Evidence: `06_runtime_evidence/t012-docs/smoke-run.log`.
- **Permissions.** State directories are created `0700` and state
  files `0600`, enforced explicitly in code (`src/storage/store.ts`),
  not left to umask; verified on real state files in the T012 smoke
  run.
- **Deletion.** `patchrace delete <patch-id> --confirm` removes one
  patch record. Deleting the whole state directory removes everything.
  Recovery material is never auto-deleted by PatchRace; you delete it.
- **Reports.** HTML witness reports are static files with no external
  scripts, fonts, or network requests, and all source snippets are
  HTML-escaped (T011 verified: 0 external links, 0 raw `<script` in
  the evidence reports).

## Supported versions

v1.0.0 is the only version. There is no prior release and no security
patch history. The independent review (T013) is complete — P0 0, and
all 3 P1 findings were fixed and passed independent re-verification —
and the release freeze (T014) is complete. But no final review verdict
(`FINAL_VERDICT: PASS`) has been issued yet: the R1 final review has
not taken place. Do not treat v1.0.0 as a reviewed, production-hardened
release.

## Reporting a vulnerability

This is a research prototype with no public deployment and no
maintained security contact. If you find a vulnerability:

1. Do not open a public issue with exploit details.
2. Record it in `KNOWN_LIMITATIONS.md` style: exact reproduction
   steps, the file and function involved, what you expected to be
   refused or preserved, and what actually happened.
3. Hand the report to the project coordinator (the T013 independent
   review is the designated place for findings of this kind).

Known issues found during construction are already listed in
`KNOWN_LIMITATIONS.md`, including the former OpenCode `patch` residual
window (T009; closed in FIX-R1 by refusing patch direct writes — see
`KNOWN_LIMITATIONS.md` §2). The `npm link` binary silently doing nothing (T012 finding)
was fixed in T012-FIX01 — see `KNOWN_LIMITATIONS.md` §9.
