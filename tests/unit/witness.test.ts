/**
 * P037-T005 — conflict witness parsing unit tests (Vitest).
 *
 * Coverage required by plan §5 T005 + task card: conflict markers
 * and line ranges agree with an independent oracle. The oracle here
 * is hand-annotation: every expected `ConflictBlock` in this file is
 * written out literally (id, start/end lines, three section arrays),
 * by counting lines in the merged text above it — never computed by
 * the code under test. A final round-trip test checks the parser
 * against real `git merge-file --diff3` output via `mergeThreeWay`.
 */
import { describe, expect, it } from "vitest";
import { sha256Bytes } from "../../src/core/hash.js";
import { mergeThreeWay } from "../../src/core/merge.js";
import {
  buildWitnessDocument,
  parseConflictBlocks,
  parseConflictBlocksFromBytes,
  WitnessError,
} from "../../src/core/witness.js";

// Hand-annotated oracle #1 — the book §8 conflict, written out as git
// merge-file --diff3 emits it. Lines (1-based):
//   1  export function total(items: number[]) {
//   2  <<<<<<< CURRENT
//   3    return ... Math.abs(item) ...
//   4  ||||||| BASE
//   5    return ... sum + item, 0 ...
//   6  =======
//   7    return ... Math.max(0, item) ...
//   8  >>>>>>> AGENT
//   9  }
const BOOK_CONFLICT_TEXT =
  "export function total(items: number[]) {\n" +
  "<<<<<<< CURRENT\n" +
  "  return items.reduce((sum, item) => sum + Math.abs(item), 0);\n" +
  "||||||| BASE\n" +
  "  return items.reduce((sum, item) => sum + item, 0);\n" +
  "=======\n" +
  "  return items.reduce((sum, item) => sum + Math.max(0, item), 0);\n" +
  ">>>>>>> AGENT\n" +
  "}\n";

// Hand-annotated oracle #2 — two separated conflict blocks.
// Block 1 spans lines 1–7, block 2 spans lines 11–17.
const TWO_BLOCK_TEXT =
  "<<<<<<< CURRENT\n" +
  "l1 H\n" +
  "||||||| BASE\n" +
  "l1\n" +
  "=======\n" +
  "l1 A\n" +
  ">>>>>>> AGENT\n" +
  "l2\n" +
  "l3\n" +
  "l4\n" +
  "<<<<<<< CURRENT\n" +
  "l5 H\n" +
  "||||||| BASE\n" +
  "l5\n" +
  "=======\n" +
  "l5 A\n" +
  ">>>>>>> AGENT\n" +
  "l6\n";

