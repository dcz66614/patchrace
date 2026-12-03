/**
 * P037-T010 deterministic race scenarios (100 cases).
 *
 * Plan §7.3 categories (fixed counts):
 *   clean        20  R001–R020  no external modification — normal apply
 *   stale        20  R021–R040  human edit before check — stale reject
 *   non-overlap  15  R041–R055  separated edits — clean-rebase candidate + user-accept flow
 *   overlap      15  R056–R070  overlapping / adjacent edits — conflict witness
 *   exchange-win 15  R071–R085  edit inside the commit window — displaced / rollback / recovery
 *   concurrent   10  R086–R095  2/3/5 writers, in-process and child-process
 *   unsupported   5  R096–R100  empty / multi-file / traversal / symlink / binary — fail closed
 *
 * Determinism: every case derives from a fixed seed (`37000 + caseNo`)
 * through `mulberry32`. Same seed => same base, same ops, same patch,
 * same oracle expectation, on every run. No wall-clock, no randomness
 * from the environment, no real user files — all content is synthetic.
 *
 * Separation rules (from the T005 handover, enforced by construction):
 * - "non-overlap" means the two sides' edited spans are separated by at
 *   least one untouched base line (|line distance| >= 2 for single-line
 *   edits). Adjacent edited lines (distance 1) are CONFLICT cases.
 * - Human ops never touch the base file's last line, so the current
 *   text always keeps the base trailing-newline flag. Agent ops touch
 *   the last line only in the designated no-newline cases (R015–R017,
 *   R055), where the generated diff can legally carry the
 *   `\ No newline at end of file` marker after a `-` / `+` line.
 *
 * CRLF bases are NOT in the 100: a CRLF file with an LF unified diff
 * fails `git apply --check` on this VM (verified 2026-12-02, git
 * 2.43.0), so no clean-apply case can be built for it. Recorded as a
 * known limitation for T013, not silently covered.
 */

import { buildUnifiedDiff } from "./diffgen.js";
import {
  applyOps,
  joinTextLines,
  mergeOps,
  oracleDecision,
  oracleSha256,
  splitTextLines,
  type EditOp,
  type OracleConflictBlock,
  type OracleMerge,
} from "./oracle.js";

export type Category =
  | "clean"
  | "stale"
  | "non-overlap"
  | "overlap"
  | "exchange-window"
  | "concurrent"
  | "unsupported";

export type Barrier =
  | "none"
  | "before-check"
  | "before-commit"
  | "exchange-window"
  | "after-exchange"
  | "rollback-failure"
  | "concurrent-inproc"
  | "concurrent-proc"
  | "unsupported";

export type UnsupportedKind =
  | "empty-patch"
  | "multi-file"
  | "traversal"
  | "symlink"
  | "binary";

export interface RaceCase {
  id: string;
  category: Category;
  barrier: Barrier;
  seed: number;
  /** Template letter. */
  template: "A" | "B" | "C" | "D";
  baseText: string;
  agentOps: EditOp[];
  humanOps: EditOp[];
  /** Concurrent cases only: number of simultaneous writers. */
  writers?: number;
  unsupportedKind?: UnsupportedKind;
  /** Clean-rebase cases that continue through user-accept + re-commit. */
  acceptFlow?: boolean;
  /** Exchange-window sub-type (commit-hook injection point). */
  windowKind?: "before-exchange" | "after-exchange" | "rollback-failure" | "precheck";
  baseTrailingNewline: boolean;
  proposedTrailingNewline: boolean;
  currentTrailingNewline: boolean;
  notes: string;
}

export interface CaseExpectation {
  baseSha256: string;
  proposedSha256: string;
  proposedText: string;
  currentSha256: string;
  currentText: string;
  decision: "READY" | "STALE_BASE_CLEAN_REBASE" | "STALE_BASE_CONFLICT";
  mergedSha256: string | null;
  mergedText: string | null;
  conflicts: OracleConflictBlock[];
  /** Byte-exact merged comparison is meaningful for this case. */
  mergedByteExact: boolean;
}

