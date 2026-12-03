/**
 * P037 PatchRace — static offline HTML conflict-witness report (T011).
 *
 * Source of truth:
 * - `01_spec/PROJECT_BOOK.md` §4.3 (static local HTML report: decision
 *   banner, file path, snapshot id, base/current/patch SHA-256, three
 *   columns base / current / agent-proposed, conflict blocks with line
 *   numbers and context, merged-candidate preview, submit/rollback state,
 *   recovery file locations, next actions; fully static, no external
 *   scripts, fonts, network requests, or telemetry; every source
 *   fragment HTML-escaped first) and §10 (layout + colour semantics)
 * - `01_spec/PROJECT_BOOK.md` §7.1 (`ApplyReceipt`,
 *   `patchrace.receipt/1`) and §3.3 (0 irrecoverable human-content loss
 *   = the human version is still retrievable from the target file or
 *   the recovery area)
 * - `01_spec/IMPLEMENTATION_PLAN.md` §5 T011 (input `witness.json` +
 *   `receipt.json`; output `src/report/html.ts`; report static, readable,
 *   no XSS, content consistent with the JSON) and §3.1 (`ConflictBlock`)
 * - Frozen T002 types (`types.ts`): `CheckDecision`, `ConflictBlock`,
 *   `ApplyReceipt`; frozen T005 witness (`witness.ts`):
 *   `WitnessDocument`, `patchrace.witness/1`; frozen T007 receipt
 *   (`receipt.ts`): `isValidReceipt`.
 *
 * Inputs are the two JSON documents exactly as stored by the pipeline
 * (`witness.json` from `stageMerge`, `receipt.json` from `performCheck`
 * / the commit provider) plus the three version texts they describe.
 * The renderer is read-only: it never writes the target file and offers
 * no in-browser action that writes back; every confirmation goes
 * through the CLI.
 *
 * Fail closed: the report is only rendered when the JSON documents agree
 * with each other and with the texts shown. A receipt that fails
 * `isValidReceipt`, a witness whose `conflictCount` disagrees with its
 * blocks, a witness/receipt decision or patch-id mismatch, a conflict
 * list that differs from the witness, or a version text whose SHA-256
 * disagrees with the hash the JSON claims for it throws `ReportError`
 * instead of rendering a report that misstates the evidence.
 *
 * Line numbers: a witness block's `startLine`/`endLine` are 1-based
 * lines in the merged (marker-filled) output — that is the coordinate
 * system T005 records, and the report shows those numbers verbatim.
 * They are NOT per-file line numbers (the witness carries no per-file
 * line numbers), and the report says so next to every block. The main
 * three-column table aligns the three versions by row index and shows
 * each version's own 1-based line number per cell.
 *
 * Offline: the output is one self-contained HTML document. The only
 * `<style>` block is inline; there are no `<script>`, `<link>`, `<img>`,
 * `<iframe>`, or any other element that fetches a remote resource, and
 * no `url(`/`@import` in the CSS. `countExternalReferences` scans the
 * rendered document for exactly those constructs so tests can assert
 * the count is 0. File content that merely *mentions* a URL is inert
 * escaped text, not a reference, and is not counted.
 *
 * Known limits (T010, carried forward, not fixed here):
 * - CRLF sources: content lines keep their trailing `\r` (as T005
 *   records them); the report shows them as-is.
 * - A witness block has no per-file start/end lines, so the conflict
 *   tables are aligned by row index within the block, not by file line
 *   numbers.
 */

import { sha256Text } from "../core/hash.js";
import { isValidReceipt } from "../core/receipt.js";
import { SCHEMA_WITNESS, type ApplyReceipt, type CheckDecision, type ConflictBlock } from "../core/types.js";
import type { WitnessDocument } from "../core/witness.js";

/** Machine-readable reason for a report refusal. */
export type ReportErrorCode =
  | "INVALID_RECEIPT"
  | "INVALID_WITNESS"
  | "PATCH_ID_MISMATCH"
  | "DECISION_MISMATCH"
  | "HASH_MISMATCH"
  | "CONFLICT_MISMATCH";

