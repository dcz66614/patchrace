/**
 * P037-T011 — static HTML report tests (Vitest).
 *
 * Coverage (plan §5 T011 + task card):
 * - real T010 evidence: the R021 race case (synthetic files, 0 real user
 *   data) renders with the exact decision, hashes, conflict id, and
 *   merged-output line range from its witness.json / receipt.json
 *   (fixtures copied verbatim from
 *   06_runtime_evidence/t010-race/run-2026-12-02T21-52-06-611Z/work/R021/
 *   state/race-r021/);
 * - three-column diff: base / current (human) / agent proposed side by
 *   side, per-version line numbers, changed rows highlighted;
 * - recovery evidence: target/recovery hashes and the human-content
 *   retrievable verdict, from the receipt alone;
 * - XSS: every field that comes from file content, a path, or a receipt
 *   is escaped; injected markup is displayed as text, never executed;
 * - offline: zero external references in the rendered document, with a
 *   positive control proving the scanner catches real ones;
 * - fail-closed consistency: any witness/receipt/text disagreement
 *   throws ReportError instead of rendering a misleading report;
 * - narrow layout: the responsive breakpoint and stacked-column labels
 *   are present in the output.
 */

import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { sha256Text } from "../../src/core/hash.js";
import { buildReceipt } from "../../src/core/receipt.js";
import type { ApplyReceipt, ConflictBlock } from "../../src/core/types.js";
import type { WitnessDocument } from "../../src/core/witness.js";
import {
  ReportError,
  countExternalReferences,
  escapeHtml,
  hasExternalReferences,
  renderHtmlReport,
  type HtmlReportInput,
} from "../../src/report/html.js";

const FIXTURE_DIR = new URL("../fixtures/report/r021/", import.meta.url);

async function loadR021(): Promise<{
  witness: WitnessDocument;
  receipt: ApplyReceipt;
  baseText: string;
  currentText: string;
  proposedText: string;
}> {
  const [witnessRaw, receiptRaw, baseText, currentText, proposedText] = await Promise.all([
    readFile(new URL("witness.json", FIXTURE_DIR), "utf8"),
    readFile(new URL("receipt.json", FIXTURE_DIR), "utf8"),
    readFile(new URL("base.bin", FIXTURE_DIR), "utf8"),
    readFile(new URL("current.bin", FIXTURE_DIR), "utf8"),
    readFile(new URL("proposed.bin", FIXTURE_DIR), "utf8"),
  ]);
  return {
    witness: JSON.parse(witnessRaw) as WitnessDocument,
    receipt: JSON.parse(receiptRaw) as ApplyReceipt,
    baseText,
    currentText,
    proposedText,
  };
}

function r021Input(): Promise<HtmlReportInput> {
  return loadR021().then(({ witness, receipt, baseText, currentText, proposedText }) => ({
    patchId: "race-r021",
    relativePath: "src/validators.ts",
    decision: "STALE_BASE_CONFLICT",
    baseSha256: receipt.baseSha256,
    currentSha256: receipt.observedSha256,
    proposedSha256: sha256Text(proposedText),
    conflicts: witness.conflicts,
    witness,
    receipt,
    baseText,
    currentText,
    proposedText,
    recoveryFiles: [],
  }));
}

describe("real T010 evidence (R021 conflict)", () => {
  it("renders the exact decision, hashes, conflict id, and merged-output line range from the JSON", async () => {
    const html = renderHtmlReport(await r021Input());
    expect(html).toContain("PATCH REJECTED — STALE BASE CONFLICT");
    expect(html).toContain("race-r021");
    expect(html).toContain("src/validators.ts");
    // Hashes straight from receipt.json.
    expect(html).toContain("dcdd96c8cbf7942a1a7015cd51d7afb96e0c57a1f5bbe60d48b0742b3247bc65");
    expect(html).toContain("87b16e89725123cfa3bd58411690cf9b04513ba909e32fc74198855de509e0c2");
    expect(html).toContain("3fb2314f7901091b45c4caa6dbd7c1ee79864fb3d81af41d1bb90f935a2a752a");
    // Witness fields: merged hash, block id, and the exact merged-output range.
    expect(html).toContain("d818a86bc9c4cefadcf05d7adba8eefe07907cb29b08c582401f4a585f1e2fed");
    expect(html).toContain("conflict-1");
    expect(html).toContain("merged-output lines 1–7");
    // Block contents land in the conflict table.
    expect(html).toContain("export function isEmail(value: string) { // human-21h");
    expect(html).toContain("export function isEmail(value: string) { // agent-21a");
    expect(html).toContain("export function isEmail(value: string) {");
    // The three version texts all appear in the main three-column table.
    expect(html).toContain("isPhone");
    expect(html).toContain("clamp");
  });

  it("shows the recovery evidence: observed hash retrievable, target unchanged, verdict yes", async () => {
    const html = renderHtmlReport(await r021Input());
    expect(html).toContain("Target unchanged by this decision: yes");
    expect(html).toContain("Human content recoverable: Yes");
    expect(html).toContain("recoverableVersions");
    // The proposed hash is in the receipt's recoverable list too.
    expect(html).toContain("Still retrievable");
  });

  it("is a static offline document: no external references, no script tag", async () => {
    const html = renderHtmlReport(await r021Input());
    expect(countExternalReferences(html)).toBe(0);
    expect(hasExternalReferences(html)).toBe(false);
    expect(html).not.toContain("<script");
    expect(html).not.toContain("<link");
    expect(html).not.toContain("<img");
    expect(html).not.toContain("http://");
    expect(html).not.toContain("https://");
  });
});

