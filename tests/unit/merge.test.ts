/**
 * P037-T005 — three-way merge unit tests (Vitest).
 *
 * Coverage required by plan §5 T005 + task card:
 * non-overlapping edits clean merge, overlapping edits conflict,
 * same-value edit, EOF / trailing-newline boundaries, plus
 * fail-closed UNSUPPORTED inputs — and staging of the artefacts
 * through the T003 store (`merged.bin` / `witness.json`).
 *
 * Fixtures are the project book §8 synthetic samples: the §8.1 base,
 * the §8.2 agent patch result, and the §8.3 human edit. Expected
 * merged bytes and conflict ranges are written out by hand in this
 * file (an independent oracle), not computed by the code under test.
 * One finding is recorded here, not hidden: the literal §8.2 + §8.3
 * pair conflicts under git merge-file (adjacent-line edits), so the
 * clean-merge fixture uses the same two edits with one unchanged
 * line between them, and the literal book pair has its own regression
 * test asserting CONFLICT.
 * The merge itself only ever works on buffers; the workspace file
 * written here exists solely to prove the target is never touched.
 */
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { sha256Bytes } from "../../src/core/hash.js";
import {
  mergeOutcomeToCheckResult,
  mergeThreeWay,
  stageMerge,
  type MergeOutcome,
} from "../../src/core/merge.js";
import { parseConflictBlocks } from "../../src/core/witness.js";
import { PatchStore } from "../../src/storage/store.js";
import { MAX_FILE_BYTES } from "../../src/core/types.js";

const tmpDirs: string[] = [];

afterEach(async () => {
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop() as string;
    await rm(dir, { recursive: true, force: true });
  }
});

async function freshWorkspace(): Promise<string> {
  const ws = await mkdtemp(join(tmpdir(), "patchrace-t005-ws-"));
  tmpDirs.push(ws);
  await mkdir(join(ws, "src"), { recursive: true });
  return ws;
}

async function freshStateRoot(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "patchrace-t005-state-"));
  tmpDirs.push(dir);
  return dir;
}

const buf = (text: string): Buffer => Buffer.from(text, "utf8");

// Project book §8.1 base.
const BASE_TEXT =
  "export function total(items: number[]) {\n" +
  "  return items.reduce((sum, item) => sum + item, 0);\n" +
  "}\n";
// Project book §8.2 agent proposal (patch applied to the base).
const PROPOSED_TEXT =
  "export function total(items: number[]) {\n" +
  "  return items.reduce((sum, item) => sum + Math.max(0, item), 0);\n" +
  "}\n";
// Project book §8.3 human edit: signature line only — a different
// line from the agent's edit, so the two edits must merge cleanly.
const HUMAN_NON_OVERLAP_TEXT =
  "export function total(items: number[], includeNegative = true) {\n" +
  "  return items.reduce((sum, item) => sum + item, 0);\n" +
  "}\n";
// NOTE (T005 finding, verified against git 2.43.0 directly): the
// literal book pair — §8.3 human edit (line 1) + §8.2 agent edit
// (line 2) — is NOT a clean merge under `git merge-file`: the two
// edits touch adjacent lines with no unchanged line between them, so
// git reports one conflict block spanning both lines (exit 1). The
// book's "不同区段" clean case therefore needs at least one unchanged
// line separating the edits. The fixtures below are the same two
// edits with such a separator line; the literal book pair is covered
// by the "book §8.2 + §8.3 pair conflicts" regression test instead.
// (Flagged in the T005 handoff for T013 / final review.)
const SEPARATED_BASE_TEXT =
  "export function total(items: number[]) {\n" +
  "  // Sum every item.\n" +
  "  return items.reduce((sum, item) => sum + item, 0);\n" +
  "}\n";
const SEPARATED_HUMAN_TEXT =
  "export function total(items: number[], includeNegative = true) {\n" +
  "  // Sum every item.\n" +
  "  return items.reduce((sum, item) => sum + item, 0);\n" +
  "}\n";
const SEPARATED_PROPOSED_TEXT =
  "export function total(items: number[]) {\n" +
  "  // Sum every item.\n" +
  "  return items.reduce((sum, item) => sum + Math.max(0, item), 0);\n" +
  "}\n";