export interface RaceFixture extends RaceCase {
  patchText: string;
  expected: CaseExpectation;
}

/** Deterministic PRNG (mulberry32). */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Pick one element deterministically. */
function pick<T>(rng: () => number, items: readonly T[]): T {
  return items[Math.floor(rng() * items.length)] as T;
}

/** Integer in [lo, hi). */
function int(rng: () => number, lo: number, hi: number): number {
  return lo + Math.floor(rng() * (hi - lo));
}

// ---------------------------------------------------------------- templates

const TEMPLATE_A = [
  "export function total(items: number[]) {",
  "  return items.reduce((sum, item) => sum + item, 0);",
  "}",
  "",
  "export function average(items: number[]) {",
  "  if (items.length === 0) return 0;",
  "  return total(items) / items.length;",
  "}",
  "",
  "export function maxItem(items: number[]) {",
  "  return items.reduce((best, item) => Math.max(best, item), -Infinity);",
  "}",
  "",
  "export function minItem(items: number[]) {",
  "  return items.reduce((best, item) => Math.min(best, item), Infinity);",
  "}",
];

const TEMPLATE_B = [
  "export function isEmail(value: string) {",
  '  return value.includes("@") && value.includes(".");',
  "}",
  "",
  "export function isPhone(value: string) {",
  '  return /^\\+?[0-9 ]+$/.test(value);',
  "}",
  "",
  "export function clamp(value: number, lo: number, hi: number) {",
  "  if (value < lo) return lo;",
  "  if (value > hi) return hi;",
  "  return value;",
  "}",
];

const TEMPLATE_C = [
  "export function trimAll(text: string) {",
  '  return text.trim().replace(/\\s+/g, " ");',
  "}",
  "",
  "export function slugify(text: string) {",
  '  return trimAll(text).toLowerCase().replace(/[^a-z0-9]+/g, "-");',
  "}",
  "",
  "export function truncate(text: string, limit: number) {",
  "  if (text.length <= limit) return text;",
  '  return `${text.slice(0, limit)}...`;',
  "}",
  "",
  "export function padLeft(text: string, width: number) {",
  '  return text.length >= width ? text : " ".repeat(width - text.length) + text;',
  "}",
  "",
  "export function countWords(text: string) {",
  '  return trimAll(text).split(" ").filter(Boolean).length;',
  "}",
];

const TEMPLATE_D = [
  ...TEMPLATE_A,
  "",
  "export function sumSquares(items: number[]) {",
  "  return items.reduce((sum, item) => sum + item * item, 0);",
  "}",
  "",
  "export function product(items: number[]) {",
  "  return items.reduce((acc, item) => acc * item, 1);",
  "}",
];

export const TEMPLATES: Record<RaceCase["template"], string[]> = {
  A: TEMPLATE_A,
  B: TEMPLATE_B,
  C: TEMPLATE_C,
  D: TEMPLATE_D,
};

/** Lines worth editing: non-blank lines that are not a lone brace. */
function editableLines(lines: string[]): number[] {
  const out: number[] = [];
  lines.forEach((line, i) => {
    const trimmed = line.trim();
    if (trimmed !== "" && trimmed !== "}" && trimmed !== "{") out.push(i);
  });
  return out;
}

/** The book §8.2 line: agent clamps negatives, human takes absolutes. */
function agentVariant(line: string, tag: string): string {
  if (line.includes("sum + item, 0")) {
    return line.replace("sum + item, 0", "sum + Math.max(0, item), 0");
  }
  return `${line} // agent-${tag}`;
}

function humanVariant(line: string, tag: string): string {
  if (line.includes("sum + item, 0")) {
    return line.replace("sum + item, 0", "sum + Math.abs(item), 0");
  }
  return `${line} // human-${tag}`;
}

function agentInsertText(tag: string): string[] {
  return [`  // agent note ${tag}`];
}