describe("parseConflictBlocks — hand-annotated oracle", () => {
  it("parses the book §8 conflict: one block, lines 2–8, three sections verbatim", () => {
    expect(parseConflictBlocks(BOOK_CONFLICT_TEXT)).toEqual([
      {
        id: "conflict-1",
        startLine: 2,
        endLine: 8,
        base: ["  return items.reduce((sum, item) => sum + item, 0);"],
        current: ["  return items.reduce((sum, item) => sum + Math.abs(item), 0);"],
        agent: ["  return items.reduce((sum, item) => sum + Math.max(0, item), 0);"],
      },
    ]);
  });

  it("parses two separated blocks with sequential ids and hand-counted ranges", () => {
    expect(parseConflictBlocks(TWO_BLOCK_TEXT)).toEqual([
      { id: "conflict-1", startLine: 1, endLine: 7, base: ["l1"], current: ["l1 H"], agent: ["l1 A"] },
      { id: "conflict-2", startLine: 11, endLine: 17, base: ["l5"], current: ["l5 H"], agent: ["l5 A"] },
    ]);
  });

  it("returns [] for clean merged output with no markers", () => {
    expect(parseConflictBlocks("export function total(items: number[]) {\n  return 0;\n}\n")).toEqual([]);
    expect(parseConflictBlocks("")).toEqual([]);
  });

  it("parses a deletion conflict: an empty current section is a valid empty array", () => {
    const text =
      "<<<<<<< CURRENT\n" +
      "||||||| BASE\n" +
      "  return old;\n" +
      "=======\n" +
      "  return new;\n" +
      ">>>>>>> AGENT\n";
    expect(parseConflictBlocks(text)).toEqual([
      { id: "conflict-1", startLine: 1, endLine: 6, base: ["  return old;"], current: [], agent: ["  return new;"] },
    ]);
  });

  it("parses a conflict whose sections are all empty (both sides deleted the lines)", () => {
    const text = "<<<<<<< CURRENT\n||||||| BASE\n=======\n>>>>>>> AGENT\n";
    expect(parseConflictBlocks(text)).toEqual([
      { id: "conflict-1", startLine: 1, endLine: 4, base: [], current: [], agent: [] },
    ]);
  });

  it("preserves a trailing \\r on CRLF content lines and still matches markers", () => {
    const text =
      "head\r\n" +
      "<<<<<<< CURRENT\n" +
      "cur line\r\n" +
      "||||||| BASE\n" +
      "base line\r\n" +
      "=======\n" +
      "agent line\r\n" +
      ">>>>>>> AGENT\n" +
      "tail\r\n";
    expect(parseConflictBlocks(text)).toEqual([
      {
        id: "conflict-1",
        startLine: 2,
        endLine: 8,
        base: ["base line\r"],
        current: ["cur line\r"],
        agent: ["agent line\r"],
      },
    ]);
  });

  it("keeps multi-line sections in order and does not trim content", () => {
    const text =
      "<<<<<<< CURRENT\n" +
      "  keep  spaces  \n" +
      "second current\n" +
      "||||||| BASE\n" +
      "  keep  spaces  \n" +
      "=======\n" +
      "agent one\n" +
      "agent two\n" +
      "agent three\n" +
      ">>>>>>> AGENT\n";
    expect(parseConflictBlocks(text)).toEqual([
      {
        id: "conflict-1",
        startLine: 1,
        endLine: 10,
        base: ["  keep  spaces  "],
        current: ["  keep  spaces  ", "second current"],
        agent: ["agent one", "agent two", "agent three"],
      },
    ]);
  });
});

describe("parseConflictBlocks — malformed markers fail closed", () => {
  it("rejects a plain two-way block with no ||||||| BASE section", () => {
    const text = "<<<<<<< CURRENT\ncur\n=======\nagent\n>>>>>>> AGENT\n";
    expect(() => parseConflictBlocks(text)).toThrow(WitnessError);
    expect(() => parseConflictBlocks(text)).toThrowError(/BASE/);
  });

  it("rejects an unterminated block (no closing marker before end of output)", () => {
    const text = "<<<<<<< CURRENT\ncur\n||||||| BASE\nbase\n=======\nagent\n";
    expect(() => parseConflictBlocks(text)).toThrow(WitnessError);
    expect(() => parseConflictBlocks(text)).toThrowError(/unterminated/);
  });

  it("rejects a block missing its ======= separator", () => {
    const text = "<<<<<<< CURRENT\ncur\n||||||| BASE\nbase\n>>>>>>> AGENT\n";
    expect(() => parseConflictBlocks(text)).toThrow(WitnessError);
  });

  it("rejects a stray closing marker outside any block", () => {
    expect(() => parseConflictBlocks("plain\n>>>>>>> AGENT\n")).toThrow(WitnessError);
    expect(() => parseConflictBlocks("plain\n>>>>>>> AGENT\n")).toThrowError(/stray/);
  });

  it("rejects a stray separator and a stray base marker outside any block", () => {
    expect(() => parseConflictBlocks("=======\n")).toThrow(WitnessError);
    expect(() => parseConflictBlocks("||||||| BASE\n")).toThrow(WitnessError);
  });

  it("rejects markers with unexpected labels (only CURRENT / BASE / AGENT are valid)", () => {
    const wrongStart = "<<<<<<< HEAD\ncur\n||||||| BASE\nbase\n=======\nagent\n>>>>>>> AGENT\n";
    expect(() => parseConflictBlocks(wrongStart)).toThrow(WitnessError);
    const wrongEnd = "<<<<<<< CURRENT\ncur\n||||||| BASE\nbase\n=======\nagent\n>>>>>>> theirs\n";
    expect(() => parseConflictBlocks(wrongEnd)).toThrow(WitnessError);
  });

  it("rejects a nested start marker inside a block", () => {
    const text = "<<<<<<< CURRENT\n<<<<<<< CURRENT\n||||||| BASE\nbase\n=======\nagent\n>>>>>>> AGENT\n";
    expect(() => parseConflictBlocks(text)).toThrow(WitnessError);
  });
});

