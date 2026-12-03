# PatchRace — OpenCode V2 plugin (example)

Guards OpenCode's explicit single-file write tools with PatchRace:
a read captures the baseline, a write/edit is staged and redirected
and then committed through PatchRace. `patch` / `apply_patch` are
refused outright (FIX-R1, final review R1 P0-01): a patch writes the
target directly and cannot be redirected to the staging file, so no
direct patch write can be protected. A stale base is refused; the
target file is never blindly overwritten.

## Install

1. Copy this directory to `<your-project>/.opencode/plugins/patchrace/`.
   Plugins under `.opencode/plugins/` load automatically — no config
   entry is needed.
2. Build PatchRace once (`npm run build` in the PatchRace repo) and
   adjust the relative import in `index.ts` to point at the adapter
   module. The path in the example is correct when this directory lives
   inside the PatchRace repo itself. OpenCode loads plugins with Bun,
   which resolves the `.js` specifier to the `.ts` source file.
3. `@opencode/plugin` is provided by the OpenCode runtime, not by
   PatchRace: PatchRace takes no new runtime dependency.
4. Restart OpenCode. The first `read` of a file captures its PatchRace
   baseline; later writes to that file are checked against it.

## Protected tools

- `read` — captures the baseline snapshot (the read itself is unchanged).
- `write`, `edit` — staged, redirected to a PatchRace staging file,
  then committed through the atomic commit provider. Only a `READY`
  freshness check reaches the target.
- `patch`, `apply_patch` — REFUSED outright in `execute.before`
  (`patch-direct-refused`). Patch paths are workspace-relative and
  cannot name the out-of-workspace staging file, so a direct patch
  write cannot be protected; the after hook never verifies one and
  never issues a receipt. Use `write` / `edit` for the same change.

## Explicitly NOT protected

- `bash` / `shell`, any MCP plugin tool, `glob`, `grep`, `list`,
  `webfetch`, `task`, `todowrite`, and every other tool. These pass
  through unprotected and are marked as such in the tool result
  metadata (`result.metadata.patchrace`, `protected: false`). Shell and
  MCP writes bypass PatchRace entirely: close or restrict those
  channels if you need them covered.
- Multi-file patches, `*** Add File:`, `*** Delete File:`, and
  `*** Move to:` (rename) sections are refused outright — along with
  every other patch call since FIX-R1 (see below).

## `patch` / `apply_patch` are refused (FIX-R1, R1 P0-01)

For `write`/`edit` the staging redirect plus the provider's
re-verification closes the window between the freshness check and the
write. For `patch` no redirect is possible (patch paths are
workspace-relative and cannot name the out-of-workspace staging file),
so a direct patch write would leave that window open: an *external*
write landing after the before-hook check but before the tool's own
write cannot be distinguished from the final bytes, and could be
silently overwritten. In v1.0.0 this was a documented residual window
with a `TOOL_APPLIED_VERIFIED` receipt; the final review (R1, P0-01)
ruled that a documented dangerous window is not an eliminated window.
FIX-R1 therefore refuses every `patch` / `apply_patch` call in
`execute.before` before touching the target, and the after hook never
verifies a direct patch write and never issues a receipt — even a
target holding exactly the staged proposal is reported unprotected
(`patch-direct-unprotected`, `protected: false`). Use `edit` / `write`
for guarded writes. See `KNOWN_LIMITATIONS.md` §2 and
`01_spec/SPEC_AMENDMENT_A_OPENCODE_PATCH_REFUSAL.md` in the PatchRace
repo.

## Verdicts

After every guarded tool call the result carries
`metadata.patchrace`: `{ protected, coverage, tool, hook,
relativePath?, snapshotId?, baseSha256?, patchId?, receipt? }`.
Refusals in `execute.before` reject the tool call and OpenCode shows
the reason to the model as the tool error.