function humanInsertText(tag: string): string[] {
  return [`  // human note ${tag}`];
}

// ---------------------------------------------------------------- builders

interface CaseDraft {
  category: Category;
  barrier: Barrier;
  template: RaceCase["template"];
  agentOps: EditOp[];
  humanOps: EditOp[];
  writers?: number;
  unsupportedKind?: UnsupportedKind;
  acceptFlow?: boolean;
  windowKind?: RaceCase["windowKind"];
  baseTrailingNewline?: boolean;
  proposedTrailingNewline?: boolean;
  currentTrailingNewline?: boolean;
  notes: string;
}

function buildCase(id: string, seed: number, draft: CaseDraft): RaceCase {
  const baseLines = TEMPLATES[draft.template];
  const baseTrailingNewline = draft.baseTrailingNewline ?? true;
  const proposedTrailingNewline = draft.proposedTrailingNewline ?? baseTrailingNewline;
  const currentTrailingNewline = draft.currentTrailingNewline ?? baseTrailingNewline;
  const baseText = joinTextLines(baseLines, baseTrailingNewline);
  return {
    id,
    category: draft.category,
    barrier: draft.barrier,
    seed,
    template: draft.template,
    baseText,
    agentOps: draft.agentOps,
    humanOps: draft.humanOps,
    ...(draft.writers !== undefined ? { writers: draft.writers } : {}),
    ...(draft.unsupportedKind !== undefined ? { unsupportedKind: draft.unsupportedKind } : {}),
    ...(draft.acceptFlow !== undefined ? { acceptFlow: draft.acceptFlow } : {}),
    ...(draft.windowKind !== undefined ? { windowKind: draft.windowKind } : {}),
    baseTrailingNewline,
    proposedTrailingNewline,
    currentTrailingNewline,
    notes: draft.notes,
  };
}

/** Single-line replace of an editable line by the agent. */
function agentReplace(lines: string[], rng: () => number, tag: string, exclude: number[] = []): { op: EditOp; line: number } {
  const candidates = editableLines(lines).filter((l) => !exclude.includes(l));
  const line = pick(rng, candidates);
  return { op: { kind: "replace", line, text: agentVariant(lines[line] as string, tag) }, line };
}

/** Single-line replace of an editable line by the human. */
function humanReplace(lines: string[], rng: () => number, tag: string, exclude: number[] = []): { op: EditOp; line: number } {
  const candidates = editableLines(lines).filter((l) => !exclude.includes(l));
  const line = pick(rng, candidates);
  return { op: { kind: "replace", line, text: humanVariant(lines[line] as string, tag) }, line };
}

/** Human replace on a line at least `minDistance` away from every agent line. */
function humanReplaceFar(
  lines: string[],
  rng: () => number,
  tag: string,
  agentLines: number[],
  minDistance: number,
): { op: EditOp; line: number } {
  const last = lines.length - 1;
  const candidates = editableLines(lines).filter(
    (l) => l !== last && agentLines.every((a) => Math.abs(l - a) >= minDistance),
  );
  if (candidates.length === 0) throw new Error(`scenarios: no far human line (minDistance ${minDistance})`);
  const line = pick(rng, candidates);
  return { op: { kind: "replace", line, text: humanVariant(lines[line] as string, tag) }, line };
}

/** Human replace on a line adjacent to an agent line (distance exactly 1). */
function humanReplaceAdjacent(
  lines: string[],
  rng: () => number,
  tag: string,
  agentLine: number,
): { op: EditOp; line: number } {
  const last = lines.length - 1;
  const candidates = [agentLine - 1, agentLine + 1].filter(
    (l) => l >= 0 && l < lines.length && l !== last && editableLines(lines).includes(l),
  );
  if (candidates.length === 0) throw new Error(`scenarios: no adjacent human line for agent line ${agentLine}`);
  const line = pick(rng, candidates);
  return { op: { kind: "replace", line, text: humanVariant(lines[line] as string, tag) }, line };
}