// Hand-written clean-merge expectation: both edits present.
const CLEAN_MERGED_TEXT =
  "export function total(items: number[], includeNegative = true) {\n" +
  "  // Sum every item.\n" +
  "  return items.reduce((sum, item) => sum + Math.max(0, item), 0);\n" +
  "}\n";
// Human edit that touches the SAME return line as the agent, with a
// different value — a true conflict (book §8: "双方对同一行作出不兼容
// 修改 … 应输出 STALE_BASE_CONFLICT").
const HUMAN_OVERLAP_TEXT =
  "export function total(items: number[]) {\n" +
  "  return items.reduce((sum, item) => sum + Math.abs(item), 0);\n" +
  "}\n";
// Hand-written conflict-merge expectation, exactly as git merge-file
// --diff3 emits it (labels CURRENT / BASE / AGENT, in that order).
const CONFLICT_MERGED_TEXT =
  "export function total(items: number[]) {\n" +
  "<<<<<<< CURRENT\n" +
  "  return items.reduce((sum, item) => sum + Math.abs(item), 0);\n" +
  "||||||| BASE\n" +
  "  return items.reduce((sum, item) => sum + item, 0);\n" +
  "=======\n" +
  "  return items.reduce((sum, item) => sum + Math.max(0, item), 0);\n" +
  ">>>>>>> AGENT\n" +
  "}\n";

function assertClean(outcome: MergeOutcome): asserts outcome is Extract<MergeOutcome, { kind: "CLEAN" }> {
  expect(outcome.kind).toBe("CLEAN");
}

function assertConflict(outcome: MergeOutcome): asserts outcome is Extract<MergeOutcome, { kind: "CONFLICT" }> {
  expect(outcome.kind).toBe("CONFLICT");
}

describe("mergeThreeWay — clean merge", () => {
  it("merges non-overlapping edits (human signature + agent return, one unchanged line between them): both edits in the candidate, no markers", () => {
    const outcome = mergeThreeWay({
      base: buf(SEPARATED_BASE_TEXT),
      current: buf(SEPARATED_HUMAN_TEXT),
      proposed: buf(SEPARATED_PROPOSED_TEXT),
    });
    assertClean(outcome);
    expect(outcome.decision).toBe("STALE_BASE_CLEAN_REBASE");
    expect(outcome.merged.toString("utf8")).toBe(CLEAN_MERGED_TEXT);
    expect(outcome.mergedSha256).toBe(sha256Bytes(buf(CLEAN_MERGED_TEXT)));
    expect(outcome.conflicts).toEqual([]);
    expect(outcome.conflictCount).toBe(0);
    expect(outcome.merged.toString("utf8")).not.toContain("<<<<<<<");
  });

  it("returns the proposal unchanged when the current file still equals the base", () => {
    const outcome = mergeThreeWay({ base: buf(SEPARATED_BASE_TEXT), current: buf(SEPARATED_BASE_TEXT), proposed: buf(SEPARATED_PROPOSED_TEXT) });
    assertClean(outcome);
    expect(outcome.merged.toString("utf8")).toBe(SEPARATED_PROPOSED_TEXT);
  });

  it("returns the current file unchanged when the proposal still equals the base", () => {
    const outcome = mergeThreeWay({
      base: buf(SEPARATED_BASE_TEXT),
      current: buf(SEPARATED_HUMAN_TEXT),
      proposed: buf(SEPARATED_BASE_TEXT),
    });
    assertClean(outcome);
    expect(outcome.merged.toString("utf8")).toBe(SEPARATED_HUMAN_TEXT);
  });

  it("returns the base unchanged when all three inputs are identical", () => {
    const outcome = mergeThreeWay({ base: buf(BASE_TEXT), current: buf(BASE_TEXT), proposed: buf(BASE_TEXT) });
    assertClean(outcome);
    expect(outcome.merged.toString("utf8")).toBe(BASE_TEXT);
  });

  it("merges a same-value edit on both sides once (no duplicate, no conflict)", () => {
    const base = buf("l1\nl2\n");
    const edited = buf("l1 SAME\nl2\n");
    const outcome = mergeThreeWay({ base, current: edited, proposed: buf("l1 SAME\nl2\n") });
    assertClean(outcome);
    expect(outcome.merged.toString("utf8")).toBe("l1 SAME\nl2\n");
  });

  it("merges an empty base with a one-sided addition", () => {
    const outcome = mergeThreeWay({ base: buf(""), current: buf("x\n"), proposed: buf("") });
    assertClean(outcome);
    expect(outcome.merged.toString("utf8")).toBe("x\n");
  });

  it("merges three empty inputs to an empty candidate", () => {
    const outcome = mergeThreeWay({ base: buf(""), current: buf(""), proposed: buf("") });
    assertClean(outcome);
    expect(outcome.merged.length).toBe(0);
  });

  it("preserves CRLF line endings in a clean merge", () => {
    const outcome = mergeThreeWay({
      base: buf("l1\r\nl2\r\nl3\r\n"),
      current: buf("l1 HUMAN\r\nl2\r\nl3\r\n"),
      proposed: buf("l1\r\nl2\r\nl3 AGENT\r\n"),
    });
    assertClean(outcome);
    expect(outcome.merged.toString("utf8")).toBe("l1 HUMAN\r\nl2\r\nl3 AGENT\r\n");
  });
});

