/**
 * PatchRace — OpenCode V2 server plugin (example entry point).
 *
 * Install: copy this directory to `<your-project>/.opencode/plugins/patchrace/`
 * (plugins under `.opencode/plugins/` load automatically; no config entry
 * is needed). Then build PatchRace once (`npm run build` in the PatchRace
 * repo) and adjust the relative import below to point at the adapter
 * module — the path here is correct when this directory lives inside the
 * PatchRace repo itself. OpenCode loads plugins with Bun, which resolves
 * the `.js` specifier below to the `.ts` source file.
 *
 * `@opencode/plugin` is provided by the OpenCode runtime, not by
 * PatchRace: PatchRace itself takes no new runtime dependency.
 *
 * What this plugin does (see `src/adapters/opencode-v2.ts` for the full
 * contract): it registers `execute.before` / `execute.after` tool hooks
 * that guard OpenCode's explicit single-file write tools (`read` captures
 * the baseline; `write`/`edit` are staged and redirected, then committed
 * through PatchRace; `patch`/`apply_patch` are refused outright in
 * `execute.before` — FIX-R1, R1 P0-01 — because a direct patch write
 * cannot be redirected to the staging file and cannot be protected).
 * A hook that throws rejects the tool call and OpenCode reports the
 * message to the model.
 *
 * What it does NOT protect (stated here so nobody mistakes coverage):
 * bash/shell, any MCP plugin tool, glob/grep/list/webfetch/task, and
 * every other tool pass through unprotected. `patch`/`apply_patch` are
 * refused outright (FIX-R1). Multi-file patches are refused outright.
 * See README.md in this directory.
 */

import { Plugin } from "@opencode/plugin";
import {
  registerPatchRaceHooks,
  type OpenCodePluginContext,
} from "../../../src/adapters/opencode-v2.js";

export default Plugin.define({
  id: "patchrace",
  async setup(ctx) {
    // The real plugin context carries a richer event type than the
    // adapter's structural one; the cast is the documented seam between
    // the OpenCode runtime types and the adapter's minimal hook shape.
    // `ctx.location.directory` is the project directory the plugin
    // guards; without it setup throws instead of loading unconfigured.
    await registerPatchRaceHooks(ctx as unknown as OpenCodePluginContext, {
      workspaceRoot: ctx.location.directory,
    });
  },
});
