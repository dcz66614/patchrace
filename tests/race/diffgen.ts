/**
 * P037-T010 unified-diff generator (test harness only).
 *
 * Produces a git-compatible single-file unified diff from base text to
 * new text, so `preparePatch` can be driven without hand-writing 100
 * patches. It is harness code, not production code, and not part of the
 * oracle: the oracle judges from the scenario edit ops, while this file
 * only renders base -> proposed as text. The production parser and
 * `git apply --check` remain the independent gates that validate every
 * generated patch.
 *
 * Generation rules:
 * - Line diff via LCS dynamic programming (small synthetic files only).
 * - 3 lines of context; hunks merge when separated by <= 6 unchanged
 *   lines (git's rule for context 3).
 * - `@@ -a,b +c,d @@` headers always carry explicit counts.
 * - `\ No newline at end of file` is emitted after a `-` / `+` last
 *   line exactly when that side's text lacks a trailing newline. It is
 *   never emitted after a context line: the production parser (T004,
 *   T004-FIX01) rejects a marker after a context line, so scenarios
 *   with a missing trailing newline always have the agent edit touch
 *   the last line (see scenarios.ts).
 */

import { joinTextLines, splitTextLines } from "./oracle.js";

type Edit =
  | { kind: "same"; base: number; next: number }
  | { kind: "del"; base: number }
  | { kind: "add"; next: number };

/** LCS edit script between two line arrays. */
export function diffLines(baseLines: string[], newLines: string[]): Edit[] {
  const n = baseLines.length;
  const m = newLines.length;
  // dp[i][j] = LCS length of baseLines[i..] and newLines[j..].
  const dp: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i]![j] =
        baseLines[i] === newLines[j]
          ? (dp[i + 1]![j + 1] as number) + 1
          : Math.max(dp[i + 1]![j] as number, dp[i]![j + 1] as number);
    }
  }
  const edits: Edit[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (baseLines[i] === newLines[j]) {
      edits.push({ kind: "same", base: i, next: j });
      i++;
      j++;
    } else if ((dp[i + 1]![j] as number) >= (dp[i]![j + 1] as number)) {
      edits.push({ kind: "del", base: i });
      i++;
    } else {
      edits.push({ kind: "add", next: j });
      j++;
    }
  }
  while (i < n) {
    edits.push({ kind: "del", base: i });
    i++;
  }
  while (j < m) {
    edits.push({ kind: "add", next: j });
    j++;
  }
  return edits;
}

const CONTEXT = 3;

interface Hunk {
  /** Index into `edits` of the first edit in the hunk (inclusive). */
  start: number;
  /** Index into `edits` of the last edit in the hunk (exclusive). */
  end: number;
}

/**
 * Render a single-file unified diff for `relativePath`.
 * `baseText` / `newText` are the full file contents.
 */
export function buildUnifiedDiff(relativePath: string, baseText: string, newText: string): string {
  const base = splitTextLines(baseText);
  const next = splitTextLines(newText);
  const edits = diffLines(base.lines, next.lines);

  // A hunk covers changed edits plus CONTEXT same-edits on each side.
  // Changed edits separated by <= 2*CONTEXT same edits merge into one.
  const changedAt: number[] = [];
  edits.forEach((edit, idx) => {
    if (edit.kind !== "same") changedAt.push(idx);
  });
  if (changedAt.length === 0) {
    throw new Error("diffgen: base and new texts are identical; refusing to emit an empty patch");
  }
  const hunks: Hunk[] = [];
  let hunkStart = Math.max(0, (changedAt[0] as number) - CONTEXT);
  let hunkEnd = Math.min(edits.length, (changedAt[changedAt.length - 1] as number) + 1 + CONTEXT);
  for (let k = 1; k < changedAt.length; k++) {
    const prev = changedAt[k - 1] as number;
    const cur = changedAt[k] as number;
    if (cur - prev - 1 <= 2 * CONTEXT) {
      hunkEnd = Math.min(edits.length, cur + 1 + CONTEXT);
    } else {
      hunks.push({ start: hunkStart, end: hunkEnd });
      hunkStart = Math.max(0, cur - CONTEXT);
      hunkEnd = Math.min(edits.length, cur + 1 + CONTEXT);
    }
  }
  hunks.push({ start: hunkStart, end: hunkEnd });

  const out: string[] = [];
  out.push(`--- a/${relativePath}`);
  out.push(`+++ b/${relativePath}`);
  for (const hunk of hunks) {
    let oldCount = 0;
    let newCount = 0;
    let oldStart = -1;
    let newStart = -1;
    for (let idx = hunk.start; idx < hunk.end; idx++) {
      const edit = edits[idx] as Edit;
      if (edit.kind === "same" || edit.kind === "del") {
        if (oldStart < 0) oldStart = edit.base + 1;
        oldCount++;
      }
      if (edit.kind === "same" || edit.kind === "add") {
        if (newStart < 0) newStart = edit.next + 1;
        newCount++;
      }
    }
    // git uses start 0 with count 0 for a pure-add at the top; our
    // scenarios never delete/add the whole file, so starts are >= 1.
    if (oldStart < 0) oldStart = 0;
    if (newStart < 0) newStart = 0;
    out.push(`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`);
    for (let idx = hunk.start; idx < hunk.end; idx++) {
      const edit = edits[idx] as Edit;
      if (edit.kind === "same") {
        out.push(` ${base.lines[edit.base] as string}`);
      } else if (edit.kind === "del") {
        out.push(`-${base.lines[edit.base] as string}`);
        if (edit.base === base.lines.length - 1 && !base.trailingNewline) {
          out.push("\\ No newline at end of file");
        }
      } else {
        out.push(`+${next.lines[edit.next] as string}`);
        if (edit.next === next.lines.length - 1 && !next.trailingNewline) {
          out.push("\\ No newline at end of file");
        }
      }
    }
  }
  return `${out.join("\n")}\n`;
}

/** Convenience: diff text for the race suite's single target file. */
export function buildTotalDiff(baseText: string, newText: string): string {
  return buildUnifiedDiff("total.ts", baseText, newText);
}

/** Re-exported for scenario code that needs the line model. */
export { joinTextLines, splitTextLines };