describe("parseConflictBlocksFromBytes", () => {
  it("parses valid UTF-8 bytes and rejects invalid UTF-8 instead of decoding lossily", () => {
    expect(parseConflictBlocksFromBytes(Buffer.from(BOOK_CONFLICT_TEXT, "utf8"))).toHaveLength(1);
    expect(() => parseConflictBlocksFromBytes(Buffer.from([0x61, 0xff]))).toThrow(WitnessError);
  });
});

describe("buildWitnessDocument", () => {
  it("builds a clean-rebase witness: schema, decision, zero conflicts, merged hash", () => {
    const merged = Buffer.from("export function total(items: number[]) {\n  return 0;\n}\n", "utf8");
    const doc = buildWitnessDocument(merged, "STALE_BASE_CLEAN_REBASE");
    expect(doc.schema).toBe("patchrace.witness/1");
    expect(doc.decision).toBe("STALE_BASE_CLEAN_REBASE");
    expect(doc.conflictCount).toBe(0);
    expect(doc.conflicts).toEqual([]);
    expect(doc.mergedSha256).toBe(sha256Bytes(merged));
  });

  it("builds a conflict witness whose blocks match the hand-annotated oracle", () => {
    const merged = Buffer.from(BOOK_CONFLICT_TEXT, "utf8");
    const doc = buildWitnessDocument(merged, "STALE_BASE_CONFLICT");
    expect(doc.schema).toBe("patchrace.witness/1");
    expect(doc.decision).toBe("STALE_BASE_CONFLICT");
    expect(doc.conflictCount).toBe(1);
    expect(doc.conflicts).toEqual(parseConflictBlocks(BOOK_CONFLICT_TEXT));
    expect(doc.mergedSha256).toBe(sha256Bytes(merged));
  });

  it("refuses to build a witness for UNSUPPORTED (no merged bytes exist)", () => {
    expect(() => buildWitnessDocument(Buffer.from("x\n"), "UNSUPPORTED")).toThrow(WitnessError);
  });

  it("refuses a clean-rebase witness for marker-filled bytes and vice versa", () => {
    expect(() => buildWitnessDocument(Buffer.from(BOOK_CONFLICT_TEXT, "utf8"), "STALE_BASE_CLEAN_REBASE")).toThrow(
      WitnessError,
    );
    expect(() => buildWitnessDocument(Buffer.from("clean\n"), "STALE_BASE_CONFLICT")).toThrow(WitnessError);
  });
});

describe("parseConflictBlocks — round-trip against real git merge-file output", () => {
  it("agrees with mergeThreeWay on the book conflict and on a two-block conflict", () => {
    const base = Buffer.from(
      "export function total(items: number[]) {\n  return items.reduce((sum, item) => sum + item, 0);\n}\n",
      "utf8",
    );
    const current = Buffer.from(
      "export function total(items: number[]) {\n  return items.reduce((sum, item) => sum + Math.abs(item), 0);\n}\n",
      "utf8",
    );
    const proposed = Buffer.from(
      "export function total(items: number[]) {\n  return items.reduce((sum, item) => sum + Math.max(0, item), 0);\n}\n",
      "utf8",
    );
    const outcome = mergeThreeWay({ base, current, proposed });
    expect(outcome.kind).toBe("CONFLICT");
    if (outcome.kind === "CONFLICT") {
      expect(parseConflictBlocks(outcome.merged.toString("utf8"))).toEqual(outcome.conflicts);
      expect(outcome.conflicts).toEqual(parseConflictBlocks(BOOK_CONFLICT_TEXT));
    }

    const two = mergeThreeWay({
      base: Buffer.from("l1\nl2\nl3\nl4\nl5\nl6\n"),
      current: Buffer.from("l1 H\nl2\nl3\nl4\nl5 H\nl6\n"),
      proposed: Buffer.from("l1 A\nl2\nl3\nl4\nl5 A\nl6\n"),
    });
    expect(two.kind).toBe("CONFLICT");
    if (two.kind === "CONFLICT") {
      expect(parseConflictBlocks(two.merged.toString("utf8"))).toEqual(two.conflicts);
      expect(two.conflicts).toEqual(parseConflictBlocks(TWO_BLOCK_TEXT));
    }
  });
});
