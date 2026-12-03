/**
 * P037-T007 — CLI unit tests (Vitest).
 *
 * Coverage (plan §5 T007 + task card):
 * - argument parsing: commands, positionals, `--flag value` / `--flag=value`,
 *   boolean flags, `-h`, `--` terminator, unknown flags, missing values;
 * - forbidden override shortcuts: `--force` / `--ours` / `--theirs` are
 *   fatal usage errors (exit 20), never an override;
 * - receipt construction (`src/core/receipt.ts`): frozen
 *   `patchrace.receipt/1` shape, dedup of recoverable versions, optional
 *   hash fields present only when supplied, check-receipt mapping,
 *   fail-closed validation;
 * - static inspect HTML rendering: decision banner, conflict blocks,
 *   HTML escaping (no script injection), no external URLs;
 * - exit-code table (book §7.2) and decision -> exit-code mapping.
 *
 * No subprocesses here: the full command flows run against the real
 * built CLI in `tests/integration/cli.test.ts`.
 */
import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import {
  CLI_VERSION,
  CliError,
  escapeHtml,
  parseArgs,
  renderInspectHtml,
} from "../../src/cli/index.js";
import { sha256Text } from "../../src/core/hash.js";
import {
  buildReceipt,
  isValidReceipt,
  receiptForCheck,
} from "../../src/core/receipt.js";
import {
  EXIT_CODES,
  SCHEMA_CHECK,
  exitCodeForDecision,
  type CheckResult,
} from "../../src/core/types.js";

const BASE_SHA = "a".repeat(64);
const CURRENT_SHA = "b".repeat(64);
const PROPOSED_SHA = "c".repeat(64);

function readyCheck(): CheckResult {
  return {
    decision: "READY",
    baseSha256: BASE_SHA,
    currentSha256: BASE_SHA,
    proposedSha256: PROPOSED_SHA,
    targetUnchanged: true,
    conflicts: [],
  };
}

describe("parseArgs", () => {
  it("parses command, positionals, and --flag value / --flag=value forms", () => {
    const args = parseArgs([
      "prepare",
      "--snapshot",
      "pr_abc",
      "--patch=changes.diff",
      "--workspace",
      "/tmp/ws",
    ]);
    expect(args.command).toBe("prepare");
    expect(args.positionals).toEqual([]);
    expect(args.flags.get("snapshot")).toBe("pr_abc");
    expect(args.flags.get("patch")).toBe("changes.diff");
    expect(args.flags.get("workspace")).toBe("/tmp/ws");
  });

  it("parses boolean flags and positionals (recovery list)", () => {
    const args = parseArgs(["recovery", "list", "--patch", "pp_1", "--json"]);
    expect(args.command).toBe("recovery");
    expect(args.positionals).toEqual(["list"]);
    expect(args.flags.get("patch")).toBe("pp_1");
    expect(args.flags.get("json")).toBe(true);
  });

  it("treats -h as --help and stops flag parsing after --", () => {
    expect(parseArgs(["-h"]).flags.get("help")).toBe(true);
    const args = parseArgs(["read", "--", "--force"]);
    expect(args.command).toBe("read");
    expect(args.positionals).toEqual(["--force"]);
  });

  it("rejects unknown flags with exit 20", () => {
    try {
      parseArgs(["check", "pp_1", "--bogus"]);
      expect.unreachable("expected CliError");
    } catch (err) {
      expect(err).toBeInstanceOf(CliError);
      expect((err as CliError).code).toBe("UNKNOWN_FLAG");
      expect((err as CliError).exitCode).toBe(20);
    }
  });

  it("rejects a missing value for a value flag with exit 20", () => {
    try {
      parseArgs(["prepare", "--snapshot"]);
      expect.unreachable("expected CliError");
    } catch (err) {
      expect(err).toBeInstanceOf(CliError);
      expect((err as CliError).code).toBe("USAGE");
      expect((err as CliError).exitCode).toBe(20);
    }
  });

  it.each(["force", "ours", "theirs"])(
    "rejects --%s as a forbidden override shortcut (exit 20)",
    (flag) => {
      try {
        parseArgs(["apply", "pp_1", "--confirm", `--${flag}`]);
        expect.unreachable("expected CliError");
      } catch (err) {
        expect(err).toBeInstanceOf(CliError);
        expect((err as CliError).code).toBe("FORBIDDEN_FLAG");
        expect((err as CliError).exitCode).toBe(20);
        expect((err as Error).message).toContain(`--${flag}`);
      }
    },
  );

  it("rejects --force=value form too", () => {
    try {
      parseArgs(["apply", "pp_1", "--force=true"]);
      expect.unreachable("expected CliError");
    } catch (err) {
      expect((err as CliError).code).toBe("FORBIDDEN_FLAG");
    }
  });
});

