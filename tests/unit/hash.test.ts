/**
 * P037-T003 — hash unit tests (Vitest).
 *
 * Coverage required by plan §5 T003 + task card:
 * fixed-sample hashes (NIST vectors), repeat-capture consistency (same
 * bytes -> same hash), one-byte change -> different hash, raw-byte
 * semantics (no normalisation: CRLF vs LF differ, trailing newline
 * matters, NUL bytes are hashed, not rejected).
 *
 * All fixtures are synthetic; no real user data, no network.
 */
import { describe, expect, it } from "vitest";
import { isSha256Hex, sha256Bytes, sha256Equal, sha256Text } from "../../src/core/hash.js";

describe("sha256 — fixed samples (NIST / well-known vectors)", () => {
  it("hashes the empty input to the known empty-string digest", () => {
    expect(sha256Bytes(Buffer.alloc(0))).toBe(
      "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
    );
    expect(sha256Text("")).toBe(
      "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
    );
  });

  it('hashes "abc" to the known digest', () => {
    expect(sha256Bytes(Buffer.from("abc", "utf8"))).toBe(
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    );
    expect(sha256Text("abc")).toBe(
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    );
  });

  it('hashes "hello world" to the known digest', () => {
    expect(sha256Text("hello world")).toBe(
      "b94d27b9934d3e08a52e52d7da7dabfac484efe37a5380ee9088f7ace2efcde9",
    );
  });

  it("hashes the book §8.1 base sample deterministically", () => {
    const base = Buffer.from(
      "export function total(items: number[]) {\n  return items.reduce((sum, item) => sum + item, 0);\n}\n",
      "utf8",
    );
    const first = sha256Bytes(base);
    const second = sha256Bytes(Buffer.from(base));
    expect(first).toBe(second);
    expect(isSha256Hex(first)).toBe(true);
    // Cross-check string vs bytes entry points agree on the same content.
    expect(sha256Text(base.toString("utf8"))).toBe(first);
  });
});

describe("sha256 — reproducibility and sensitivity", () => {
  it("returns the same digest for the same bytes, every time", () => {
    const bytes = Buffer.from("repeatable content\n", "utf8");
    const digests = new Set([sha256Bytes(bytes), sha256Bytes(bytes), sha256Bytes(Buffer.from(bytes))]);
    expect(digests.size).toBe(1);
  });

  it("changing exactly one byte changes the digest (stale detection)", () => {
    const a = Buffer.from("export function total(items: number[]) {\n  return 1;\n}\n", "utf8");
    const b = Buffer.from(a);
    b[10] = b[10] === 0x66 ? 0x67 : 0x66; // flip one byte
    expect(sha256Bytes(a)).not.toBe(sha256Bytes(b));
    expect(sha256Equal(sha256Bytes(a), sha256Bytes(b))).toBe(false);
  });

  it("hashes raw bytes with no normalisation: LF vs CRLF differ", () => {
    const lf = Buffer.from("line1\nline2\n", "utf8");
    const crlf = Buffer.from("line1\r\nline2\r\n", "utf8");
    expect(sha256Bytes(lf)).not.toBe(sha256Bytes(crlf));
  });

  it("a trailing newline matters and NUL bytes are hashed, not stripped", () => {
    expect(sha256Bytes(Buffer.from("x", "utf8"))).not.toBe(
      sha256Bytes(Buffer.from("x\n", "utf8")),
    );
    const withNul = Buffer.from([0x61, 0x00, 0x62]);
    const withoutNul = Buffer.from([0x61, 0x62]);
    expect(sha256Bytes(withNul)).not.toBe(sha256Bytes(withoutNul));
    expect(isSha256Hex(sha256Bytes(withNul))).toBe(true);
  });

  it("a Uint8Array sub-view hashes only its own bytes", () => {
    const backing = Buffer.from("xxabcyy", "utf8");
    const view = new Uint8Array(backing.buffer, backing.byteOffset + 2, 3);
    expect(sha256Bytes(view)).toBe(sha256Text("abc"));
  });

  it("sha256Equal fails closed on malformed digests", () => {
    expect(sha256Equal("not-a-hash", sha256Text("abc"))).toBe(false);
    expect(sha256Equal(sha256Text("abc"), sha256Text("abc"))).toBe(true);
    expect(sha256Equal(sha256Text("abc").toUpperCase(), sha256Text("abc"))).toBe(false);
    expect(isSha256Hex("BA7816BF8F01CFEA414140DE5DAE2223B00361A396177A9CB410FF61F20015AD")).toBe(false);
    expect(isSha256Hex("ba7816bf")).toBe(false);
  });
});