function agentInsert(lines: string[], rng: () => number, tag: string): { op: EditOp; at: number } {
  const at = int(rng, 1, lines.length - 1);
  return { op: { kind: "insert", at, text: agentInsertText(tag) }, at };
}

function humanInsert(lines: string[], rng: () => number, tag: string): { op: EditOp; at: number } {
  const at = int(rng, 1, lines.length - 1);
  return { op: { kind: "insert", at, text: humanInsertText(tag) }, at };
}

export function buildCases(): RaceCase[] {
  const cases: RaceCase[] = [];
  const id = (n: number): string => `R${String(n).padStart(3, "0")}`;
  const seedFor = (n: number): number => 37000 + n;

  // ---- Category 1: clean, R001–R020 (barrier "none") ----
  for (let n = 1; n <= 20; n++) {
    const rng = mulberry32(seedFor(n));
    const tag = String(n);
    if (n <= 8) {
      const lines = TEMPLATES.A;
      const { op } = agentReplace(lines, rng, tag);
      cases.push(buildCase(id(n), seedFor(n), {
        category: "clean", barrier: "none", template: "A", agentOps: [op], humanOps: [],
        notes: "single-line agent replace, no external modification",
      }));
    } else if (n <= 12) {
      const template = (["B", "C", "D", "A"] as const)[(n - 9) % 4] as RaceCase["template"];
      const lines = TEMPLATES[template];
      const a1 = agentReplace(lines, rng, `${tag}a`);
      const ins = agentInsert(lines, rng, `${tag}b`);
      cases.push(buildCase(id(n), seedFor(n), {
        category: "clean", barrier: "none", template, agentOps: [a1.op, ins.op], humanOps: [],
        notes: "two-hunk agent patch (replace + insert), no external modification",
      }));
    } else if (n === 13) {
      const lines = TEMPLATES.C;
      const del = pick(rng, editableLines(lines).slice(0, 10));
      cases.push(buildCase(id(n), seedFor(n), {
        category: "clean", barrier: "none", template: "C",
        agentOps: [{ kind: "delete", line: del }], humanOps: [],
        notes: "agent deletes one line, no external modification",
      }));
    } else if (n === 14) {
      const lines = TEMPLATES.D;
      cases.push(buildCase(id(n), seedFor(n), {
        category: "clean", barrier: "none", template: "D",
        agentOps: [{ kind: "deleteRange", from: 9, to: 11 }], humanOps: [],
        notes: "agent deletes a two-line range, no external modification",
      }));
    } else if (n === 15) {
      // Base has NO trailing newline; agent replaces the last line so the
      // diff can legally carry the marker after a `-` / `+` line.
      const lines = TEMPLATES.A;
      const last = lines.length - 1;
      cases.push(buildCase(id(n), seedFor(n), {
        category: "clean", barrier: "none", template: "A",
        agentOps: [{ kind: "replace", line: last, text: agentVariant(lines[last] as string, tag) }],
        humanOps: [],
        baseTrailingNewline: false, proposedTrailingNewline: false,
        notes: "no trailing newline on base and proposed; agent replaces last line",
      }));
    } else if (n === 16) {
      // Base HAS a trailing newline; proposed does NOT (agent replaces last line).
      const lines = TEMPLATES.A;
      const last = lines.length - 1;
      cases.push(buildCase(id(n), seedFor(n), {
        category: "clean", barrier: "none", template: "A",
        agentOps: [{ kind: "replace", line: last, text: agentVariant(lines[last] as string, tag) }],
        humanOps: [],
        baseTrailingNewline: true, proposedTrailingNewline: false,
        notes: "proposed drops the trailing newline; agent replaces last line",
      }));
    } else if (n === 17) {
      // Base has NO trailing newline; proposed GAINS one.
      const lines = TEMPLATES.A;
      const last = lines.length - 1;
      cases.push(buildCase(id(n), seedFor(n), {
        category: "clean", barrier: "none", template: "A",
        agentOps: [{ kind: "replace", line: last, text: agentVariant(lines[last] as string, tag) }],
        humanOps: [],
        baseTrailingNewline: false, proposedTrailingNewline: true,
        notes: "proposed gains a trailing newline; agent replaces last line",
      }));
    } else {
      // R018–R020: multi-hunk on the long template (top + bottom).
      const lines = TEMPLATES.D;
      const top = agentReplace(lines, rng, `${tag}t`, [20, 21, 22, 23, 24, 25]);
      const bottom = agentReplace(lines, rng, `${tag}b`, [0, 1, 2, 3, 4, 5]);
      cases.push(buildCase(id(n), seedFor(n), {
        category: "clean", barrier: "none", template: "D",
        agentOps: [top.op, bottom.op], humanOps: [],
        notes: "multi-hunk agent patch on the long template, no external modification",
      }));
    }
  }

  // ---- Category 2: stale, R021–R040 (barrier "before-check", no accept) ----
  for (let n = 21; n <= 40; n++) {
    const rng = mulberry32(seedFor(n));
    const tag = String(n);
    const template = (["A", "B", "C", "D"] as const)[n % 4] as RaceCase["template"];
    const lines = TEMPLATES[template];
    const a1 = agentReplace(lines, rng, `${tag}a`);
    if (n <= 30) {
      // Overlap -> CONFLICT. Sub-variants rotate.
      const sub = (n - 21) % 4;
      let humanOp: EditOp;
      let note: string;
      if (sub === 0) {
        humanOp = { kind: "replace", line: a1.line, text: humanVariant(lines[a1.line] as string, `${tag}h`) };
        note = "human edits the SAME line differently -> conflict";
      } else if (sub === 1) {
        const adj = humanReplaceAdjacent(lines, rng, `${tag}h`, a1.line);
        humanOp = adj.op;
        note = "human edits the line ADJACENT to the agent line -> conflict (T005 rule)";
      } else if (sub === 2) {
        humanOp = { kind: "delete", line: a1.line };
        note = "human DELETES the line the agent modified -> conflict";
      } else {
        const at = a1.line + 1;
        humanOp = { kind: "insert", at, text: humanInsertText(`${tag}h`) };
        // Insert at agentLine+1 with agent replacing agentLine: the
        // insert point sits exactly at the end of the agent span
        // (gap 0) -> conflict by the oracle separation rule.
        note = "human inserts exactly at the end of the agent span -> conflict";
      }
      cases.push(buildCase(id(n), seedFor(n), {
        category: "stale", barrier: "before-check", template,
        agentOps: [a1.op], humanOps: [humanOp], notes: note,
      }));
    } else if (n <= 38) {
      // Non-overlap -> CLEAN_REBASE candidate, no auto-commit.
      const minDistance = n % 2 === 0 ? 2 : 4; // boundary (one unchanged line) and wider
      const h1 = humanReplaceFar(lines, rng, `${tag}h`, [a1.line], minDistance);
      cases.push(buildCase(id(n), seedFor(n), {
        category: "stale", barrier: "before-check", template,
        agentOps: [a1.op], humanOps: [h1.op],
        notes: `human edits a line ${minDistance}+ away -> clean-rebase candidate, not applied`,
      }));
    } else {
      // Identical edit on both sides -> clean merge, merged == current == proposed.
      const humanOp: EditOp = { kind: "replace", line: a1.line, text: agentVariant(lines[a1.line] as string, `${tag}a`) };
      cases.push(buildCase(id(n), seedFor(n), {
        category: "stale", barrier: "before-check", template,
        agentOps: [a1.op], humanOps: [humanOp],
        notes: "human made the IDENTICAL edit -> clean merge, merged == current == proposed",
      }));
    }
  }

  // ---- Category 3: non-overlap + user-accept flow, R041–R055 ----
  for (let n = 41; n <= 55; n++) {
    const rng = mulberry32(seedFor(n));
    const tag = String(n);
    const template = (["A", "B", "C", "D"] as const)[n % 4] as RaceCase["template"];
    const lines = TEMPLATES[template];
    if (n === 55) {
      // No-trailing-newline accept flow: base/proposed/current all lack
      // the final newline; agent replaces the last line.
      const last = lines.length - 1;
      const a1 = { kind: "replace", line: last, text: agentVariant(lines[last] as string, tag) } as EditOp;
      const h1 = humanReplaceFar(lines, rng, `${tag}h`, [last], 2);
      cases.push(buildCase(id(n), seedFor(n), {
        category: "non-overlap", barrier: "before-check", template,
        agentOps: [a1], humanOps: [h1.op], acceptFlow: true,
        baseTrailingNewline: false, proposedTrailingNewline: false, currentTrailingNewline: false,
        notes: "no-trailing-newline clean rebase, then user-accept + re-commit",
      }));
      continue;
    }
    const a1 = agentReplace(lines, rng, `${tag}a`);
    const minDistance = n % 3 === 0 ? 2 : 3 + (n % 3); // 2 = boundary, else wider
    const h1 = humanReplaceFar(lines, rng, `${tag}h`, [a1.line], minDistance);
    const extra: EditOp[] = [];
    if (n % 4 === 0) {
      // Second human edit, also far from the agent edit.
      const h2 = humanReplaceFar(lines, rng, `${tag}h2`, [a1.line, h1.line], minDistance);
      extra.push(h2.op);
    }
    cases.push(buildCase(id(n), seedFor(n), {
      category: "non-overlap", barrier: "before-check", template,
      agentOps: [a1.op], humanOps: [h1.op, ...extra], acceptFlow: true,
      notes: `separated edits (distance ${minDistance}+) -> clean-rebase candidate, user accepts, fresh base, re-commit applies merged`,
    }));
  }

  // ---- Category 4: overlap, R056–R070 (barrier "before-check") ----
  for (let n = 56; n <= 70; n++) {
    const rng = mulberry32(seedFor(n));
    const tag = String(n);
    const template = (["A", "B", "C", "D"] as const)[n % 4] as RaceCase["template"];
    const lines = TEMPLATES[template];
    const a1 = agentReplace(lines, rng, `${tag}a`);
    const sub = (n - 56) % 5;
    let humanOps: EditOp[];
    let note: string;
    if (sub === 0) {
      humanOps = [{ kind: "replace", line: a1.line, text: humanVariant(lines[a1.line] as string, `${tag}h`) }];
      note = "same line, different text -> conflict";
    } else if (sub === 1) {
      const adj = humanReplaceAdjacent(lines, rng, `${tag}h`, a1.line);
      humanOps = [adj.op];
      note = "adjacent line -> conflict (T005 rule)";
    } else if (sub === 2) {
      humanOps = [{ kind: "delete", line: a1.line }];
      note = "human deletes the agent-modified line -> conflict";
    } else if (sub === 3) {
      const at = a1.line;
      humanOps = [{ kind: "insert", at, text: humanInsertText(`${tag}h`) }];
      note = "human inserts at the START of the agent span -> conflict";
    } else {
      // Overlapping ranges: agent replaces one line, human replaces a
      // 2-line range covering it.
      const from = Math.max(0, a1.line - 1);
      const to = Math.min(lines.length - 1, a1.line + 1);
      const text = (lines.slice(from, to) as string[]).map((l, i) => humanVariant(l, `${tag}h${i}`));
      humanOps = [{ kind: "replaceRange", from, to, text }];
      note = "human replaces a range overlapping the agent line -> conflict";
    }
    cases.push(buildCase(id(n), seedFor(n), {
      category: "overlap", barrier: "before-check", template,
      agentOps: [a1.op], humanOps, notes: note,
    }));
  }

  // ---- Category 5: exchange window, R071–R085 ----
  for (let n = 71; n <= 85; n++) {
    const rng = mulberry32(seedFor(n));
    const tag = String(n);
    const template = (["A", "B", "C", "D"] as const)[n % 4] as RaceCase["template"];
    const lines = TEMPLATES[template];
    const a1 = agentReplace(lines, rng, `${tag}a`);
    // The window writer is a human edit; overlap vs non-overlap is
    // irrelevant to the commit provider (hash check only), so vary it.
    const h1 =
      n % 2 === 0
        ? { kind: "replace", line: a1.line, text: humanVariant(lines[a1.line] as string, `${tag}h`) } as EditOp
        : humanReplaceFar(lines, rng, `${tag}h`, [a1.line], 2).op;
    if (n <= 75) {
      cases.push(buildCase(id(n), seedFor(n), {
        category: "exchange-window", barrier: "exchange-window", template,
        agentOps: [a1.op], humanOps: [h1], windowKind: "before-exchange",
        notes: "writer lands between step-2 record and the exchange -> displaced != BASE -> rollback, STAGED_ONLY",
      }));
    } else if (n <= 80) {
      cases.push(buildCase(id(n), seedFor(n), {
        category: "exchange-window", barrier: "after-exchange", template,
        agentOps: [a1.op], humanOps: [h1], windowKind: "after-exchange",
        notes: "writer lands after the exchange, before verification -> RECOVERY_REQUIRED, newer version kept",
      }));
    } else if (n <= 83) {
      cases.push(buildCase(id(n), seedFor(n), {
        category: "exchange-window", barrier: "rollback-failure", template,
        agentOps: [a1.op], humanOps: [h1], windowKind: "rollback-failure",
        notes: "exchange-window writer + staged file removed before rollback -> RECOVERY_REQUIRED",
      }));
    } else {
      cases.push(buildCase(id(n), seedFor(n), {
        category: "exchange-window", barrier: "before-commit", template,
        agentOps: [a1.op], humanOps: [h1], windowKind: "precheck",
        notes: "writer lands before the commit call -> step-2 precheck refuses, STAGED_ONLY",
      }));
    }
  }

  // ---- Category 6: concurrent writers, R086–R095 ----
  const writerCounts: Array<{ n: number; writers: number; barrier: Barrier }> = [
    { n: 86, writers: 2, barrier: "concurrent-inproc" },
    { n: 87, writers: 3, barrier: "concurrent-inproc" },
    { n: 88, writers: 5, barrier: "concurrent-inproc" },
    { n: 89, writers: 2, barrier: "concurrent-inproc" },
    { n: 90, writers: 5, barrier: "concurrent-inproc" },
    { n: 91, writers: 2, barrier: "concurrent-proc" },
    { n: 92, writers: 3, barrier: "concurrent-proc" },
    { n: 93, writers: 5, barrier: "concurrent-proc" },
    { n: 94, writers: 3, barrier: "concurrent-proc" },
    { n: 95, writers: 5, barrier: "concurrent-proc" },
  ];
  for (const { n, writers, barrier } of writerCounts) {
    // Agent ops are per-writer and filled in by the runner (each writer
    // replaces a different editable line); the case-level agentOps hold
    // writer 0's edit so the fixture still has a representative patch.
    const lines = TEMPLATES.D;
    const editable = editableLines(lines);
    const line = editable[(n * 3) % editable.length] as number;
    cases.push(buildCase(id(n), seedFor(n), {
      category: "concurrent", barrier, template: "D",
      agentOps: [{ kind: "replace", line, text: agentVariant(lines[line] as string, `${n}w0`) }],
      humanOps: [], writers,
      notes: `${writers} simultaneous writers on one target (${barrier === "concurrent-proc" ? "child processes" : "in-process Promise.all"}); oracle: 0 lost + legal final state, APPLIED count is timing-dependent (never asserted >= 1)`,
    }));
  }

  // ---- Category 7: unsupported, R096–R100 ----
  const unsupported: Array<{ n: number; kind: UnsupportedKind; note: string }> = [
    { n: 96, kind: "empty-patch", note: "empty patch text -> EMPTY_PATCH, target unchanged" },
    { n: 97, kind: "multi-file", note: "diff touching two files -> rejected, target unchanged" },
    { n: 98, kind: "traversal", note: "diff target escapes the workspace (../) -> rejected, target unchanged" },
    { n: 99, kind: "symlink", note: "target is a symlink -> snapshot refuses, target unchanged" },
    { n: 100, kind: "binary", note: "target contains NUL bytes -> snapshot refuses, target unchanged" },
  ];
  for (const { n, kind, note } of unsupported) {
    const rng = mulberry32(seedFor(n));
    const lines = TEMPLATES.A;
    const a1 = agentReplace(lines, rng, String(n));
    cases.push(buildCase(id(n), seedFor(n), {
      category: "unsupported", barrier: "unsupported", template: "A",
      agentOps: [a1.op], humanOps: [], unsupportedKind: kind, notes: note,
    }));
  }

  // Final invariant: exactly 100, ids unique and ordered.
  if (cases.length !== 100) throw new Error(`scenarios: expected 100 cases, built ${cases.length}`);
  const seen = new Set(cases.map((c) => c.id));
  if (seen.size !== 100) throw new Error("scenarios: duplicate case ids");
  return cases;
}