describe("mergeThreeWay — conflict", () => {
  it("book §8.2 + §8.3 pair conflicts under git merge-file: the edits touch adjacent lines (1 and 2) with no unchanged line between them", () => {
    const outcome = mergeThreeWay({
      base: buf(BASE_TEXT),
      current: buf(HUMAN_NON_OVERLAP_TEXT),
      proposed: buf(PROPOSED_TEXT),
    });
    assertConflict(outcome);
    expect(outcome.decision).toBe("STALE_BASE_CONFLICT");
    expect(outcome.conflictCount).toBe(1);
    // Hand-annotated oracle, exactly as git 2.43.0 emits it: the single
    // block spans lines 1–10 and carries both lines of each side.
    expect(outcome.merged.toString("utf8")).toBe(
      "<<<<<<< CURRENT\n" +
        "export function total(items: number[], includeNegative = true) {\n" +
        "  return items.reduce((sum, item) => sum + item, 0);\n" +
        "||||||| BASE\n" +
        "export function total(items: number[]) {\n" +
        "  return items.reduce((sum, item) => sum + item, 0);\n" +
        "=======\n" +
        "export function total(items: number[]) {\n" +
        "  return items.reduce((sum, item) => sum + Math.max(0, item), 0);\n" +
        ">>>>>>> AGENT\n" +
        "}\n",
    );
    expect(outcome.conflicts).toEqual([
      {
        id: "conflict-1",
        startLine: 1,
        endLine: 10,
        base: [
          "export function total(items: number[]) {",
          "  return items.reduce((sum, item) => sum + item, 0);",
        ],
        current: [
          "export function total(items: number[], includeNegative = true) {",
          "  return items.reduce((sum, item) => sum + item, 0);",
        ],
        agent: [
          "export function total(items: number[]) {",
          "  return items.reduce((sum, item) => sum + Math.max(0, item), 0);",
        ],
      },
    ]);
  });

  it("reports a true conflict when both sides change the same line differently (book §8)", () => {
    const outcome = mergeThreeWay({
      base: buf(BASE_TEXT),
      current: buf(HUMAN_OVERLAP_TEXT),
      proposed: buf(PROPOSED_TEXT),
    });
    assertConflict(outcome);
    expect(outcome.decision).toBe("STALE_BASE_CONFLICT");
    expect(outcome.conflictCount).toBe(1);
    expect(outcome.merged.toString("utf8")).toBe(CONFLICT_MERGED_TEXT);
    expect(outcome.mergedSha256).toBe(sha256Bytes(buf(CONFLICT_MERGED_TEXT)));
    // Hand-annotated oracle: the marker block spans lines 2–8 of the
    // merged output (1-based, inclusive), with the three sections verbatim.
    expect(outcome.conflicts).toEqual([
      {
        id: "conflict-1",
        startLine: 2,
        endLine: 8,
        base: ["  return items.reduce((sum, item) => sum + item, 0);"],
        current: ["  return items.reduce((sum, item) => sum + Math.abs(item), 0);"],
        agent: ["  return items.reduce((sum, item) => sum + Math.max(0, item), 0);"],
      },
    ]);
    // The parsed witness re-derived from the merged bytes agrees.
    expect(parseConflictBlocks(outcome.merged.toString("utf8"))).toEqual(outcome.conflicts);
  });

  it("reports two separate conflict blocks for two separated overlapping edits", () => {
    const base = buf("l1\nl2\nl3\nl4\nl5\nl6\n");
    const current = buf("l1 H\nl2\nl3\nl4\nl5 H\nl6\n");
    const proposed = buf("l1 A\nl2\nl3\nl4\nl5 A\nl6\n");
    const outcome = mergeThreeWay({ base, current, proposed });
    assertConflict(outcome);
    expect(outcome.conflictCount).toBe(2);
    // Hand-annotated oracle: block 1 spans lines 1–7, block 2 spans
    // lines 11–17 of the merged output.
    expect(outcome.conflicts).toEqual([
      { id: "conflict-1", startLine: 1, endLine: 7, base: ["l1"], current: ["l1 H"], agent: ["l1 A"] },
      { id: "conflict-2", startLine: 11, endLine: 17, base: ["l5"], current: ["l5 H"], agent: ["l5 A"] },
    ]);
  });

  it("never auto-selects a side: the conflict output keeps both versions behind markers", () => {
    const outcome = mergeThreeWay({
      base: buf(BASE_TEXT),
      current: buf(HUMAN_OVERLAP_TEXT),
      proposed: buf(PROPOSED_TEXT),
    });
    assertConflict(outcome);
    const text = outcome.merged.toString("utf8");
    expect(text).toContain("Math.abs(item)");
    expect(text).toContain("Math.max(0, item)");
    expect(text).toContain("<<<<<<< CURRENT");
    expect(text).toContain(">>>>>>> AGENT");
  });
});