/** Thrown when the inputs disagree, so no misleading report is rendered. */
export class ReportError extends Error {
  readonly code: ReportErrorCode;
  constructor(code: ReportErrorCode, message: string) {
    super(message);
    this.name = "ReportError";
    this.code = code;
  }
}

/** One recovery-area file, with the hash/size the receipt evidence needs. */
export interface RecoveryFileEntry {
  name: string;
  sha256: string;
  sizeBytes: number;
}

/** Input to the static report renderer. */
export interface HtmlReportInput {
  patchId: string;
  relativePath: string;
  decision: CheckDecision;
  baseSha256: string;
  currentSha256?: string;
  proposedSha256?: string;
  /** Conflict blocks as observed by the check (must equal `witness.conflicts` when a witness is given). */
  conflicts: ConflictBlock[];
  /** Parsed `witness.json` (`patchrace.witness/1`), when one was staged. Absent for READY / plain STALE_BASE. */
  witness?: WitnessDocument;
  /** Parsed `receipt.json` (`patchrace.receipt/1`), when one was stored. */
  receipt?: ApplyReceipt;
  baseText: string;
  currentText: string;
  proposedText: string;
  /** Clean-merge candidate (`merged.bin`), shown only for STALE_BASE_CLEAN_REBASE and only as "not applied". */
  mergedText?: string;
  /** Recovery-area file names (shown even when hashes are unavailable). */
  recoveryFiles: string[];
  /** Recovery-area files with hash + size, when the caller read them. */
  recoveryDetail?: RecoveryFileEntry[];
}

/**
 * Escape the five HTML-significant characters. Every string that comes
 * from file content, a path, a patch id, or a receipt/witness field goes
 * through this before it reaches the document — there is no raw
 * interpolation path.
 */
export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

const BANNERS: Record<CheckDecision, string> = {
  READY: "READY — BASE STILL VALID",
  STALE_BASE: "PATCH REJECTED — STALE BASE",
  STALE_BASE_CLEAN_REBASE: "STALE BASE — CLEAN REBASE CANDIDATE (NOT APPLIED)",
  STALE_BASE_CONFLICT: "PATCH REJECTED — STALE BASE CONFLICT",
  UNSUPPORTED: "UNSUPPORTED — REFUSED",
};

/** Banner CSS class per decision (book §10 colour semantics). */
const BANNER_CLASSES: Record<CheckDecision, string> = {
  READY: "banner ready",
  STALE_BASE: "banner stale",
  STALE_BASE_CLEAN_REBASE: "banner stale",
  STALE_BASE_CONFLICT: "banner conflict",
  UNSUPPORTED: "banner unsupported",
};

/**
 * Count external references in a rendered document: elements that fetch
 * a remote resource (`src`/`href`/`srcset` on script/link/img/iframe/
 * media/embed/object/a) plus `@import` / `url(` inside the inline
 * `<style>` block. Escaped file content is inert text and is never
 * counted. A PatchRace report must score 0.
 */
