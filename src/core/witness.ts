/**
 * P037 PatchRace — conflict witness parsing (T005).
 *
 * Source of truth:
 * - `01_spec/IMPLEMENTATION_PLAN.md` §3.1 (`ConflictBlock`: `id`,
 *   `startLine`, `endLine`, `base` / `current` / `agent` line arrays)
 *   and §5 T005 (conflict ranges must agree with an independent oracle)
 * - `01_spec/PROJECT_BOOK.md` §5.3 (`git merge-file --diff3` with
 *   `-L CURRENT -L BASE -L AGENT`) and §4.3 (machine-readable witness)
 * - Frozen T002 types (`types.ts`): `ConflictBlock`, `SCHEMA_WITNESS`.
 *
 * Marker grammar produced by `git merge-file --diff3` with the labels
 * above (verified against git 2.43.0 on this VM):
 *
 * ```
 * <<<<<<< CURRENT
 * ... lines from CURRENT ...
 * ||||||| BASE
 * ... lines from BASE ...
 * =======
 * ... lines from AGENT ...
 * >>>>>>> AGENT
 * ```
 *
 * Line numbers are 1-based line numbers in the merged output (the
 * marker-filled text), inclusive: `startLine` is the line of the
 * `<<<<<<< CURRENT` marker, `endLine` is the line of the
 * `>>>>>>> AGENT` marker. Section contents are the lines between the
 * markers, verbatim (no trimming, no normalisation) — a trailing `\r`
 * from a CRLF source file is preserved on content lines; only the
 * marker lines themselves are matched after stripping a trailing `\r`.
 *
 * Fail closed: the parser accepts ONLY the diff3 form with exactly
 * these three labels. A missing base section, a missing separator or
 * closing marker, an unterminated block, an unexpected label, or any
 * stray marker line outside a block throws `WitnessError` — a witness
 * that cannot be parsed exactly is not a witness, it is a refusal.
 * A literal content line that starts with seven `<` plus a space is
 * indistinguishable from a marker (git itself has the same ambiguity);
 * such input is therefore treated as a marker, and the resulting parse
 * failure (or the merge module's exit-status cross-check) fails closed
 * rather than silently mis-attributing lines. See KNOWN_LIMITATIONS in
 * the T005 handoff.
 */

import { sha256Bytes, type Sha256Hex } from "./hash.js";
import { SCHEMA_WITNESS, type CheckDecision, type ConflictBlock } from "./types.js";

/** Machine-readable reason for a witness parse failure. */
export type WitnessErrorCode = "MALFORMED_CONFLICT" | "UNEXPECTED_MARKER" | "INVALID_INPUT";

/** Error thrown when merged output cannot be parsed into exact conflict blocks. No partial witness is returned. */
export class WitnessError extends Error {
  readonly code: WitnessErrorCode;
  constructor(code: WitnessErrorCode, message: string) {
    super(message);
    this.name = "WitnessError";
    this.code = code;
  }
}

/** Machine-readable witness document, stored as `witness.json` (plan §3.3). */
export interface WitnessDocument {
  schema: typeof SCHEMA_WITNESS;
  /** The check decision this witness supports. */
  decision: CheckDecision;
  /** Number of conflict blocks (== `conflicts.length`). */
  conflictCount: number;
  /** SHA-256 of the merged bytes the blocks were parsed from. */
  mergedSha256: Sha256Hex;
  conflicts: ConflictBlock[];
}

const START_MARKER = "<<<<<<< CURRENT";
const BASE_MARKER = "||||||| BASE";
const SEPARATOR_MARKER = "=======";
const END_MARKER = ">>>>>>> AGENT";

/** Split merged text into lines. A trailing newline is a terminator, not an extra empty line. */
function splitLines(text: string): string[] {
  const lines = text.split("\n");
  if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  return lines;
}

/** A marker line, ignoring a trailing `\r` (CRLF source files). Content lines keep their `\r`. */
function isMarker(line: string, marker: string): boolean {
  return line === marker || line === `${marker}\r`;
}

/** True iff the line looks like any conflict marker (used to catch stray markers outside a block). */
function looksLikeMarker(line: string): boolean {
  const stripped = line.endsWith("\r") ? line.slice(0, -1) : line;
  return (
    stripped.startsWith("<<<<<<<") ||
    stripped.startsWith("|||||||") ||
    stripped === "=======" ||
    stripped.startsWith(">>>>>>>")
  );
}

/**
 * Parse the conflict blocks of `git merge-file --diff3` output.
 *
 * @param mergedText The merged output as text (marker-filled when
 *   conflicting, plain when clean).
 * @returns The conflict blocks in file order; `[]` when the output is
 *   clean. Block ids are `conflict-1`, `conflict-2`, … in file order.
 * @throws WitnessError on any malformed marker structure (see header).
 */