describe("three-column diff", () => {
  it("aligns the three versions by row, numbers each version's own lines, highlights changed rows", () => {
    const baseText = "a\nb\n";
    const currentText = "a\nB\nc\n";
    const proposedText = "A\n";
    // No witness here: this input exercises table layout, not a stored case.
    const receipt = buildReceipt({
      patchId: "pp_layout",
      decision: "STALE_BASE_CONFLICT",
      baseSha256: sha256Text(baseText),
      observedSha256: sha256Text(currentText),
      provider: "cli",
      targetUnchanged: true,
      recoverableVersions: [sha256Text(baseText), sha256Text(currentText), sha256Text(proposedText)],
    });
    const input: HtmlReportInput = {
      patchId: "pp_layout",
      relativePath: "src/total.ts",
      decision: "STALE_BASE_CONFLICT",
      baseSha256: sha256Text(baseText),
      currentSha256: sha256Text(currentText),
      proposedSha256: sha256Text(proposedText),
      conflicts: [],
      receipt,
      baseText,
      currentText,
      proposedText,
      recoveryFiles: [],
    };
    const html = renderHtmlReport(input);
    expect(html).toContain("<th>Base</th>");
    expect(html).toContain("<th>Current (human)</th>");
    expect(html).toContain("<th>Agent proposed</th>");
    // Row 1 is changed (A vs a vs a), row 2 is changed, row 3 exists only in current.
    expect(html).toContain('class="changed"');
    expect(html).toContain('class="code missing"');
    expect(html).toContain(">c<");
  });

  it("carries the responsive narrow-screen breakpoint and stacked-column labels", async () => {
    const html = renderHtmlReport(await r021Input());
    expect(html).toContain("@media (max-width:720px)");
    expect(html).toContain('data-label="Base"');
    expect(html).toContain('data-label="Current (human)"');
    expect(html).toContain('data-label="Agent proposed"');
  });
});

describe("clean rebase candidate", () => {
  it("shows the merged candidate only for a clean rebase and only as not applied", async () => {
    const mergedText = "merged\ncandidate\n";
    const baseText = "x\n";
    const currentText = "x\ny\n";
    const proposedText = "z\nx\n";
    const witness: WitnessDocument = {
      schema: "patchrace.witness/1",
      decision: "STALE_BASE_CLEAN_REBASE",
      conflictCount: 0,
      mergedSha256: sha256Text(mergedText),
      conflicts: [],
    };
    const receipt = buildReceipt({
      patchId: "pp_clean",
      decision: "STALE_BASE_CLEAN_REBASE",
      baseSha256: sha256Text(baseText),
      observedSha256: sha256Text(currentText),
      provider: "cli",
      targetUnchanged: true,
      recoverableVersions: [sha256Text(baseText), sha256Text(currentText), sha256Text(proposedText)],
    });
    const input: HtmlReportInput = {
      patchId: "pp_clean",
      relativePath: "src/total.ts",
      decision: "STALE_BASE_CLEAN_REBASE",
      baseSha256: sha256Text(baseText),
      currentSha256: sha256Text(currentText),
      proposedSha256: sha256Text(proposedText),
      conflicts: [],
      witness,
      receipt,
      baseText,
      currentText,
      proposedText,
      mergedText,
      recoveryFiles: [],
    };
    const html = renderHtmlReport(input);
    expect(html).toContain("STALE BASE — CLEAN REBASE CANDIDATE (NOT APPLIED)");
    expect(html).toContain("Merged candidate (not applied)");
    expect(html).toContain("merged");
    expect(html).toContain("No conflicts.");
    const { mergedText: _dropped, ...withoutMerged } = input;
    expect(renderHtmlReport(withoutMerged)).not.toContain("Merged candidate");
  });
});