describe("mergeThreeWay — EOF / trailing-newline boundaries", () => {
  it("clean merge preserves a missing trailing newline byte-for-byte", () => {
    const outcome = mergeThreeWay({ base: buf("a\nb"), current: buf("a\nb HUMAN"), proposed: buf("a\nb") });
    assertClean(outcome);
    expect(outcome.merged.equals(buf("a\nb HUMAN"))).toBe(true);
    expect(outcome.merged.toString("utf8").endsWith("\n")).toBe(false);
  });

  it("clean merge keeps a trailing newline removed by one side only", () => {
    const outcome = mergeThreeWay({ base: buf("a\nb\n"), current: buf("a\nb\n"), proposed: buf("a\nb") });
    assertClean(outcome);
    expect(outcome.merged.equals(buf("a\nb"))).toBe(true);
  });

  it("conflict on the last line without a trailing newline: markers land on their own lines, ranges hand-checked", () => {
    const outcome = mergeThreeWay({ base: buf("a\nb"), current: buf("a\nb HUMAN"), proposed: buf("a\nb AGENT") });
    assertConflict(outcome);
    expect(outcome.conflictCount).toBe(1);
    expect(outcome.merged.toString("utf8")).toBe(
      "a\n<<<<<<< CURRENT\nb HUMAN\n||||||| BASE\nb\n=======\nb AGENT\n>>>>>>> AGENT\n",
    );
    expect(outcome.conflicts).toEqual([
      { id: "conflict-1", startLine: 2, endLine: 8, base: ["b"], current: ["b HUMAN"], agent: ["b AGENT"] },
    ]);
  });

  it("appends at end of file cleanly whether or not the base ends with a newline", () => {
    const withNewline = mergeThreeWay({ base: buf("a\n"), current: buf("a\n"), proposed: buf("a\nb\n") });
    assertClean(withNewline);
    expect(withNewline.merged.toString("utf8")).toBe("a\nb\n");
    const withoutNewline = mergeThreeWay({ base: buf("a"), current: buf("a"), proposed: buf("a\nb\n") });
    assertClean(withoutNewline);
    expect(withoutNewline.merged.toString("utf8")).toBe("a\nb\n");
  });
});