export function parseConflictBlocks(mergedText: string): ConflictBlock[] {
  if (typeof mergedText !== "string") {
    throw new WitnessError("INVALID_INPUT", "merged output must be a string");
  }
  const lines = splitLines(mergedText);
  const blocks: ConflictBlock[] = [];

  let i = 0;
  while (i < lines.length) {
    const line = lines[i] as string;
    if (!isMarker(line, START_MARKER)) {
      if (looksLikeMarker(line)) {
        throw new WitnessError(
          "UNEXPECTED_MARKER",
          `stray conflict marker outside any conflict block at line ${i + 1}: ${line.slice(0, 80)}`,
        );
      }
      i += 1;
      continue;
    }

    const startLine = i + 1;
    i += 1;
    const current: string[] = [];
    while (i < lines.length && !isMarker(lines[i] as string, BASE_MARKER)) {
      const inner = lines[i] as string;
      if (isMarker(inner, START_MARKER) || looksLikeMarker(inner)) {
        throw new WitnessError(
          "MALFORMED_CONFLICT",
          `conflict block starting at line ${startLine} is missing its "||||||| BASE" marker (found an unexpected marker at line ${i + 1})`,
        );
      }
      current.push(inner);
      i += 1;
    }
    if (i >= lines.length) {
      throw new WitnessError(
        "MALFORMED_CONFLICT",
        `conflict block starting at line ${startLine} is unterminated: no "||||||| BASE" marker before end of output`,
      );
    }
    i += 1; // consume the ||||||| BASE marker

    const base: string[] = [];
    while (i < lines.length && !isMarker(lines[i] as string, SEPARATOR_MARKER)) {
      const inner = lines[i] as string;
      if (looksLikeMarker(inner)) {
        throw new WitnessError(
          "MALFORMED_CONFLICT",
          `conflict block starting at line ${startLine} is missing its "=======" separator (found an unexpected marker at line ${i + 1})`,
        );
      }
      base.push(inner);
      i += 1;
    }
    if (i >= lines.length) {
      throw new WitnessError(
        "MALFORMED_CONFLICT",
        `conflict block starting at line ${startLine} is unterminated: no "=======" separator before end of output`,
      );
    }
    i += 1; // consume the ======= separator

    const agent: string[] = [];
    while (i < lines.length && !isMarker(lines[i] as string, END_MARKER)) {
      const inner = lines[i] as string;
      if (looksLikeMarker(inner)) {
        throw new WitnessError(
          "MALFORMED_CONFLICT",
          `conflict block starting at line ${startLine} is missing its ">>>>>>> AGENT" marker (found an unexpected marker at line ${i + 1})`,
        );
      }
      agent.push(inner);
      i += 1;
    }
    if (i >= lines.length) {
      throw new WitnessError(
        "MALFORMED_CONFLICT",
        `conflict block starting at line ${startLine} is unterminated: no ">>>>>>> AGENT" marker before end of output`,
      );
    }
    const endLine = i + 1;
    i += 1; // consume the >>>>>>> AGENT marker

    blocks.push({
      id: `conflict-${blocks.length + 1}`,
      startLine,
      endLine,
      base,
      current,
      agent,
    });
  }

  return blocks;
}

/**
 * Parse conflict blocks from merged bytes. The bytes must be valid
 * UTF-8 text; invalid bytes throw `WitnessError` (`INVALID_INPUT`)
 * rather than being decoded lossily.
 */
export function parseConflictBlocksFromBytes(merged: Uint8Array): ConflictBlock[] {
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(merged);
  } catch {
    throw new WitnessError("INVALID_INPUT", "merged output is not valid UTF-8 text");
  }
  return parseConflictBlocks(text);
}

/**
 * Build the machine-readable witness document for a merge outcome.
 * The `decision` must be the decision the merge produced
 * (`STALE_BASE_CLEAN_REBASE` with zero conflicts, or
 * `STALE_BASE_CONFLICT`); an `UNSUPPORTED` outcome has no merged bytes
 * and therefore no witness document.
 */
export function buildWitnessDocument(merged: Buffer, decision: CheckDecision): WitnessDocument {
  if (decision !== "STALE_BASE_CLEAN_REBASE" && decision !== "STALE_BASE_CONFLICT") {
    throw new WitnessError(
      "INVALID_INPUT",
      `cannot build a witness document for decision "${decision}": only a clean-rebase or conflict outcome has merged bytes to witness`,
    );
  }
  const conflicts = parseConflictBlocksFromBytes(merged);
  if (decision === "STALE_BASE_CLEAN_REBASE" && conflicts.length !== 0) {
    throw new WitnessError(
      "MALFORMED_CONFLICT",
      `cannot build a clean-rebase witness: the merged bytes contain ${conflicts.length} conflict block(s)`,
    );
  }
  if (decision === "STALE_BASE_CONFLICT" && conflicts.length === 0) {
    throw new WitnessError(
      "MALFORMED_CONFLICT",
      "cannot build a conflict witness: the merged bytes contain no conflict blocks",
    );
  }
  return {
    schema: SCHEMA_WITNESS,
    decision,
    conflictCount: conflicts.length,
    mergedSha256: sha256Bytes(merged),
    conflicts,
  };
}
