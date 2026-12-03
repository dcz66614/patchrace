/**
 * P037-T010 independent oracle — first-principles expected-state judge.
 *
 * INDEPENDENCE CONTRACT (plan §5 T010 / §8, project book §9.3):
 * - This file imports NOTHING from `src/` — no production merge, witness,
 *   patch, hash, snapshot, or store code. Its only imports are Node
 *   built-ins (`node:crypto` for SHA-256, a primitive, not a production
 *   algorithm).
 * - Expected states are derived from the raw scenario edits themselves:
 *   each side's edit is a list of base-line operations, and the oracle
 *   decides clean vs conflict by whether the two sides' edited base
 *   spans are separated by at least one untouched base line — the same
 *   separation rule the T005 handover established for git semantics
 *   (adjacent edited lines conflict in `git merge-file`; edits with at
 *   least one unchanged line between them merge cleanly).
 * - The oracle builds its own merged text (including `<<<<<<< CURRENT`
 *   / `||||||| BASE` / `=======` / `>>>>>>> AGENT` conflict blocks) so
 *   the runner can compare production output against it byte-for-byte
 *   (clean cases) and block-for-block (conflict cases).
 *
 * If this oracle and production ever disagree, that is a finding to
 * investigate — never a reason to relax an assertion.
 */

import { createHash } from "node:crypto";