describe("receipt construction (src/core/receipt.ts)", () => {
  it("builds a patchrace.receipt/1 receipt with all §7.1 fields", () => {
    const receipt = buildReceipt({
      patchId: "pp_1",
      decision: "OK",
      baseSha256: BASE_SHA,
      observedSha256: BASE_SHA,
      appliedSha256: PROPOSED_SHA,
      displacedSha256: BASE_SHA,
      targetUnchanged: false,
      recoverableVersions: [BASE_SHA, PROPOSED_SHA],
      provider: "linux-renameat2",
    });
    expect(receipt.schema).toBe("patchrace.receipt/1");
    expect(receipt.patchId).toBe("pp_1");
    expect(receipt.decision).toBe("OK");
    expect(receipt.appliedSha256).toBe(PROPOSED_SHA);
    expect(receipt.displacedSha256).toBe(BASE_SHA);
    expect(receipt.targetUnchanged).toBe(false);
    expect(receipt.recoverableVersions).toEqual([BASE_SHA, PROPOSED_SHA]);
    expect(receipt.provider).toBe("linux-renameat2");
    expect(Number.isNaN(Date.parse(receipt.createdAt))).toBe(false);
    expect(isValidReceipt(receipt)).toBe(true);
  });

  it("deduplicates recoverableVersions and omits unset optional hashes", () => {
    const receipt = buildReceipt({
      patchId: "pp_1",
      decision: "STALE_BASE_CONFLICT",
      baseSha256: BASE_SHA,
      observedSha256: CURRENT_SHA,
      targetUnchanged: true,
      recoverableVersions: [BASE_SHA, CURRENT_SHA, BASE_SHA, PROPOSED_SHA, CURRENT_SHA],
      provider: "cli",
    });
    expect(receipt.recoverableVersions).toEqual([BASE_SHA, CURRENT_SHA, PROPOSED_SHA]);
    expect("appliedSha256" in receipt).toBe(false);
    expect("displacedSha256" in receipt).toBe(false);
    expect(isValidReceipt(receipt)).toBe(true);
  });

  it("maps a check result to a refusal receipt (observed = current, decision = check decision)", () => {
    const check: CheckResult = {
      decision: "STALE_BASE_CONFLICT",
      baseSha256: BASE_SHA,
      currentSha256: CURRENT_SHA,
      proposedSha256: PROPOSED_SHA,
      targetUnchanged: true,
      conflicts: [
        {
          id: "conflict-1",
          startLine: 2,
          endLine: 8,
          base: ["old"],
          current: ["user"],
          agent: ["agent"],
        },
      ],
    };
    const receipt = receiptForCheck("pp_1", check);
    expect(receipt.decision).toBe("STALE_BASE_CONFLICT");
    expect(receipt.observedSha256).toBe(CURRENT_SHA);
    expect(receipt.targetUnchanged).toBe(true);
    expect(receipt.recoverableVersions).toEqual([BASE_SHA, CURRENT_SHA, PROPOSED_SHA]);
    expect(receipt.provider).toBe("cli");
    expect(isValidReceipt(receipt)).toBe(true);
  });

  it("falls back to the base hash as observed when no current hash was read", () => {
    const receipt = receiptForCheck("pp_1", readyCheck());
    expect(receipt.decision).toBe("READY");
    expect(receipt.observedSha256).toBe(BASE_SHA);
  });

  it("isValidReceipt fails closed on wrong schema, bad hashes, and missing fields", () => {
    const good = buildReceipt({
      patchId: "pp_1",
      decision: "OK",
      baseSha256: BASE_SHA,
      observedSha256: BASE_SHA,
      targetUnchanged: true,
      recoverableVersions: [BASE_SHA],
      provider: "cli",
    });
    expect(isValidReceipt({ ...good, schema: "patchrace.receipt/2" })).toBe(false);
    expect(isValidReceipt({ ...good, baseSha256: "xyz" })).toBe(false);
    expect(isValidReceipt({ ...good, appliedSha256: "not-a-hash" })).toBe(false);
    expect(isValidReceipt({ ...good, recoverableVersions: [BASE_SHA, "zz"] })).toBe(false);
    const { provider: _dropped, ...noProvider } = good;
    expect(isValidReceipt(noProvider)).toBe(false);
    expect(isValidReceipt(null)).toBe(false);
    expect(isValidReceipt("receipt")).toBe(false);
  });
});