export function countExternalReferences(html: string): number {
  let count = 0;
  const styleBlocks = html.match(/<style[^>]*>([\s\S]*?)<\/style>/gi) ?? [];
  for (const block of styleBlocks) {
    count += (block.match(/@import\b/gi) ?? []).length;
    count += (block.match(/url\s*\(/gi) ?? []).length;
  }
  const withoutStyle = html.replace(/<style[^>]*>[\s\S]*?<\/style>/gi, "");
  const fetchingTags =
    withoutStyle.match(
      /<(?:script|link|img|iframe|video|audio|source|embed|object|a)\b[^>]*\b(?:src|href|srcset)\s*=/gi,
    ) ?? [];
  count += fetchingTags.length;
  return count;
}

/** True iff the document contains any external reference (see `countExternalReferences`). */
export function hasExternalReferences(html: string): boolean {
  return countExternalReferences(html) > 0;
}

/** Split text into lines. A trailing newline is a terminator, not an extra empty line. */
function splitLines(text: string): string[] {
  const lines = text.split("\n");
  if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  return lines;
}

/** A code cell: escaped line, or a non-breaking space so empty lines keep their row height. */
function codeCell(line: string | undefined, label: string): string {
  const labelled = ` data-label="${label}"`;
  if (line === undefined) return `<td class="code missing"${labelled}></td>`;
  return line === ""
    ? `<td class="code"${labelled}>&nbsp;</td>`
    : `<td class="code"${labelled}>${escapeHtml(line)}</td>`;
}

/** A line-number cell: the 1-based number, or blank past the end of that version. */
function lineNoCell(n: number | undefined): string {
  return n === undefined ? '<td class="ln"></td>' : `<td class="ln">${n}</td>`;
}

function conflictsEqual(a: ConflictBlock[], b: ConflictBlock[]): boolean {
  if (a.length !== b.length) return false;
  return a.every((block, i) => {
    const other = b[i] as ConflictBlock;
    return (
      block.id === other.id &&
      block.startLine === other.startLine &&
      block.endLine === other.endLine &&
      block.base.join("\n") === other.base.join("\n") &&
      block.current.join("\n") === other.current.join("\n") &&
      block.agent.join("\n") === other.agent.join("\n")
    );
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

/**
 * Fail-closed consistency check of the report inputs. Throws
 * `ReportError` on the first disagreement; returns nothing on success.
 */
export function validateReportInput(input: HtmlReportInput): void {
  const { receipt, witness } = input;
  if (receipt !== undefined) {
    if (!isValidReceipt(receipt)) {
      throw new ReportError("INVALID_RECEIPT", "receipt.json is not a valid patchrace.receipt/1 receipt");
    }
    if (receipt.patchId !== input.patchId) {
      throw new ReportError(
        "PATCH_ID_MISMATCH",
        `receipt patchId "${receipt.patchId}" does not match report patchId "${input.patchId}"`,
      );
    }
    if (receipt.decision !== input.decision) {
      throw new ReportError(
        "DECISION_MISMATCH",
        `receipt decision "${receipt.decision}" does not match report decision "${input.decision}"`,
      );
    }
    if (receipt.baseSha256 !== input.baseSha256) {
      throw new ReportError(
        "HASH_MISMATCH",
        "receipt baseSha256 does not match the base hash supplied for this report",
      );
    }
    if (input.currentSha256 !== undefined && receipt.observedSha256 !== input.currentSha256) {
      throw new ReportError(
        "HASH_MISMATCH",
        "receipt observedSha256 does not match the current hash supplied for this report",
      );
    }
  }
  if (witness !== undefined) {
    if (
      !isRecord(witness) ||
      witness.schema !== SCHEMA_WITNESS ||
      typeof witness.decision !== "string" ||
      typeof witness.conflictCount !== "number" ||
      !Array.isArray(witness.conflicts)
    ) {
      throw new ReportError("INVALID_WITNESS", "witness.json is not a valid patchrace.witness/1 witness");
    }
    if (witness.decision !== input.decision) {
      throw new ReportError(
        "DECISION_MISMATCH",
        `witness decision "${witness.decision}" does not match report decision "${input.decision}"`,
      );
    }
    if (witness.conflictCount !== witness.conflicts.length) {
      throw new ReportError(
        "INVALID_WITNESS",
        `witness conflictCount ${witness.conflictCount} does not match its ${witness.conflicts.length} conflict block(s)`,
      );
    }
    if (!conflictsEqual(input.conflicts, witness.conflicts as ConflictBlock[])) {
      throw new ReportError(
        "CONFLICT_MISMATCH",
        "the conflict blocks supplied for this report differ from witness.json",
      );
    }
    for (const block of witness.conflicts as ConflictBlock[]) {
      if (
        typeof block.id !== "string" ||
        block.id === "" ||
        typeof block.startLine !== "number" ||
        typeof block.endLine !== "number" ||
        block.startLine < 1 ||
        block.endLine < block.startLine ||
        !Array.isArray(block.base) ||
        !Array.isArray(block.current) ||
        !Array.isArray(block.agent)
      ) {
        throw new ReportError(
          "INVALID_WITNESS",
          `witness conflict block "${String(block.id)}" has an invalid id, line range, or section`,
        );
      }
    }
  }
  if (sha256Text(input.baseText) !== input.baseSha256) {
    throw new ReportError("HASH_MISMATCH", "base text SHA-256 does not match baseSha256");
  }
  if (input.currentSha256 !== undefined && sha256Text(input.currentText) !== input.currentSha256) {
    throw new ReportError("HASH_MISMATCH", "current text SHA-256 does not match currentSha256");
  }
  if (input.proposedSha256 !== undefined && sha256Text(input.proposedText) !== input.proposedSha256) {
    throw new ReportError("HASH_MISMATCH", "proposed text SHA-256 does not match proposedSha256");
  }
}

function renderThreeColumnTable(base: string[], current: string[], proposed: string[]): string {
  const rows = Math.max(base.length, current.length, proposed.length);
  const cell = (line: string | undefined, label: string): string => {
    if (line === undefined) return `<td class="code missing" data-label="${label}"></td>`;
    return line === ""
      ? `<td class="code" data-label="${label}">&nbsp;</td>`
      : `<td class="code" data-label="${label}">${escapeHtml(line)}</td>`;
  };
  const body: string[] = [];
  for (let i = 0; i < rows; i++) {
    const b = base[i];
    const c = current[i];
    const p = proposed[i];
    const changed = !(b !== undefined && b === c && c === p);
    body.push(
      `<tr class="${changed ? "changed" : "same"}">${lineNoCell(b === undefined ? undefined : i + 1)}${cell(b, "Base")}${lineNoCell(c === undefined ? undefined : i + 1)}${cell(c, "Current (human)")}${lineNoCell(p === undefined ? undefined : i + 1)}${cell(p, "Agent proposed")}</tr>`,
    );
  }
  return `<table class="diff">
<thead><tr><th class="ln-h">#</th><th>Base</th><th class="ln-h">#</th><th>Current (human)</th><th class="ln-h">#</th><th>Agent proposed</th></tr></thead>
<tbody>
${body.join("\n")}
</tbody>
</table>`;
}

function renderConflictSection(conflicts: ConflictBlock[]): string {
  if (conflicts.length === 0) return "<p>No conflicts.</p>";
  return conflicts
    .map((block) => {
      const rows = Math.max(block.base.length, block.current.length, block.agent.length);
      const body: string[] = [];
      for (let i = 0; i < rows; i++) {
        body.push(
          `<tr>${codeCell(block.current[i], "Current (human)")}${codeCell(block.base[i], "Base")}${codeCell(block.agent[i], "Agent proposed")}</tr>`,
        );
      }
      return `<section class="conflict" id="${escapeHtml(block.id)}">
<h3>${escapeHtml(block.id)} — merged-output lines ${block.startLine}–${block.endLine}</h3>
<p>Line numbers are the merged-output lines recorded in witness.json (the marker-filled three-way merge output), not per-file line numbers. The conflicting lines are shown side by side below.</p>
<table class="diff conflict-table">
<thead><tr><th>Current (human)</th><th>Base</th><th>Agent proposed</th></tr></thead>
<tbody>
${body.join("\n")}
</tbody>
</table>
</section>`;
    })
    .join("\n");
}

function recoveryRow(label: string, hash: string | undefined, recoverable: Set<string> | undefined): string {
  if (hash === undefined) return `<tr><td>${escapeHtml(label)}</td><td>(none)</td><td>—</td></tr>`;
  const found = recoverable === undefined ? "not verified (no receipt)" : recoverable.has(hash) ? "yes" : "no";
  return `<tr><td>${escapeHtml(label)}</td><td><code>${escapeHtml(hash)}</code></td><td>${escapeHtml(found)}</td></tr>`;
}

/**
 * Render the complete static, offline HTML report. Throws `ReportError`
 * when the inputs disagree (see module header); otherwise every
 * decision, hash, conflict block, and recovery fact shown is taken from
 * — and equal to — the supplied witness.json / receipt.json / texts.
 */
export function renderHtmlReport(input: HtmlReportInput): string {
  validateReportInput(input);
  const { receipt, witness } = input;
  const recoverable = receipt === undefined ? undefined : new Set(receipt.recoverableVersions);
  const observedRecoverable =
    receipt === undefined ? undefined : recoverable?.has(receipt.observedSha256) === true;

  const verdict =
    receipt === undefined
      ? "Not verified — no receipt.json was supplied with this report, so recoverability was not checked."
      : observedRecoverable === true
        ? "Yes — the observed (human) version's SHA-256 is listed in the receipt's recoverableVersions, so the human content is still retrievable from the target file or the recovery area. No irrecoverable human content was lost by this decision."
        : "No — the observed (human) version's SHA-256 is NOT listed in the receipt's recoverableVersions. Treat this as a recovery failure and do not delete any recovery material.";

  const mergedSection =
    input.decision === "STALE_BASE_CLEAN_REBASE" && input.mergedText !== undefined
      ? `<h2>Merged candidate (not applied)</h2><p>The three-way merge produced a conflict-free candidate. It was staged only — nothing was applied. Accept it explicitly through the CLI (re-capture a fresh base first) or discard it.</p><pre>${escapeHtml(input.mergedText)}</pre>`
      : "";

  const recoveryDetail = input.recoveryDetail;
  const recoveryList =
    input.recoveryFiles.length === 0
      ? "<p>None recorded.</p>"
      : `<ul>${input.recoveryFiles
          .map((name) => {
            const detail = recoveryDetail?.find((d) => d.name === name);
            return detail === undefined
              ? `<li>${escapeHtml(name)}</li>`
              : `<li>${escapeHtml(name)} — SHA-256 <code>${escapeHtml(detail.sha256)}</code> (${detail.sizeBytes} bytes)</li>`;
          })
          .join("\n")}</ul>`;

  const witnessRow =
    witness === undefined
      ? `<tr><th>Witness</th><td>No witness.json was staged for this decision (no three-way merge ran).</td></tr>`
      : `<tr><th>Witness</th><td>schema ${escapeHtml(witness.schema)}; decision ${escapeHtml(witness.decision)}; ${witness.conflictCount} conflict block(s); merged SHA-256 <code>${escapeHtml(witness.mergedSha256)}</code></td></tr>`;
  const receiptRow =
    receipt === undefined
      ? `<tr><th>Receipt</th><td>No receipt.json was supplied with this report.</td></tr>`
      : `<tr><th>Receipt</th><td>schema ${escapeHtml(receipt.schema)}; decision ${escapeHtml(receipt.decision)}; provider ${escapeHtml(receipt.provider)}; target unchanged: ${receipt.targetUnchanged ? "yes" : "no"}; created ${escapeHtml(receipt.createdAt)}</td></tr>`;

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>PatchRace — ${escapeHtml(input.patchId)}</title>
<style>
body{font-family:system-ui,sans-serif;max-width:1100px;margin:2em auto;padding:0 1em;color:#111}
.banner{padding:.8em 1em;font-weight:700;border:3px solid #333}
.banner.ready{background:#dff0d8;border-color:#3c763d}
.banner.stale{background:#fcf8e3;border-color:#8a6d3b}
.banner.conflict{background:#f2dede;border-color:#a94442}
.banner.unsupported{background:#eee;border-color:#777}
table{border-collapse:collapse;width:100%}
th,td{border:1px solid #ccc;padding:.4em .8em;text-align:left;vertical-align:top}
table.diff td.code{font-family:ui-monospace,monospace;white-space:pre-wrap;word-break:break-word;width:31%}
table.diff td.ln,table.diff th.ln-h{width:2.5em;text-align:right;color:#666;font-family:ui-monospace,monospace}
tr.changed td.code{background:#fff3cd}
tr.changed td.ln{background:#fcf8e3}
tr.same td.code{background:#fff}
td.missing{background:#f9f9f9}
section.conflict{border:2px solid #a94442;padding:0 1em 1em;margin:1em 0}
section.conflict h3{color:#a94442}
pre{background:#f4f4f4;padding:1em;overflow:auto;white-space:pre-wrap;word-break:break-word}
code{word-break:break-all}
.verdict{font-weight:700}
@media (max-width:720px){
table.diff,table.diff tbody,table.diff tr,table.diff td,table.diff th{display:block;width:auto}
table.diff thead{display:none}
table.diff td.ln{display:none}
table.diff td.code{border-bottom:1px solid #ddd}
table.diff td.code::before{content:attr(data-label);display:block;font-weight:700;font-family:system-ui,sans-serif;color:#555}
}
</style>
</head>
<body>
<h1 class="${BANNER_CLASSES[input.decision]}">${escapeHtml(BANNERS[input.decision])}</h1>
<table>
<tr><th>Patch ID</th><td>${escapeHtml(input.patchId)}</td></tr>
<tr><th>File</th><td>${escapeHtml(input.relativePath)}</td></tr>
<tr><th>Decision</th><td>${escapeHtml(input.decision)}</td></tr>
<tr><th>Base SHA-256</th><td><code>${escapeHtml(input.baseSha256)}</code></td></tr>
<tr><th>Current SHA-256</th><td><code>${escapeHtml(input.currentSha256 ?? "(not observed)")}</code></td></tr>
<tr><th>Proposed SHA-256</th><td><code>${escapeHtml(input.proposedSha256 ?? "(not staged)")}</code></td></tr>
${witnessRow}
${receiptRow}
</table>
<h2>Three-way diff — base / current (human) / agent proposed</h2>
<p>Rows where the three versions differ are highlighted. Line numbers are each version's own 1-based line numbers.</p>
${renderThreeColumnTable(splitLines(input.baseText), splitLines(input.currentText), splitLines(input.proposedText))}
${mergedSection}
<h2>Conflicts (${input.conflicts.length})</h2>
${renderConflictSection(input.conflicts)}
<h2>Recovery evidence</h2>
<p>Target unchanged by this decision: ${receipt === undefined ? "not verified (no receipt)" : receipt.targetUnchanged ? "yes" : "no"}.</p>
<table>
<thead><tr><th>Version</th><th>SHA-256</th><th>Still retrievable (per receipt)</th></tr></thead>
<tbody>
${recoveryRow("Base", input.baseSha256, recoverable)}
${recoveryRow("Current (human, observed)", input.currentSha256 ?? receipt?.observedSha256, recoverable)}
${recoveryRow("Agent proposed", input.proposedSha256, recoverable)}
${recoveryRow("Applied", receipt?.appliedSha256, recoverable)}
${recoveryRow("Displaced", receipt?.displacedSha256, recoverable)}
</tbody>
</table>
<p class="verdict">Human content recoverable: ${escapeHtml(verdict)}</p>
<h3>Recovery files</h3>
${recoveryList}
<h2>Next steps</h2>
<ul>
<li>Re-read the file before deciding anything; this report is read-only and changes nothing.</li>
<li>For a conflict: resolve it by hand, then capture a fresh base with the CLI before preparing a new patch.</li>
<li>For a clean rebase candidate: accept it explicitly through the CLI (fresh base first) or discard it — it is never applied automatically.</li>
<li>Recovery material is kept in the local PatchRace state directory; delete it only with the CLI delete command.</li>
</ul>
<p>Static local report generated by PatchRace. No external scripts, fonts, images, or network requests. This report is read-only; confirm any action through the CLI.</p>
</body>
</html>
`;
}
