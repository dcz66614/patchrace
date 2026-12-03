#!/usr/bin/env node
/**
 * P037-T014 — release builder (`node scripts/build-release.mjs`).
 *
 * Builds the frozen v1.0.0 release from the T014-FIX-R1 re-freeze acceptance evidence
 * (R1 P0-01 fix: OpenCode patch/apply_patch direct writes refused; see
 * 01_spec/SPEC_AMENDMENT_A_OPENCODE_PATCH_REFUSAL.md):
 *
 *   1. Requires every T014-FIX02 acceptance command to have exit 0 (reads the
 *      `06_runtime_evidence/t014-fix02/*.exit` files) and parses the
 *      measured numbers out of the matching `*.log` files — numbers are
 *      never hand-typed into the manifest.
 *   2. Assembles the ZIP member list: tracked source/docs/tests/fixtures
 *      (via `git ls-files`), plus the new freeze-infra script
 *      `scripts/verify-handoff.mjs`, plus the release docs and the small
 *      evidence copies. Excludes node_modules/, dist/, .git/ and all of
 *      `06_runtime_evidence/` except the two key JSONs and the index.
 *   3. Writes `07_release/REVIEW_INDEX.md` (per-file SHA-256 table for
 *      every ZIP member except itself — an index cannot list its own
 *      hash — plus a T013-baseline comparison for the 25 reviewed files).
 *   4. Stages the members under `patchrace-1.0.0/` and creates
 *      `dist/patchrace-1.0.0.zip` with the system `zip`.
 *   5. Writes `07_release/manifest.json` (freeze commit, per-task result
 *      commits, measured test numbers, per-file SHA-256, ZIP hash/size)
 *      and `07_release/SHA256SUMS` (one line per ZIP member).
 *
 * Deliberately NOT inside the ZIP: manifest.json (it records the ZIP's
 * own hash — self-reference is impossible) and SHA256SUMS itself (same
 * reason). Both live in `07_release/`; the ZIP carries REVIEW_INDEX.md
 * and REVIEW_PACK_01.md, whose §1 explains how to verify with them.
 * No network use. Any failure exits non-zero before writing the manifest.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";

const ROOT = new URL("..", import.meta.url).pathname;
const EVID = join(ROOT, "06_runtime_evidence", "t014-fix-r1");
const RELEASE_DIR = join(ROOT, "07_release");
// Freeze commit = HEAD at generation time (T014-FIX-R1). The hash cannot be
// baked in before the freeze commit exists, and editing this file after the
// freeze would itself trip verify:handoff check 4 — so it is read live.
// Run with HEAD == the intended freeze commit and a clean tree.
function gitHead() {
  try {
    return execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  } catch (e) {
    fail(`cannot read HEAD for freeze commit: ${e.message}`);
  }
}
const FREEZE_COMMIT = gitHead();
const ZIP_NAME = "patchrace-1.0.0.zip";
const ZIP_PREFIX = "patchrace-1.0.0/";

function fail(msg) {
  console.error(`build-release FAILED: ${msg}`);
  process.exit(1);
}
function sha256File(path) {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}
function readLog(name) {
  const p = join(EVID, name);
  if (!existsSync(p)) fail(`missing evidence log: ${p}`);
  return readFileSync(p, "utf8");
}

// --- 1. Acceptance gates: exit codes + measured numbers ------------------
const STEPS = ["01-npm-ci", "02-typecheck", "03-test", "04-repro-100", "05-test-race", "06-verify-docs", "07-build", "08-verify-release"];
const exits = {};
for (const s of STEPS) {
  const p = join(EVID, `${s}.exit`);
  if (!existsSync(p)) fail(`missing exit file: ${p}`);
  exits[s] = Number(readFileSync(p, "utf8").trim());
  if (exits[s] !== 0) fail(`acceptance step ${s} exit ${exits[s]} — refusing to freeze`);
}
console.log("build-release: all 8 acceptance commands exit 0");

const testLog = readLog("03-test.log");
const fullMatch = testLog.match(/Tests\s+(\d+) passed \((\d+)\)/);
const filesMatch = testLog.match(/Test Files\s+(\d+) passed \((\d+)\)/);
if (!fullMatch || !filesMatch) fail("cannot parse full-suite numbers from 03-test.log");
const fullSuite = { passed: Number(fullMatch[1]), total: Number(fullMatch[2]), files: Number(filesMatch[1]) };

const reproLog = readLog("04-repro-100.log");
const reproMetrics = reproLog.match(/METRICS: (\d+)\/(\d+) cases passed \((\d+) failed\)/);
const lostMatch = reproLog.match(/LOST_HUMAN_CONTENT: (\d+)/);
const conflictMatch = reproLog.match(/CONFLICT_IDENTIFICATION: (\d+)\/(\d+)/);
const applyMatch = reproLog.match(/NORMAL_APPLY_RATE: (\d+)\/(\d+)/);
const reproEvidence = reproLog.match(/evidence: (\S+\/repro-100\.json)/);
if (!reproMetrics || !lostMatch || !conflictMatch || !applyMatch || !reproEvidence) {
  fail("cannot parse repro:100 numbers from 04-repro-100.log");
}
const reproJsonRel = reproEvidence[1].replace(ROOT, "").replace(/^\//, "");
const reproJson = JSON.parse(readFileSync(join(ROOT, reproJsonRel), "utf8"));
const repro100 = {
  passed: Number(reproMetrics[1]),
  total: Number(reproMetrics[2]),
  failed: Number(reproMetrics[3]),
  lost_human_content: Number(lostMatch[1]),
  conflict_identified: Number(conflictMatch[1]),
  conflict_denominator: Number(conflictMatch[2]),
  normal_apply: Number(applyMatch[1]),
  apply_denominator: Number(applyMatch[2]),
  by_category: reproJson.metrics.byCategory,
  run_json: reproJsonRel,
};

const raceLog = readLog("05-test-race.log");
const raceMatch = raceLog.match(/Tests\s+(\d+) passed \((\d+)\)/);
if (!raceMatch) fail("cannot parse test:race numbers from 05-test-race.log");
const testRace = { passed: Number(raceMatch[1]), total: Number(raceMatch[2]) };

const docsLog = readLog("06-verify-docs.log");
if (!/verify:docs PASS/.test(docsLog)) fail("verify:docs did not PASS");
const releaseLog = readLog("08-verify-release.log");
if (!/verify:release PASS/.test(releaseLog)) fail("verify:release did not PASS");
console.log(`build-release: full ${fullSuite.passed}/${fullSuite.total} (${fullSuite.files} files), repro:100 ${repro100.passed}/${repro100.total} LOST ${repro100.lost_human_content}, race ${testRace.passed}/${testRace.total}`);

// --- 2. ZIP member list ---------------------------------------------------
const PATHSPEC = [
  "src", "scripts", "tests", "fixtures", "native", "docs", "examples",
  ".opencode", "README.md", "SECURITY.md", "KNOWN_LIMITATIONS.md",
  "THIRD_PARTY_NOTICES.md", "LICENSE", "package.json", "package-lock.json",
  "tsconfig.json", ".gitignore", "01_spec", "03_tasks", "fixes", "reviews",
  "05_reviews",
];
let tracked;
try {
  tracked = execFileSync("git", ["ls-files", "--", ...PATHSPEC], { encoding: "utf8" })
    .split("\n").map((s) => s.trim()).filter(Boolean);
} catch (e) {
  fail(`git ls-files failed: ${e.message}`);
}
// Exclude the built exchange binary if ever tracked (it is gitignored, but be explicit).
tracked = tracked.filter((p) => p !== "native/linux/exchange");

// Members: { path (ZIP-relative), source (repo-relative) }.
const members = tracked.map((p) => ({ path: p, source: p }));
// Freeze-infra scripts: pushed explicitly at T014, when they were untracked
// at the freeze commit. Since T014 they are tracked, so only add them when
// `git ls-files` did not already include them — otherwise they land in the
// ZIP/manifest twice (caught by the T014-FIX01 re-freeze: 220 entries, 218 unique).
for (const p of ["scripts/verify-handoff.mjs", "scripts/build-release.mjs"]) {
  if (!tracked.includes(p)) members.push({ path: p, source: p });
}
// Release docs shipped inside the bundle.
members.push({ path: "REVIEW_INDEX.md", source: "07_release/REVIEW_INDEX.md" });
members.push({ path: "REVIEW_PACK_01.md", source: "07_release/REVIEW_PACK_01.md" });
members.push({ path: "REVIEW_PACK_02.md", source: "07_release/REVIEW_PACK_02.md" });
// Small evidence copies only (index + key JSONs; no work/ dirs).
members.push({ path: "evidence/EVIDENCE_INDEX.md", source: "07_release/EVIDENCE_INDEX.md" });
members.push({ path: "evidence/t001-probe-result.json", source: "06_runtime_evidence/t001-probe/result.json" });
members.push({ path: "evidence/t010-repro-100.json", source: reproJsonRel });
members.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));

// Guard: no excluded path may sneak in.
for (const m of members) {
  if (/(^|\/)node_modules\//.test(m.path) || m.path.startsWith("dist/") || m.path.startsWith(".git/") || /06_runtime_evidence\/.*\/work\//.test(m.path)) {
    fail(`excluded path in member list: ${m.path}`);
  }
  if (m.path === "REVIEW_INDEX.md") continue; // generated in step 3 below
  if (!existsSync(join(ROOT, m.source))) fail(`member source missing: ${m.source}`);
}
console.log(`build-release: ${members.length} ZIP members (tracked ${tracked.length} + ${members.length - tracked.length} release/evidence files)`);

// --- 3. REVIEW_INDEX.md (all members except itself + T013 comparison) ----
const hashed = new Map(); // path -> { bytes, sha256 }
for (const m of members) {
  if (m.path === "REVIEW_INDEX.md") continue; // written below; hashed afterwards
  const abs = join(ROOT, m.source);
  hashed.set(m.path, { bytes: statSync(abs).size, sha256: sha256File(abs) });
}
// T013 baseline comparison (05_reviews/REVIEW_INDEX.md covers 25 production files).
const baselineText = readFileSync(join(ROOT, "05_reviews", "REVIEW_INDEX.md"), "utf8");
const baseline = new Map();
for (const line of baselineText.split("\n")) {
  const mm = line.match(/^\|\s*(\S+)\s*\|\s*(\d+)\s*\|\s*([0-9a-f]{64})\s*\|/);
  if (mm) baseline.set(mm[1], mm[3]);
}
const comparison = [];
for (const [srcPath, oldSha] of [...baseline.entries()].sort()) {
  const member = members.find((m) => m.source === srcPath);
  if (!member) {
    comparison.push(`| ${srcPath} | ${oldSha.slice(0, 12)}… | — | REMOVED |`);
    continue;
  }
  const cur = hashed.get(member.path);
  const changed = cur && cur.sha256 !== oldSha;
  comparison.push(`| ${srcPath} | ${oldSha.slice(0, 12)}… | ${cur ? cur.sha256.slice(0, 12) + "…" : "—"} | ${changed ? "CHANGED" : "UNCHANGED"} |`);
}
const indexLines = [
  "# P037 PatchRace — REVIEW_INDEX.md (release, v1.0.0)",
  "",
  `- **Release:** patchrace-1.0.0`,
  `- **Freeze commit:** \`${FREEZE_COMMIT}\``,
  `- **Generated:** ${new Date().toISOString()} (P037-T014-FIX-R1, by scripts/build-release.mjs)`,
  `- **Baseline:** \`05_reviews/REVIEW_INDEX.md\` (T013, 25 production files).`,
  `- **Scope:** every file in \`dist/patchrace-1.0.0.zip\`, except this index itself —`,
  "  an index cannot list its own SHA-256. This file's own hash is recorded in",
  "  `07_release/SHA256SUMS` and `07_release/manifest.json` (via the working tree).",
  `- **Verification:** \`npm run verify:handoff\` recomputes every hash below from the`,
  "  working tree and from the extracted ZIP members, and fails on any mismatch.",
  "",
  "## T013 baseline comparison (25 reviewed files)",
  "",
  "CHANGED is expected only for five production files, one per T013 fix:",
  "`path-policy.ts` (FIX01), `cli/index.ts` (FIX02), `claude-code.ts` (FIX03),",
  "`opencode-v2.ts` (FIX04), `store.ts` (FIX06). FIX05 was docs-only",
  "(`KNOWN_LIMITATIONS.md`, not in this 25-file production table), and FIX01",
  "changed `path-policy.ts` only — `patch.ts` itself was unmodified (the fix",
  "lived in `validateDiffTargets`, which `patch.ts` calls).",
  "FIX-R1 (R1 P0-01) changed `opencode-v2.ts` again (patch/apply_patch direct",
  "writes refused; after-hook never issues a receipt) plus its tests and docs;",
  "that second change is expected on top of the T013 FIX04 change.",
  "All other reviewed files must read UNCHANGED.",
  "",
  "| Path | T013 SHA-256 (first 12) | Freeze SHA-256 (first 12) | Status |",
  "|---|---|---|---|",
  ...comparison,
  "",
  "## Per-file index (ZIP members)",
  "",
  "| Path | Bytes | SHA-256 |",
  "|---|---|---|",
  ...members
    .filter((m) => m.path !== "REVIEW_INDEX.md")
    .map((m) => {
      const h = hashed.get(m.path);
      return `| ${m.path} | ${h.bytes} | ${h.sha256} |`;
    }),
  "",
];
writeFileSync(join(RELEASE_DIR, "REVIEW_INDEX.md"), indexLines.join("\n"));
{
  const abs = join(RELEASE_DIR, "REVIEW_INDEX.md");
  hashed.set("REVIEW_INDEX.md", { bytes: statSync(abs).size, sha256: sha256File(abs) });
}
console.log(`build-release: REVIEW_INDEX.md written (${members.length - 1} rows + ${comparison.length} baseline rows)`);

// --- 4. Stage + ZIP --------------------------------------------------------
const staging = mkdtempSync(join(tmpdir(), "patchrace-release-"));
const stageRoot = join(staging, "patchrace-1.0.0");
try {
  for (const m of members) {
    const dest = join(stageRoot, m.path);
    mkdirSync(dirname(dest), { recursive: true });
    copyFileSync(join(ROOT, m.source), dest);
  }
  mkdirSync(join(ROOT, "dist"), { recursive: true });
  const zipPath = join(ROOT, "dist", ZIP_NAME);
  const r = spawnSync("zip", ["-rq", "-X", zipPath, "patchrace-1.0.0"], { cwd: staging, encoding: "utf8" });
  if (r.status !== 0) fail(`zip failed: ${(r.stderr || r.stdout || "").trim()}`);
  const zipStat = statSync(zipPath);
  const zipSha = sha256File(zipPath);
  console.log(`build-release: ZIP ${zipPath} — ${zipStat.size} bytes, sha256 ${zipSha}`);

  // --- 5. manifest.json + SHA256SUMS --------------------------------------
  const nodeVersion = process.version;
  let gitVersion = "";
  try {
    gitVersion = execFileSync("git", ["--version"], { encoding: "utf8" }).trim();
  } catch { gitVersion = "unknown"; }
  const files = members.map((m) => ({
    path: m.path,
    source: m.source,
    bytes: hashed.get(m.path).bytes,
    sha256: hashed.get(m.path).sha256,
  }));
  const manifest = {
    release: "patchrace-1.0.0",
    version: "1.0.0",
    freeze_commit: FREEZE_COMMIT,
    base_commit: FREEZE_COMMIT,
    generated_at: new Date().toISOString(),
    generator: "scripts/build-release.mjs (P037-T014-FIX-R1)",
    environment: { node: nodeVersion, git: gitVersion, platform: "linux" },
    package: { name: "patchrace", version: "1.0.0", license: "MIT" },
    tasks: [
      { id: "T001", name: "Environment discovery and commit capability probe", result_commit: "67ed7e0", status: "DONE" },
      { id: "T002", name: "Interfaces, state machine and path threat model", result_commit: "3d26dc1", status: "DONE" },
      { id: "T003", name: "Snapshot, SHA-256 and local storage", result_commit: "f87cf32", status: "DONE" },
      { id: "T004", name: "Unified diff validation and staged apply", result_commit: "9cbdfd4", status: "DONE" },
      { id: "T005", name: "Three-way merge and conflict witness", result_commit: "5c5c48e", status: "DONE" },
      { id: "T006", name: "Atomic commit, rollback and recovery providers", result_commit: "609241e", status: "DONE" },
      { id: "T007", name: "CLI, JSON output and exit codes", result_commit: "c7d8a27", status: "DONE" },
      { id: "T008", name: "Claude Code adapter", result_commit: "8ae6f56", status: "DONE" },
      { id: "T009", name: "OpenCode V2 adapter", result_commit: "2cf4fed", status: "DONE" },
      { id: "T004-FIX01", name: "Hunk parser accepts trailing no-newline marker", result_commit: "876c511", status: "DONE" },
      { id: "T010", name: "100-case deterministic race regression and independent oracle", result_commit: "b11c94a", status: "DONE" },
      { id: "T011", name: "Static HTML conflict witness", result_commit: "4cc0a91", status: "DONE" },
      { id: "T012", name: "Privacy, licences and run documentation", result_commit: "0a19417", status: "DONE" },
      { id: "T012-FIX01", name: "npm link binary silently produces no output", result_commit: "69ff2ff", status: "DONE" },
      { id: "T013", name: "Independent source review", result_commit: "5433ff9", status: "DONE" },
      { id: "T013-FIX01", name: "P1-01 diff-header false positive", result_commit: "3320ffa", status: "DONE" },
      { id: "T013-FIX02", name: "P1-02 stale witness breaks inspect after READY", result_commit: "58d8f35", status: "DONE" },
      { id: "T013-FIX03", name: "P1-03 Claude adapter entry-point silent fail-open", result_commit: "8cf2d2d", status: "DONE" },
      { id: "T013-FIX04", name: "P2-03 adapters reject ..foo filenames", result_commit: "088b443", status: "DONE" },
      { id: "T013-FIX05", name: "P2-04 KNOWN_LIMITATIONS section 9 stale + accepted items", result_commit: "7e946e9", status: "DONE" },
      { id: "T013-FIX06", name: "P2-05 readSnapshot does not validate record fields", result_commit: "296f536", status: "DONE" },
      { id: "T013-REVERIFY", name: "Independent re-verification of P1/P2 fixes", result_commit: null, status: "DONE", verdict: "ready for T014" },
      { id: "T014", name: "Integration, freeze and release evidence", result_commit: "ea065fe", status: "DONE" },
      { id: "T014-FIX01", name: "Version alignment 0.1.0 → 1.0.0 and release re-freeze", result_commit: "21c9f60", status: "DONE" },
      { id: "T014-FIX02", name: "SECURITY.md stale sentence (T013/T014 'not yet happened') and release re-freeze", result_commit: "536e5cd", status: "DONE" },
      { id: "FIX-R1-01", name: "R1 P0-01: refuse OpenCode patch/apply_patch direct writes", result_commit: "41e06b1", status: "DONE" },
      { id: "FIX-R1-02", name: "R1 P0-01: T0-T4 adapter race regression (compliant + rogue flows)", result_commit: "41e06b1", status: "DONE" },
      { id: "FIX-R1-P2", name: "Independent-review P2-R1-01/02/06: handoff-count correction, no-write-observed regression, unreachable pending-read removal", result_commit: "4f7beca", status: "DONE" },
      { id: "T014-FIX-R1", name: "R1 P0-01 fix re-freeze (FIX-R1 + P2 remediation) and release re-freeze", result_commit: null, status: "THIS TASK" },
    ],
    tests: {
      npm_ci: { command: "npm ci", exit_code: exits["01-npm-ci"] },
      typecheck: { command: "npm run typecheck", exit_code: exits["02-typecheck"] },
      full_suite: { command: "npm test", exit_code: exits["03-test"], passed: fullSuite.passed, total: fullSuite.total, files: fullSuite.files },
      repro_100: { command: "npm run repro:100", exit_code: exits["04-repro-100"], ...repro100 },
      test_race: { command: "npm run test:race", exit_code: exits["05-test-race"], passed: testRace.passed, total: testRace.total },
      verify_docs: { command: "npm run verify:docs", exit_code: exits["06-verify-docs"], result: "PASS" },
      build: { command: "npm run build", exit_code: exits["07-build"] },
      verify_release: { command: "npm run verify:release", exit_code: exits["08-verify-release"], result: "PASS" },
    },
    files,
    zip: { name: ZIP_NAME, bytes: zipStat.size, sha256: zipSha, files: members.length },
    evidence: {
      acceptance_logs: "06_runtime_evidence/t014-fix-r1/",
      t001_probe: "06_runtime_evidence/t001-probe/result.json",
      t010_repro_100: reproJsonRel,
      t013_review: "reviews/T013_REVIEW.md",
      fix_r1_review: "reviews/FIX-R1_REVIEW.md",
      fix_r1_plugin_log: "06_runtime_evidence/fix-r1-plugin/FIX-R1-04-LOG.md",
      t013_review_index: "05_reviews/REVIEW_INDEX.md",
      task_index: "03_tasks/TASK_INDEX.md",
      zip_evidence_copies: ["evidence/EVIDENCE_INDEX.md", "evidence/t001-probe-result.json", "evidence/t010-repro-100.json"],
    },
    notes: [
      "T014-FIX01 aligned the in-tree version to 1.0.0: package.json, package-lock.json, src/cli/index.ts CLI_VERSION, README.md, SECURITY.md, KNOWN_LIMITATIONS.md, THIRD_PARTY_NOTICES.md and the CLI entry-point test literals now state 1.0.0, matching manifest version 1.0.0 (verify:docs enforces package.json/README/--version consistency). KNOWN_LIMITATIONS.md section 9 keeps the two historical `patchrace 0.1.0` quotations as the version printed at the time (T012-FIX01). The release was re-frozen by scripts/build-release.mjs (P037-T014-FIX01); see REVIEW_PACK_01.md section 10.",
      "No screenshots: no headless browser exists on this machine; evidence is the HTML report files themselves, openable offline. See REVIEW_PACK_01.md section 10.",
      "ZIP excludes node_modules/, dist/ build output, .git/, and 06_runtime_evidence/ work/ reproduction directories; only the evidence index and two key JSONs are copied into the bundle under evidence/.",
      "manifest.json and SHA256SUMS are intentionally not ZIP members: each records the ZIP's own hash and cannot be self-referential. They live in 07_release/; the ZIP carries REVIEW_INDEX.md and REVIEW_PACK_01.md, which explain verification.",
      "T014-FIX02 corrected one stale sentence in SECURITY.md 'Supported versions' (it claimed the T013 review and the T014 freeze had not happened yet; both are complete — T013: P0 0, P1 3/3 fixed and independently re-verified; T014 frozen) and re-frozen the release; no code, test or other documentation change. No FINAL_VERDICT: PASS has been issued yet (R1 final review pending), so v1.0.0 is still not a finally-reviewed, production-hardened release. See REVIEW_PACK_01.md section 10.",
      "T014-FIX-R1 re-froze the release after final review R1 (FINAL_VERDICT: FAIL, P0-01): the OpenCode V2 adapter now refuses patch/apply_patch direct writes in the before hook and never issues a receipt or protected:true for a direct patch write in the after hook (FIX-R1-01/02, commit 41e06b1; T0-T4 regression: compliant flow keeps H, rogue flow reports unprotected with no receipt, base B still recoverable — H itself is NOT recoverable from a rogue write, see KNOWN_LIMITATIONS.md section 2 and REVIEW_PACK_02.md section 6). Independent review reviews/FIX-R1_REVIEW.md: P0 0, P1 0, P2 6 (all non-blocking, dispositioned; P2-R1-01/02/06 fixed in 4f7beca, P2-R1-03/04 disclosed as known limits, P2-R1-05 closed by this re-freeze). The freeze spec files 01_spec/PROJECT_BOOK.md and 01_spec/IMPLEMENTATION_PLAN.md are untouched; the T009 deviation is recorded in 01_spec/SPEC_AMENDMENT_A_OPENCODE_PATCH_REFUSAL.md. No FINAL_VERDICT: PASS has been issued yet (R2 final review pending), so v1.0.0 is still not a finally-reviewed, production-hardened release. See REVIEW_PACK_02.md sections 5-7 and 10.",
    ],
  };
  writeFileSync(join(RELEASE_DIR, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n");
  const sums = files.map((f) => `${f.sha256}  ${f.path}`).join("\n") + "\n";
  writeFileSync(join(RELEASE_DIR, "SHA256SUMS"), sums);
  console.log(`build-release: manifest.json + SHA256SUMS written (${files.length} entries)`);
  console.log(`build-release DONE: ${ZIP_NAME} ${zipStat.size} bytes sha256 ${zipSha}`);
} finally {
  rmSync(staging, { recursive: true, force: true });
}