describe("mergeThreeWay — fail closed (UNSUPPORTED)", () => {
  it("returns UNSUPPORTED when an input contains a NUL byte", () => {
    const bad = Buffer.concat([buf("a\n"), Buffer.from([0]), buf("b\n")]);
    const outcome = mergeThreeWay({ base: buf(BASE_TEXT), current: bad, proposed: buf(PROPOSED_TEXT) });
    expect(outcome.kind).toBe("UNSUPPORTED");
    expect(outcome.decision).toBe("UNSUPPORTED");
    if (outcome.kind === "UNSUPPORTED") expect(outcome.code).toBe("CONTAINS_NUL");
    expect(outcome.conflicts).toEqual([]);
  });

  it("returns UNSUPPORTED when an input is not valid UTF-8", () => {
    const bad = Buffer.from([0x61, 0x0a, 0xff, 0x0a]);
    const outcome = mergeThreeWay({ base: buf(BASE_TEXT), current: buf(BASE_TEXT), proposed: bad });
    expect(outcome.kind).toBe("UNSUPPORTED");
    if (outcome.kind === "UNSUPPORTED") expect(outcome.code).toBe("NOT_UTF8_TEXT");
  });

  it("returns UNSUPPORTED when an input exceeds the 5 MiB v1.0 limit", () => {
    const big = Buffer.alloc(MAX_FILE_BYTES + 1, "a");
    const outcome = mergeThreeWay({ base: big, current: buf(""), proposed: buf("") });
    expect(outcome.kind).toBe("UNSUPPORTED");
    if (outcome.kind === "UNSUPPORTED") expect(outcome.code).toBe("INPUT_TOO_LARGE");
  });

  it("returns UNSUPPORTED for a non-buffer input instead of throwing", () => {
    const outcome = mergeThreeWay({
      base: buf(BASE_TEXT),
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      current: "not bytes" as any,
      proposed: buf(PROPOSED_TEXT),
    });
    expect(outcome.kind).toBe("UNSUPPORTED");
    if (outcome.kind === "UNSUPPORTED") expect(outcome.code).toBe("INVALID_INPUT");
  });

  it("never writes the workspace target file, on any outcome", async () => {
    const ws = await freshWorkspace();
    const target = join(ws, "src/total.ts");
    await writeFile(target, BASE_TEXT);
    const before = await readFile(target);
    mergeThreeWay({ base: buf(BASE_TEXT), current: buf(HUMAN_OVERLAP_TEXT), proposed: buf(PROPOSED_TEXT) });
    mergeThreeWay({ base: buf(BASE_TEXT), current: buf(HUMAN_NON_OVERLAP_TEXT), proposed: buf(PROPOSED_TEXT) });
    mergeThreeWay({ base: buf(BASE_TEXT), current: Buffer.from([0xff]), proposed: buf(PROPOSED_TEXT) });
    expect((await readFile(target)).equals(before)).toBe(true);
  });
});

describe("mergeOutcomeToCheckResult", () => {
  it("maps clean / conflict / unsupported outcomes to the frozen CheckResult decisions, target always unchanged", () => {
    const clean = mergeThreeWay({ base: buf(SEPARATED_BASE_TEXT), current: buf(SEPARATED_HUMAN_TEXT), proposed: buf(SEPARATED_PROPOSED_TEXT) });
    const cleanResult = mergeOutcomeToCheckResult(clean, {
      baseSha256: sha256Bytes(buf(SEPARATED_BASE_TEXT)),
      currentSha256: sha256Bytes(buf(SEPARATED_HUMAN_TEXT)),
      proposedSha256: sha256Bytes(buf(SEPARATED_PROPOSED_TEXT)),
    });
    expect(cleanResult.decision).toBe("STALE_BASE_CLEAN_REBASE");
    expect(cleanResult.targetUnchanged).toBe(true);
    expect(cleanResult.conflicts).toEqual([]);

    const conflict = mergeThreeWay({ base: buf(BASE_TEXT), current: buf(HUMAN_OVERLAP_TEXT), proposed: buf(PROPOSED_TEXT) });
    const conflictResult = mergeOutcomeToCheckResult(conflict, {
      baseSha256: sha256Bytes(buf(BASE_TEXT)),
      currentSha256: sha256Bytes(buf(HUMAN_OVERLAP_TEXT)),
      proposedSha256: sha256Bytes(buf(PROPOSED_TEXT)),
    });
    expect(conflictResult.decision).toBe("STALE_BASE_CONFLICT");
    expect(conflictResult.targetUnchanged).toBe(true);
    expect(conflictResult.conflicts).toHaveLength(1);

    const unsupported = mergeThreeWay({ base: buf(BASE_TEXT), current: Buffer.from([0xff]), proposed: buf(PROPOSED_TEXT) });
    const unsupportedResult = mergeOutcomeToCheckResult(unsupported, { baseSha256: sha256Bytes(buf(BASE_TEXT)) });
    expect(unsupportedResult.decision).toBe("UNSUPPORTED");
    expect(unsupportedResult.targetUnchanged).toBe(true);
    expect(unsupportedResult.conflicts).toEqual([]);
  });
});

