#!/usr/bin/env node
/**
 * probe.mjs — P037-T001 commit-provider capability probe.
 *
 * Drives native/linux/exchange.c (renameat2 RENAME_EXCHANGE) through real
 * tests in the actual target directory (06_runtime_evidence/t001-probe/,
 * same overlayfs mount as the project workspace). No business logic, no
 * dependencies beyond node: built-ins. Exits 0 only if every test passes;
 * any failure exits 1 so `npm run probe:commit` is a fail-closed gate.
 *
 * Tests:
 *   T1  basic exchange: target<->candidate contents swap, hashes verify.
 *   T2  rollback: exchange back, original bytes (SHA-256) restored.
 *   T3  fault injection A: exchange with a nonexistent path must fail and
 *       leave the existing file byte-identical.
 *   T4  guard test: file <-> directory must be refused by a provider-level
 *       pre-check (both peers must be regular files) without calling the
 *       syscall, leaving both unchanged.
 *   T4b kernel-behaviour note: raw exchange of a file with an empty
 *       directory SUCCEEDS on this kernel/filesystem (entries swap); this
 *       is why the T4 guard is mandatory for T006, not optional.
 *   T5  fault injection C: exchange with a path under a missing directory
 *       must fail, existing file unchanged.
 *   T6  concurrent replacement: two exchange processes race on the same
 *       target; afterwards the multiset of contents {T,A,B} must be fully
 *       preserved across the three files and target must hold A or B.
 *   T7  displaced-version verification (commit semantic): after exchanging
 *       BASE target with PROPOSED candidate, the displaced file must hash
 *       exactly to BASE and the target exactly to PROPOSED; rollback then
 *       restores BASE.
 *
 * Inode checks in T1/T2 prove the operation is a directory-entry swap, not
 * a copy: after exchange, each path holds the other file's inode.
 *
 * Outputs: human log on stdout, plus result.json in the probe directory.
 * SPDX-License-Identifier: MIT
 */
import { spawn, execFile } from "node:child_process";
import { createHash } from "node:crypto";
import {
  mkdir, writeFile, readFile, rm, stat, readdir,
} from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const NATIVE_SRC = path.join(ROOT, "native", "linux", "exchange.c");
const NATIVE_BIN = path.join(ROOT, "native", "linux", "exchange");
const PROBE_DIR = path.join(ROOT, "06_runtime_evidence", "t001-probe");
const RESULT_JSON = path.join(PROBE_DIR, "result.json");

const results = [];
let failures = 0;

function log(msg) { console.log(msg); }
function sha256(buf) { return createHash("sha256").update(buf).digest("hex"); }
async function hashOf(p) { return sha256(await readFile(p)); }
async function inodeOf(p) { return (await stat(p)).ino; }

function run(cmd, args, opts = {}) {
  return new Promise((resolve) => {
    execFile(cmd, args, opts, (err, stdout, stderr) => {
      resolve({ code: err ? (err.code ?? 1) : 0, stdout, stderr });
    });
  });
}

function record(id, name, ok, detail) {
  results.push({ id, name, ok, detail });
  if (!ok) failures += 1;
  log(`[${ok ? "PASS" : "FAIL"}] ${id} ${name}${detail ? ` — ${detail}` : ""}`);
}

async function buildNative() {
  const srcStat = await stat(NATIVE_SRC);
  let rebuild = !existsSync(NATIVE_BIN);
  if (!rebuild) {
    const binStat = await stat(NATIVE_BIN);
    rebuild = srcStat.mtimeMs > binStat.mtimeMs;
  }
  if (rebuild) {
    const r = await run("cc", ["-O2", "-Wall", "-Wextra", "-o", NATIVE_BIN, NATIVE_SRC]);
    if (r.code !== 0) {
      log(`FATAL: cannot compile native helper: ${r.stderr}`);
      process.exit(1);
    }
    log(`built native helper: ${NATIVE_BIN}`);
  } else {
    log(`native helper up to date: ${NATIVE_BIN}`);
  }
}

async function exchange(a, b) {
  return run(NATIVE_BIN, [a, b]);
}

// Deterministic synthetic contents (no real code, no human data).
const BASE = "PATCHRACE-T001-BASE\nline2: the quick brown fox\nline3: 0123456789\n";
const PROPOSED = "PATCHRACE-T001-PROPOSED\nline2: the quick brown fox jumps\nline3: 9876543210\n";
const CAND_A = "PATCHRACE-T001-CAND-A\nconcurrent writer A\n";
const CAND_B = "PATCHRACE-T001-CAND-B\nconcurrent writer B\n";