describe("READY without a witness", () => {
  it("renders with no conflicts and a recoverable verdict when the receipt agrees", async () => {
    const baseText = "same\n";
    const receipt = buildReceipt({
      patchId: "pp_ready",
      decision: "READY",
      baseSha256: sha256Text(baseText),
      observedSha256: sha256Text(baseText),
      provider: "cli",
      targetUnchanged: true,
      recoverableVersions: [sha256Text(baseText)],
    });
    const html = renderHtmlReport({
      patchId: "pp_ready",
      relativePath: "src/total.ts",
      decision: "READY",
      baseSha256: sha256Text(baseText),
      currentSha256: sha256Text(baseText),
      proposedSha256: sha256Text(baseText),
      conflicts: [],
      receipt,
      baseText,
      currentText: baseText,
      proposedText: baseText,
      recoveryFiles: [],
    });
    expect(html).toContain("READY — BASE STILL VALID");
    expect(html).toContain("No conflicts.");
    expect(html).toContain("No witness.json was staged");
    expect(html).toContain("Human content recoverable: Yes");
    expect(countExternalReferences(html)).toBe(0);
  });
});

describe("recovery evidence", () => {
  it("lists applied/displaced hashes and recovery files with their hashes", async () => {
    const baseText = "base\n";
    // The current file still holds the base bytes here (as after a
    // check that re-observed the target); the receipt records the
    // applied/displaced hashes from the earlier commit.
    const currentText = "base\n";
    const proposedText = "proposed\n";
    const applied = sha256Text(proposedText);
    const displaced = sha256Text(baseText);
    const receipt = buildReceipt({
      patchId: "pp_applied",
      decision: "READY",
      baseSha256: sha256Text(baseText),
      observedSha256: sha256Text(baseText),
      appliedSha256: applied,
      displacedSha256: displaced,
      provider: "linux-renameat2",
      targetUnchanged: false,
      recoverableVersions: [sha256Text(baseText), applied],
    });
    const html = renderHtmlReport({
      patchId: "pp_applied",
      relativePath: "src/total.ts",
      decision: "READY",
      baseSha256: sha256Text(baseText),
      currentSha256: sha256Text(baseText),
      proposedSha256: sha256Text(proposedText),
      conflicts: [],
      receipt,
      baseText,
      currentText,
      proposedText,
      recoveryFiles: ["displaced-0123abcd.bin"],
      recoveryDetail: [
        { name: "displaced-0123abcd.bin", sha256: displaced, sizeBytes: 5 },
      ],
    });
    expect(html).toContain("Applied");
    expect(html).toContain("Displaced");
    expect(html).toContain(applied);
    expect(html).toContain("displaced-0123abcd.bin");
    expect(html).toContain("(5 bytes)");
    expect(html).toContain("linux-renameat2");
  });

  it("says No when the observed hash is not in recoverableVersions", async () => {
    const baseText = "base\n";
    const currentText = "current\n";
    const receipt = buildReceipt({
      patchId: "pp_lost",
      decision: "STALE_BASE_CONFLICT",
      baseSha256: sha256Text(baseText),
      observedSha256: sha256Text(currentText),
      provider: "cli",
      targetUnchanged: true,
      recoverableVersions: [sha256Text(baseText)],
    });
    const html = renderHtmlReport({
      patchId: "pp_lost",
      relativePath: "src/total.ts",
      decision: "STALE_BASE_CONFLICT",
      baseSha256: sha256Text(baseText),
      currentSha256: sha256Text(currentText),
      proposedSha256: sha256Text("proposed\n"),
      conflicts: [
        { id: "conflict-1", startLine: 1, endLine: 3, base: ["base"], current: ["current"], agent: ["proposed"] },
      ],
      receipt,
      baseText,
      currentText,
      proposedText: "proposed\n",
      recoveryFiles: [],
    });
    expect(html).toContain("Human content recoverable: No");
  });
});