describe("stageMerge — artefacts through the T003 store", () => {
  it("clean merge stores merged.bin and witness.json (zero conflicts); bytes read back exactly", async () => {
    const ws = await freshWorkspace();
    const store = await PatchStore.create(ws, { stateRoot: await freshStateRoot() });
    const staged = await stageMerge({
      patchId: "pp_t005clean01",
      store,
      base: buf(SEPARATED_BASE_TEXT),
      current: buf(SEPARATED_HUMAN_TEXT),
      proposed: buf(SEPARATED_PROPOSED_TEXT),
    });
    expect(staged.outcome.kind).toBe("CLEAN");
    expect(staged.mergedStored).toBe(true);
    expect(staged.witnessStored).toBe(true);
    expect((await store.readPatchFile("pp_t005clean01", "merged.bin")).toString("utf8")).toBe(CLEAN_MERGED_TEXT);
    const witness = JSON.parse((await store.readPatchFile("pp_t005clean01", "witness.json")).toString("utf8")) as {
      schema: string;
      decision: string;
      conflictCount: number;
      mergedSha256: string;
      conflicts: unknown[];
    };
    expect(witness.schema).toBe("patchrace.witness/1");
    expect(witness.decision).toBe("STALE_BASE_CLEAN_REBASE");
    expect(witness.conflictCount).toBe(0);
    expect(witness.conflicts).toEqual([]);
    expect(witness.mergedSha256).toBe(sha256Bytes(buf(CLEAN_MERGED_TEXT)));
  });

  it("conflict stores witness.json but NOT merged.bin (that name is reserved for a clean candidate)", async () => {
    const ws = await freshWorkspace();
    const store = await PatchStore.create(ws, { stateRoot: await freshStateRoot() });
    const staged = await stageMerge({
      patchId: "pp_t005conf01",
      store,
      base: buf(BASE_TEXT),
      current: buf(HUMAN_OVERLAP_TEXT),
      proposed: buf(PROPOSED_TEXT),
    });
    expect(staged.outcome.kind).toBe("CONFLICT");
    expect(staged.mergedStored).toBe(false);
    expect(staged.witnessStored).toBe(true);
    expect(await store.hasPatchFile("pp_t005conf01", "merged.bin")).toBe(false);
    const witness = JSON.parse((await store.readPatchFile("pp_t005conf01", "witness.json")).toString("utf8")) as {
      schema: string;
      decision: string;
      conflictCount: number;
      conflicts: { id: string; startLine: number; endLine: number }[];
    };
    expect(witness.schema).toBe("patchrace.witness/1");
    expect(witness.decision).toBe("STALE_BASE_CONFLICT");
    expect(witness.conflictCount).toBe(1);
    expect(witness.conflicts).toEqual([{ id: "conflict-1", startLine: 2, endLine: 8,
      base: ["  return items.reduce((sum, item) => sum + item, 0);"],
      current: ["  return items.reduce((sum, item) => sum + Math.abs(item), 0);"],
      agent: ["  return items.reduce((sum, item) => sum + Math.max(0, item), 0);"] }]);
  });

  it("unsupported merge stages nothing", async () => {
    const ws = await freshWorkspace();
    const store = await PatchStore.create(ws, { stateRoot: await freshStateRoot() });
    const staged = await stageMerge({
      patchId: "pp_t005unsup01",
      store,
      base: buf(BASE_TEXT),
      current: Buffer.from([0xff]),
      proposed: buf(PROPOSED_TEXT),
    });
    expect(staged.outcome.kind).toBe("UNSUPPORTED");
    expect(staged.mergedStored).toBe(false);
    expect(staged.witnessStored).toBe(false);
    expect(await store.hasPatchFile("pp_t005unsup01", "merged.bin")).toBe(false);
    expect(await store.hasPatchFile("pp_t005unsup01", "witness.json")).toBe(false);
  });
});