describe("renderInspectHtml", () => {
  it("renders the conflict banner, block, and all three versions", () => {
    const html = renderInspectHtml({
      patchId: "pp_1",
      relativePath: "src/total.ts",
      decision: "STALE_BASE_CONFLICT",
      baseSha256: sha256Text("base\n"),
      currentSha256: sha256Text("current\n"),
      proposedSha256: sha256Text("proposed\n"),
      conflicts: [
        {
          id: "conflict-1",
          startLine: 2,
          endLine: 8,
          base: ["  return a;"],
          current: ["  return b;"],
          agent: ["  return c;"],
        },
      ],
      baseText: "base\n",
      currentText: "current\n",
      proposedText: "proposed\n",
      recoveryFiles: ["displaced-aaaa.bin"],
    });
    expect(html).toContain("PATCH REJECTED — STALE BASE CONFLICT");
    expect(html).toContain("conflict-1");
    expect(html).toContain("lines 2–8");
    expect(html).toContain("return b;");
    expect(html).toContain("displaced-aaaa.bin");
    expect(html).toContain(sha256Text("base\n"));
  });

  it("escapes file content: no script injection, no external URLs", () => {
    const evil = "<script>alert(1)</script><img src=x onerror=alert(2)>";
    const html = renderInspectHtml({
      patchId: "pp_1",
      relativePath: "src/total.ts",
      decision: "READY",
      baseSha256: sha256Text(evil),
      currentSha256: sha256Text(evil),
      proposedSha256: sha256Text(evil),
      conflicts: [],
      baseText: evil,
      currentText: evil,
      proposedText: evil,
      recoveryFiles: [],
    });
    expect(html).not.toContain("<script>alert(1)</script>");
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(html).not.toContain("http://");
    expect(html).not.toContain("https://");
    expect(html).toContain("READY — BASE STILL VALID");
  });

  it("shows the merged candidate only when one is supplied", () => {
    const withCandidate = renderInspectHtml({
      patchId: "pp_1",
      relativePath: "src/total.ts",
      decision: "STALE_BASE_CLEAN_REBASE",
      baseSha256: sha256Text("base\n"),
      currentSha256: sha256Text("current\n"),
      proposedSha256: sha256Text("proposed\n"),
      conflicts: [],
      baseText: "base\n",
      currentText: "current\n",
      proposedText: "proposed\n",
      mergedText: "merged\n",
      recoveryFiles: [],
    });
    expect(withCandidate).toContain("Merged candidate (not applied)");
    expect(withCandidate).toContain("merged");
    const withoutCandidate = renderInspectHtml({
      patchId: "pp_1",
      relativePath: "src/total.ts",
      decision: "READY",
      baseSha256: sha256Text("base\n"),
      currentSha256: sha256Text("base\n"),
      proposedSha256: sha256Text("proposed\n"),
      conflicts: [],
      baseText: "base\n",
      currentText: "base\n",
      proposedText: "proposed\n",
      recoveryFiles: [],
    });
    expect(withoutCandidate).not.toContain("Merged candidate");
  });

  it("escapeHtml escapes all five HTML-significant characters", () => {
    expect(escapeHtml(`&<>"'`)).toBe("&amp;&lt;&gt;&quot;&#39;");
  });

  it("refuses a witness whose decision does not match the report decision (T013-FIX02)", () => {
    // Fail-closed validation is NOT weakened by the stale-witness fix:
    // a witness staged for a conflict must never render under a READY
    // report. The fix deletes the stale file in performCheck; the
    // renderer still refuses a mismatched witness when one is supplied.
    expect(() =>
      renderInspectHtml({
        patchId: "pp_1",
        relativePath: "src/total.ts",
        decision: "READY",
        baseSha256: sha256Text("base\n"),
        currentSha256: sha256Text("base\n"),
        proposedSha256: sha256Text("proposed\n"),
        conflicts: [],
        witness: {
          schema: "patchrace.witness/1",
          decision: "STALE_BASE_CONFLICT",
          conflictCount: 0,
          mergedSha256: sha256Text("merged\n"),
          conflicts: [],
        },
        baseText: "base\n",
        currentText: "base\n",
        proposedText: "proposed\n",
        recoveryFiles: [],
      }),
    ).toThrow(/does not match report decision/);
  });
});

describe("exit codes (book §7.2)", () => {
  it("freezes the exit-code table", () => {
    expect(EXIT_CODES).toEqual({
      APPLIED: 0,
      STALE_BASE: 10,
      CONFLICT: 11,
      UNSUPPORTED: 12,
      PATH_REJECTED: 13,
      RECOVERY_REQUIRED: 14,
      INTERNAL_ERROR: 20,
    });
  });

  it("maps every check decision to its exit code", () => {
    expect(exitCodeForDecision("READY")).toBe(0);
    expect(exitCodeForDecision("STALE_BASE")).toBe(10);
    expect(exitCodeForDecision("STALE_BASE_CLEAN_REBASE")).toBe(10);
    expect(exitCodeForDecision("STALE_BASE_CONFLICT")).toBe(11);
    expect(exitCodeForDecision("UNSUPPORTED")).toBe(12);
  });

  it("uses the patchrace.check/1 schema literal", () => {
    expect(SCHEMA_CHECK).toBe("patchrace.check/1");
  });
});

describe("CLI version", () => {
  it("matches package.json", async () => {
    const pkg = JSON.parse(
      await readFile(new URL("../../package.json", import.meta.url), "utf8"),
    ) as { version: string };
    expect(CLI_VERSION).toBe(pkg.version);
  });
});