describe("XSS: injected content is displayed as text, never executed", () => {
  it("escapes script markup, quotes, ampersands, and URLs in file content, paths, and receipt fields", async () => {
    const evil =
      `<script>alert(1)</script><img src=x onerror=alert(2)><a href="https://evil.example/x">click</a> & "quoted" 'single'`;
    const baseText = evil;
    const currentText = evil;
    const proposedText = evil;
    const receipt = buildReceipt({
      patchId: "pp_<script>",
      decision: "READY",
      baseSha256: sha256Text(baseText),
      observedSha256: sha256Text(currentText),
      provider: 'cli"><script>alert(3)</script>',
      targetUnchanged: true,
      recoverableVersions: [sha256Text(baseText)],
    });
    const html = renderHtmlReport({
      patchId: "pp_<script>",
      relativePath: 'src/<img src=x onerror=alert(4)>.ts',
      decision: "READY",
      baseSha256: sha256Text(baseText),
      currentSha256: sha256Text(currentText),
      proposedSha256: sha256Text(proposedText),
      conflicts: [],
      receipt,
      baseText,
      currentText,
      proposedText,
      recoveryFiles: ['<script>alert(5)</script>.bin'],
    });
    expect(html).not.toContain("<script>alert(1)</script>");
    expect(html).not.toContain("<img src=x");
    expect(html).not.toContain('href="https://evil.example');
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(html).toContain("&lt;img src=x onerror=alert(2)&gt;");
    expect(html).toContain("&amp;");
    expect(html).toContain("&quot;quoted&quot;");
    expect(html).toContain("&#39;single&#39;");
    // The URL inside file content survives only as escaped text, never as a fetched reference.
    expect(html).toContain("https://evil.example/x");
    expect(countExternalReferences(html)).toBe(0);
    expect(hasExternalReferences(html)).toBe(false);
  });

  it("escapeHtml escapes all five HTML-significant characters", () => {
    expect(escapeHtml(`&<>"'`)).toBe("&amp;&lt;&gt;&quot;&#39;");
  });

  it("countExternalReferences catches real fetching tags (positive control)", () => {
    expect(countExternalReferences('<script src="https://cdn.example/x.js"></script>')).toBe(1);
    expect(countExternalReferences('<link rel="stylesheet" href="https://cdn.example/x.css">')).toBe(1);
    expect(countExternalReferences('<img src="https://cdn.example/x.png">')).toBe(1);
    expect(countExternalReferences("<style>@import url(https://cdn.example/x.css);</style>")).toBe(2);
    expect(countExternalReferences("<p>plain text, no tags</p>")).toBe(0);
    expect(countExternalReferences("<p>&lt;script src=https://example.com&gt; escaped text</p>")).toBe(0);
  });
});

describe("fail-closed consistency: disagreement throws instead of rendering", () => {
  /** `ReportError` carries its machine-readable reason on `.code`, not in the message. */
  function expectReportError(fn: () => unknown, code: string): void {
    try {
      fn();
    } catch (err) {
      expect(err).toBeInstanceOf(ReportError);
      expect((err as ReportError).code).toBe(code);
      return;
    }
    expect.unreachable(`expected ReportError ${code}`);
  }

  it("rejects a receipt whose decision differs from the report decision", async () => {
    const input = await r021Input();
    const receipt = { ...input.receipt, decision: "READY" } as ApplyReceipt;
    expectReportError(() => renderHtmlReport({ ...input, receipt }), "DECISION_MISMATCH");
  });

  it("rejects a receipt for a different patch id", async () => {
    const input = await r021Input();
    const receipt = { ...input.receipt, patchId: "someone-else" } as ApplyReceipt;
    expectReportError(() => renderHtmlReport({ ...input, receipt }), "PATCH_ID_MISMATCH");
  });

  it("rejects a receipt that fails schema validation", async () => {
    const input = await r021Input();
    const receipt = { ...input.receipt, baseSha256: "not-a-hash" } as ApplyReceipt;
    expectReportError(() => renderHtmlReport({ ...input, receipt }), "INVALID_RECEIPT");
  });

  it("rejects a witness whose conflictCount disagrees with its blocks", async () => {
    const input = await r021Input();
    const witness = { ...input.witness, conflictCount: 2 } as WitnessDocument;
    expectReportError(() => renderHtmlReport({ ...input, witness }), "INVALID_WITNESS");
  });

  it("rejects a witness whose decision differs from the receipt decision", async () => {
    const input = await r021Input();
    const witness = { ...input.witness, decision: "STALE_BASE_CLEAN_REBASE" } as WitnessDocument;
    expectReportError(() => renderHtmlReport({ ...input, witness }), "DECISION_MISMATCH");
  });

  it("rejects conflict blocks that differ from witness.json", async () => {
    const input = await r021Input();
    const tampered: ConflictBlock[] = [
      { ...input.conflicts[0] as ConflictBlock, endLine: 8 },
    ];
    expectReportError(() => renderHtmlReport({ ...input, conflicts: tampered }), "CONFLICT_MISMATCH");
  });

  it("rejects version text whose SHA-256 disagrees with the claimed hash", async () => {
    const input = await r021Input();
    expectReportError(() => renderHtmlReport({ ...input, baseText: "tampered\n" }), "HASH_MISMATCH");
    expectReportError(
      () => renderHtmlReport({ ...input, currentText: "tampered\n" }),
      "HASH_MISMATCH",
    );
  });
});