async function main() {
  log("P037-T001 commit-provider probe");
  log(`project root: ${ROOT}`);
  log(`probe dir (real target filesystem): ${PROBE_DIR}`);
  await buildNative();
  await rm(PROBE_DIR, { recursive: true, force: true });
  await mkdir(PROBE_DIR, { recursive: true });

  const baseHash = sha256(Buffer.from(BASE));
  const proposedHash = sha256(Buffer.from(PROPOSED));
  log(`BASE sha256: ${baseHash}`);
  log(`PROPOSED sha256: ${proposedHash}`);

  // ---- T1: basic exchange ---------------------------------------------
  {
    const target = path.join(PROBE_DIR, "t1-target.txt");
    const cand = path.join(PROBE_DIR, "t1-candidate.txt");
    await writeFile(target, BASE);
    await writeFile(cand, PROPOSED);
    const inoTargetBefore = await inodeOf(target);
    const inoCandBefore = await inodeOf(cand);
    const r = await exchange(target, cand);
    const hTarget = await hashOf(target);
    const hCand = await hashOf(cand);
    const inoTargetAfter = await inodeOf(target);
    const inoCandAfter = await inodeOf(cand);
    const ok = r.code === 0
      && hTarget === proposedHash && hCand === baseHash
      && inoTargetAfter === inoCandBefore && inoCandAfter === inoTargetBefore;
    record("T1", "basic exchange swaps contents + inodes",
      ok, `exit=${r.code} target=${hTarget.slice(0, 12)}… cand=${hCand.slice(0, 12)}… inodes-swapped=${inoTargetAfter === inoCandBefore && inoCandAfter === inoTargetBefore}`);
  }

  // ---- T2: rollback (exchange back) ------------------------------------
  {
    const target = path.join(PROBE_DIR, "t1-target.txt");
    const cand = path.join(PROBE_DIR, "t1-candidate.txt");
    const r = await exchange(target, cand);
    const hTarget = await hashOf(target);
    const hCand = await hashOf(cand);
    const ok = r.code === 0 && hTarget === baseHash && hCand === proposedHash;
    record("T2", "rollback exchange restores original bytes",
      ok, `exit=${r.code} target-restored=${hTarget === baseHash} cand-restored=${hCand === proposedHash}`);
  }

  // ---- T3: fault injection A — nonexistent peer ------------------------
  {
    const target = path.join(PROBE_DIR, "t3-target.txt");
    await writeFile(target, BASE);
    const before = await hashOf(target);
    const r = await exchange(target, path.join(PROBE_DIR, "does-not-exist.txt"));
    const after = await hashOf(target);
    const ok = r.code !== 0 && before === after && /errno=2/.test(r.stderr);
    record("T3", "fault injection: missing peer fails, target unchanged",
      ok, `exit=${r.code} stderr=${r.stderr.trim()} unchanged=${before === after}`);
  }

  // ---- T4: guard test — file <-> directory must be refused BEFORE the
  // syscall. Raw renameat2(RENAME_EXCHANGE) between a regular file and an
  // empty directory SUCCEEDS on this kernel/filesystem (demonstrated by
  // T4b below), so the future commit provider (T006) must pre-validate
  // that both peers are regular files and never exchange blindly.
  async function guardedExchange(a, b) {
    // Provider-level guard: both peers must be existing regular files.
    const [sa, sb] = await Promise.all([stat(a).catch(() => null), stat(b).catch(() => null)]);
    if (!sa || !sb || !sa.isFile() || !sb.isFile()) {
      return { code: 2, stdout: "", stderr: "GUARD_REFUSE: both peers must be regular files\n" };
    }
    return exchange(a, b);
  }
  {
    const target = path.join(PROBE_DIR, "t4-target.txt");
    const dir = path.join(PROBE_DIR, "t4-dir");
    await writeFile(target, BASE);
    await mkdir(dir);
    const before = await hashOf(target);
    const r = await guardedExchange(target, dir);
    const after = await hashOf(target);
    const dirStillDir = (await stat(dir)).isDirectory();
    const ok = r.code === 2 && before === after && dirStillDir
      && /GUARD_REFUSE/.test(r.stderr);
    record("T4", "guard refuses file<->directory exchange, both unchanged",
      ok, `exit=${r.code} stderr=${r.stderr.trim()} unchanged=${before === after} dir-intact=${dirStillDir}`);
  }

  // ---- T4b: document raw kernel behaviour (why the T4 guard exists) ----
  {
    const target = path.join(PROBE_DIR, "t4b-target.txt");
    const dir = path.join(PROBE_DIR, "t4b-dir");
    await writeFile(target, BASE);
    await mkdir(dir);
    const r1 = await exchange(target, dir); // raw syscall, no guard
    const swapped = (await stat(target)).isDirectory()
      && (await stat(dir)).isFile()
      && (await hashOf(dir)) === baseHash;
    const r2 = swapped ? await exchange(target, dir) : { code: -1 };
    const restored = (await stat(target)).isFile()
      && (await hashOf(target)) === baseHash
      && (await stat(dir)).isDirectory();
    const ok = r1.code === 0 && swapped && r2.code === 0 && restored;
    record("T4b", "kernel note: raw file<->empty-dir exchange succeeds here (guard required)",
      ok, `raw-exit=${r1.code} swapped=${swapped} swap-back-exit=${r2.code} restored=${restored}`);
  }

  // ---- T5: fault injection C — missing parent directory ----------------
  {
    const target = path.join(PROBE_DIR, "t5-target.txt");
    await writeFile(target, BASE);
    const before = await hashOf(target);
    const r = await exchange(target, path.join(PROBE_DIR, "no-such-dir", "x.txt"));
    const after = await hashOf(target);
    const ok = r.code !== 0 && before === after && /errno=2/.test(r.stderr);
    record("T5", "fault injection: missing parent dir fails, target unchanged",
      ok, `exit=${r.code} stderr=${r.stderr.trim()} unchanged=${before === after}`);
  }

  // ---- T6: concurrent replacement on the same target -------------------
  {
    const target = path.join(PROBE_DIR, "t6-target.txt");
    const a = path.join(PROBE_DIR, "t6-cand-a.txt");
    const b = path.join(PROBE_DIR, "t6-cand-b.txt");
    await writeFile(target, BASE);
    await writeFile(a, CAND_A);
    await writeFile(b, CAND_B);
    const hA = sha256(Buffer.from(CAND_A));
    const hB = sha256(Buffer.from(CAND_B));
    // Fire both exchanges concurrently; the kernel serialises them.
    const [r1, r2] = await Promise.all([
      new Promise((res) => {
        const p = spawn(NATIVE_BIN, [target, a]);
        let stderr = "";
        p.stderr.on("data", (d) => { stderr += d; });
        p.on("close", (code) => res({ code, stderr }));
      }),
      new Promise((res) => {
        const p = spawn(NATIVE_BIN, [target, b]);
        let stderr = "";
        p.stderr.on("data", (d) => { stderr += d; });
        p.on("close", (code) => res({ code, stderr }));
      }),
    ]);
    const hashes = [await hashOf(target), await hashOf(a), await hashOf(b)];
    const sorted = [...hashes].sort();
    const expected = [baseHash, hA, hB].sort();
    const multisetPreserved = JSON.stringify(sorted) === JSON.stringify(expected);
    const targetIsAorB = hashes[0] === hA || hashes[0] === hB;
    const ok = r1.code === 0 && r2.code === 0 && multisetPreserved && targetIsAorB;
    record("T6", "concurrent replacement: no content lost, target is A or B",
      ok, `exits=${r1.code},${r2.code} multiset-preserved=${multisetPreserved} target=${hashes[0] === hA ? "CAND-A" : hashes[0] === hB ? "CAND-B" : "UNEXPECTED"}`);
  }

  // ---- T7: displaced-version verification (commit semantic) ------------
  {
    const target = path.join(PROBE_DIR, "t7-target.txt");
    const cand = path.join(PROBE_DIR, "t7-candidate.txt");
    await writeFile(target, BASE);
    await writeFile(cand, PROPOSED);
    const r = await exchange(target, cand);
    // After exchange, the candidate path holds the displaced BASE version.
    const displacedHash = await hashOf(cand);
    const appliedHash = await hashOf(target);
    const displacedOk = displacedHash === baseHash;
    const appliedOk = appliedHash === proposedHash;
    // Rollback: exchange back, original bytes must return.
    const r2 = await exchange(target, cand);
    const restoredHash = await hashOf(target);
    const ok = r.code === 0 && displacedOk && appliedOk
      && r2.code === 0 && restoredHash === baseHash;
    record("T7", "displaced version hashes to BASE, target to PROPOSED, rollback restores BASE",
      ok, `exchange-exit=${r.code} displaced==BASE:${displacedOk} target==PROPOSED:${appliedOk} rollback-exit=${r2.code} restored==BASE:${restoredHash === baseHash}`);
  }

  const passed = results.filter((r) => r.ok).length;
  const verdict = failures === 0 ? "PASS" : "FAIL";
  log(`\nPROBE_RESULT: ${verdict} (${passed}/${results.length} tests passed)`);
  if (verdict === "FAIL") {
    log("BLOCKED_NO_SAFE_COMMIT_PROVIDER: not all commit-provider tests passed; live apply must stay disabled.");
  }
  const summary = {
    task: "P037-T001",
    probeDir: PROBE_DIR,
    verdict,
    passed,
    total: results.length,
    baseSha256: baseHash,
    proposedSha256: proposedHash,
    results,
  };
  await writeFile(RESULT_JSON, `${JSON.stringify(summary, null, 2)}\n`);
  log(`result.json: ${RESULT_JSON}`);
  log(`probe files left in place for inspection: ${(await readdir(PROBE_DIR)).join(", ")}`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch(async (err) => {
  console.error(`FATAL probe error: ${err.stack || err}`);
  try {
    await writeFile(RESULT_JSON, `${JSON.stringify({
      task: "P037-T001", probeDir: PROBE_DIR, verdict: "FAIL",
      passed: results.filter((r) => r.ok).length, total: results.length,
      fatalError: String(err && err.stack || err), results,
    }, null, 2)}\n`);
  } catch { /* best effort only */ }
  process.exit(1);
});