/** SHA-256 hex of UTF-8 text (Node primitive; not the production hash module). */
export function oracleSha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/** SHA-256 hex of raw bytes. */
export function oracleSha256Bytes(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/** One side's edit, expressed against base lines (0-based, half-open). */
export interface CanonicalOp {
  /** First base line consumed (inclusive). */
  baseStart: number;
  /** First base line NOT consumed (exclusive); equal to baseStart for a pure insert. */
  baseEnd: number;
  /** Replacement lines (empty for a pure delete). */
  newLines: string[];
}

/** Scenario-level edit operations (authored per case, then canonicalised). */
export type EditOp =
  | { kind: "replace"; line: number; text: string }
  | { kind: "replaceRange"; from: number; to: number; text: string[] }
  | { kind: "insert"; at: number; text: string[] }
  | { kind: "delete"; line: number }
  | { kind: "deleteRange"; from: number; to: number };

/** Canonicalise one scenario edit op. */
export function canonicaliseOp(op: EditOp): CanonicalOp {
  switch (op.kind) {
    case "replace":
      return { baseStart: op.line, baseEnd: op.line + 1, newLines: [op.text] };
    case "replaceRange":
      return { baseStart: op.from, baseEnd: op.to, newLines: [...op.text] };
    case "insert":
      return { baseStart: op.at, baseEnd: op.at, newLines: [...op.text] };
    case "delete":
      return { baseStart: op.line, baseEnd: op.line + 1, newLines: [] };
    case "deleteRange":
      return { baseStart: op.from, baseEnd: op.to, newLines: [] };
  }
}

/** Split text into lines plus a trailing-newline flag (no line ever carries `\n`). */
export function splitTextLines(text: string): { lines: string[]; trailingNewline: boolean } {
  if (text === "") return { lines: [], trailingNewline: false };
  const trailingNewline = text.endsWith("\n");
  const lines = text.split("\n");
  if (trailingNewline) lines.pop();
  return { lines, trailingNewline };
}

/** Join lines back to text with the given trailing-newline flag. */
export function joinTextLines(lines: string[], trailingNewline: boolean): string {
  if (lines.length === 0) return "";
  return `${lines.join("\n")}${trailingNewline ? "\n" : ""}`;
}

/**
 * Apply a side's ops to base lines. Ops must not overlap each other
 * (the scenario generator guarantees this); they are applied from the
 * end of the file backwards so earlier indices stay valid.
 */
export function applyOps(baseLines: string[], ops: EditOp[]): string[] {
  const canonical = ops.map(canonicaliseOp).sort((a, b) => b.baseStart - a.baseStart);
  const out = [...baseLines];
  for (const op of canonical) {
    if (op.baseStart < 0 || op.baseEnd > out.length || op.baseStart > op.baseEnd) {
      throw new Error(
        `oracle: op [${op.baseStart},${op.baseEnd}) out of range for ${out.length} base lines`,
      );
    }
    out.splice(op.baseStart, op.baseEnd - op.baseStart, ...op.newLines);
  }
  return out;
}

/** One oracle conflict block: the three sides' lines for one interfering group. */
export interface OracleConflictBlock {
  base: string[];
  current: string[];
  agent: string[];
}

/** Oracle three-way merge result. */
export type OracleMerge =
  | {
      kind: "CLEAN";
      mergedLines: string[];
      conflicts: [];
    }
  | {
      kind: "CONFLICT";
      mergedLines: string[];
      conflicts: OracleConflictBlock[];
    };

function opsEqual(a: CanonicalOp, b: CanonicalOp): boolean {
  return (
    a.baseStart === b.baseStart &&
    a.baseEnd === b.baseEnd &&
    a.newLines.length === b.newLines.length &&
    a.newLines.every((line, i) => line === b.newLines[i])
  );
}

/**
 * Independent three-way merge of two op lists against base lines.
 *
 * Rules (first principles, git-compatible by construction):
 * - Identical ops on both sides (same span, same replacement) apply once.
 * - Remaining ops are scanned in base order; two ops from different
 *   sides interfere unless at least one base line lies untouched
 *   between their spans (`next.baseStart - prev.baseEnd >= 1`).
 *   Adjacent spans (gap 0) interfere — this is the T005 finding:
 *   editing line N and line N+1 is a conflict in `git merge-file`,
 *   not a clean merge.
 * - An interfering group spanning base lines [lo, hi) becomes one
 *   conflict block whose `current` side is the human ops applied to
 *   base[lo, hi) and whose `agent` side is the agent ops applied to
 *   the same span; the merged text carries the block in git `--diff3`
 *   form with the production labels CURRENT / BASE / AGENT.
 * - A group with ops from only one side applies cleanly.
 */
export function mergeOps(
  baseLines: string[],
  agentOps: EditOp[],
  humanOps: EditOp[],
): OracleMerge {
  const agent = agentOps.map(canonicaliseOp).sort((a, b) => a.baseStart - b.baseStart || a.baseEnd - b.baseEnd);
  const human = humanOps.map(canonicaliseOp).sort((a, b) => a.baseStart - b.baseStart || a.baseEnd - b.baseEnd);

  // Dedup identical edits: both sides changed the same span to the same
  // lines. git merges those cleanly; keep one copy, tagged to both sides.
  const shared: CanonicalOp[] = [];
  const agentOnly: CanonicalOp[] = [];
  const humanOnly: CanonicalOp[] = [];
  const humanRest = [...human];
  for (const op of agent) {
    const idx = humanRest.findIndex((h) => opsEqual(op, h));
    if (idx >= 0) {
      shared.push(op);
      humanRest.splice(idx, 1);
    } else {
      agentOnly.push(op);
    }
  }
  humanOnly.push(...humanRest);

  type TaggedOp = CanonicalOp & { side: "agent" | "human" | "shared" };
  const tagged: TaggedOp[] = [
    ...agentOnly.map((op) => ({ ...op, side: "agent" as const })),
    ...humanOnly.map((op) => ({ ...op, side: "human" as const })),
    ...shared.map((op) => ({ ...op, side: "shared" as const })),
  ].sort((a, b) => a.baseStart - b.baseStart || a.baseEnd - b.baseEnd);

  // Group interfering ops. A new group starts when the next op is
  // separated from the whole group so far by >= 1 untouched line
  // (gap measured against the group's maximum baseEnd, not just the
  // previous op — an insert inside an earlier span must not split it).
  const groups: TaggedOp[][] = [];
  for (const op of tagged) {
    const group = groups[groups.length - 1];
    if (group === undefined) {
      groups.push([op]);
      continue;
    }
    const groupMaxEnd = Math.max(...group.map((g) => g.baseEnd));
    const gap = op.baseStart - groupMaxEnd;
    if (gap >= 1) {
      groups.push([op]);
    } else {
      group.push(op);
    }
  }

  const mergedLines: string[] = [];
  const conflicts: OracleConflictBlock[] = [];
  let cursor = 0; // next untouched base line to emit

  for (const group of groups) {
    const lo = Math.min(...group.map((op) => op.baseStart));
    const hi = Math.max(...group.map((op) => op.baseEnd));
    // A group is a conflict only when both sides actually edited the
    // interfering span. A lone op (or a lone shared op) is not. A shared
    // op counts as both sides' edit, so a one-sided neighbour
    // interfering with it is a genuine conflict (the neighbour touches
    // a span the other side also changed).
    const effectiveSides = new Set<string>();
    for (const op of group) {
      if (op.side === "shared") {
        effectiveSides.add("agent");
        effectiveSides.add("human");
      } else {
        effectiveSides.add(op.side);
      }
    }
    const isConflict = effectiveSides.has("agent") && effectiveSides.has("human") && group.length > 1;

    // Emit untouched base lines before this group.
    for (let i = cursor; i < lo; i++) mergedLines.push(baseLines[i] as string);

    if (!isConflict) {
      // Single-sided group (or a lone shared op): apply its ops.
      mergedLines.push(...applyOpsWithinSpan(baseLines, lo, hi, group));
    } else {
      const baseSpan = baseLines.slice(lo, hi);
      const currentSpan = applyOpsWithinSpan(baseLines, lo, hi, group.filter((op) => op.side !== "agent"));
      const agentSpan = applyOpsWithinSpan(baseLines, lo, hi, group.filter((op) => op.side !== "human"));
      conflicts.push({ base: baseSpan, current: currentSpan, agent: agentSpan });
      mergedLines.push("<<<<<<< CURRENT");
      mergedLines.push(...currentSpan);
      mergedLines.push("||||||| BASE");
      mergedLines.push(...baseSpan);
      mergedLines.push("=======");
      mergedLines.push(...agentSpan);
      mergedLines.push(">>>>>>> AGENT");
    }
    cursor = hi;
  }
  for (let i = cursor; i < baseLines.length; i++) mergedLines.push(baseLines[i] as string);

  if (conflicts.length === 0) return { kind: "CLEAN", mergedLines, conflicts: [] };
  return { kind: "CONFLICT", mergedLines, conflicts };
}

/** Apply a group's ops (absolute base indices) to base[lo, hi) only. */
function applyOpsWithinSpan(
  baseLines: string[],
  lo: number,
  hi: number,
  ops: CanonicalOp[],
): string[] {
  const span = baseLines.slice(lo, hi);
  const relative: CanonicalOp[] = ops
    .map((op) => ({ baseStart: op.baseStart - lo, baseEnd: op.baseEnd - lo, newLines: op.newLines }))
    .sort((a, b) => b.baseStart - a.baseStart);
  const out = [...span];
  for (const op of relative) {
    out.splice(op.baseStart, op.baseEnd - op.baseStart, ...op.newLines);
  }
  return out;
}

/** Expected check decision for a case, from the oracle merge. */
export function oracleDecision(
  humanEdited: boolean,
  merge: OracleMerge,
): "READY" | "STALE_BASE_CLEAN_REBASE" | "STALE_BASE_CONFLICT" {
  if (!humanEdited) return "READY";
  return merge.kind === "CLEAN" ? "STALE_BASE_CLEAN_REBASE" : "STALE_BASE_CONFLICT";
}