/** Trailing-newline flag of the oracle merged text (clean cases only). */
function mergedTrailingNewline(c: RaceCase, baseLines: string[]): boolean {
  const last = baseLines.length - 1;
  const agentTouchesLast = c.agentOps.some((op) => {
    if (op.kind === "replace") return op.line === last;
    if (op.kind === "replaceRange") return op.to - 1 === last;
    if (op.kind === "delete") return op.line === last;
    if (op.kind === "deleteRange") return op.to - 1 === last;
    if (op.kind === "insert") return op.at === last + 1;
    return false;
  });
  const humanTouchesLast = c.humanOps.some((op) => {
    if (op.kind === "replace") return op.line === last;
    if (op.kind === "replaceRange") return op.to - 1 === last;
    if (op.kind === "delete") return op.line === last;
    if (op.kind === "deleteRange") return op.to - 1 === last;
    if (op.kind === "insert") return op.at === last + 1;
    return false;
  });
  if (agentTouchesLast) return c.proposedTrailingNewline;
  if (humanTouchesLast) return c.currentTrailingNewline;
  return c.baseTrailingNewline;
}

/** Compute the oracle expectation for one case. */
export function expectationFor(c: RaceCase): CaseExpectation {
  const base = splitTextLines(c.baseText);
  const proposedLines = applyOps(base.lines, c.agentOps);
  const currentLines = applyOps(base.lines, c.humanOps);
  const proposedText = joinTextLines(proposedLines, c.proposedTrailingNewline);
  const currentText = joinTextLines(currentLines, c.currentTrailingNewline);
  const merge: OracleMerge = mergeOps(base.lines, c.agentOps, c.humanOps);
  const decision = oracleDecision(c.humanOps.length > 0, merge);
  let mergedText: string | null = null;
  let mergedSha256: string | null = null;
  if (merge.kind === "CLEAN") {
    mergedText = joinTextLines(merge.mergedLines, mergedTrailingNewline(c, base.lines));
    mergedSha256 = oracleSha256(mergedText);
  }
  return {
    baseSha256: oracleSha256(c.baseText),
    proposedSha256: oracleSha256(proposedText),
    proposedText,
    currentSha256: oracleSha256(currentText),
    currentText,
    decision,
    mergedSha256,
    mergedText,
    conflicts: merge.conflicts,
    mergedByteExact: true,
  };
}

/** Build the self-contained JSON fixture for one case. */
export function fixtureFor(c: RaceCase): RaceFixture {
  const expected = expectationFor(c);
  return {
    ...c,
    patchText: buildUnifiedDiff("total.ts", c.baseText, expected.proposedText),
    expected,
  };
}

/** All 100 fixtures, in id order. */
export function buildFixtures(): RaceFixture[] {
  return buildCases().map((c) => fixtureFor(c));
}
