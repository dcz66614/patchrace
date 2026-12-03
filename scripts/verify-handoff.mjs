#!/usr/bin/env node
/**
 * P037-T014 — `npm run verify:handoff`.
 *
 * Release handoff gate for PatchRace (plan §5 T014): verifies, from the
 * frozen tree and the built release bundle, that the release is what the
 * manifest claims it is. Every check is real (hashes are recomputed,
 * ZIP members are extracted and hashed, git state is queried); any
 * failure exits non-zero and names the failing check. No network use.
 *
 * Inputs (all under the repo root):
 *   07_release/manifest.json       — freeze record (see build-release.mjs)
 *   07_release/SHA256SUMS          — `<sha256>  <zip-relative path>` per ZIP member
 *   07_release/REVIEW_INDEX.md     — release file index (per-file SHA-256)
 *   07_release/REVIEW_PACK_01.md   — standalone final-review pack (R1)
 *   07_release/REVIEW_PACK_02.md   — standalone final-review pack (R2, FIX-R1)
 *   dist/patchrace-1.0.0.zip       — the release bundle
 *
 * Checks:
 *   1. All five deliverables exist, are readable and non-empty.
 *   2. manifest.json parses and carries the required fields; version is
 *      "1.0.0"; freeze_commit is a 40-hex commit that exists in git.
 *   3. Every manifest.files entry hashes to its recorded SHA-256 when
 *      read from its working-tree source path, and its recorded byte
 *      count matches.
 *   4. Every tracked manifest file is unmodified against the freeze
 *      commit (`git diff --quiet <freeze> -- <path>`); release-only
 *      files (manifest, SHA256SUMS, REVIEW_INDEX, REVIEW_PACK, evidence
 *      copies) are covered by check 3 instead; REVIEW_INDEX.md and
 *      REVIEW_PACK_01.md are regenerated after the freeze commit
 *      (T014-FIX01) and are allowlisted here, verified by checks 3, 9, 10.
 *   5. The ZIP exists; its size and SHA-256 match manifest.zip.
 *   6. The ZIP member set (files only, `patchrace-1.0.0/` prefix
 *      stripped) equals the manifest.files path set exactly — no
 *      missing member, no extra member (in particular no node_modules/,
 *      dist/, .git/ or 06_runtime_evidence/work/ member).
 *   7. Every ZIP member's extracted bytes hash to the manifest SHA-256
 *      (full content check via `unzip -p`, one member at a time).
 *   8. SHA256SUMS parses; its path set equals the manifest.files path
 *      set and every hash equals the manifest hash.
 *   9. REVIEW_INDEX.md lists every manifest file with the same SHA-256
 *      (parsed from its `| path | bytes | sha256 |` table), except itself:
 *      the index cannot list its own hash, so its own row is excluded
 *      by design and the exclusion is stated in the index header.
 *  10. No TBD / TBC / TODO / FIXME / XXX / placeholder / Lorem ipsum
 *      marker in manifest.json, SHA256SUMS, REVIEW_INDEX.md or
 *      REVIEW_PACK_01.md; REVIEW_PACK_01.md contains the required
 *      sections (T013 conclusions, P1/P2 disposition, known
 *      limitations, reproduction commands).
 *  11. manifest.tests records exit 0 for every acceptance command and
 *      the frozen gate numbers: full suite passed == total (379/379),
 *      repro:100 100/100, LOST_HUMAN_CONTENT 0, conflict 25/25,
 *      normal apply 35/35, test:race 2/2, verify:docs PASS,
 *      verify:release PASS.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";

const ROOT = new URL("..", import.meta.url).pathname;
const RELEASE_DIR = join(ROOT, "07_release");
const ZIP_PREFIX = "patchrace-1.0.0/";
const ZIP_PATH = join(ROOT, "dist", "patchrace-1.0.0.zip");

const failures = [];
const fail = (msg) => failures.push(msg);
const ok = (msg) => console.log(`verify:handoff OK: ${msg}`);

function sha256File(path) {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function run(cmd, args) {
  const r = spawnSync(cmd, args, { encoding: "utf8" });
  return r;
}

// --- 1. Deliverables exist, readable, non-empty -------------------------
const DELIVERABLES = [
  join(RELEASE_DIR, "manifest.json"),
  join(RELEASE_DIR, "SHA256SUMS"),
  join(RELEASE_DIR, "REVIEW_INDEX.md"),
  join(RELEASE_DIR, "REVIEW_PACK_01.md"),
  join(RELEASE_DIR, "REVIEW_PACK_02.md"),
  ZIP_PATH,
];
const deliverableText = {};
for (const p of DELIVERABLES) {
  try {
    const st = statSync(p);
    if (st.size === 0) fail(`deliverable is empty: ${p}`);
    else deliverableText[p] = readFileSync(p, "utf8");
  } catch (e) {
    fail(`deliverable unreadable: ${p} (${e.message})`);
  }
}
if (failures.length === 0) ok("all 6 deliverables exist and are non-empty");

// --- 2. Manifest parses; required fields; freeze commit exists ----------
let manifest = null;
try {
  manifest = JSON.parse(deliverableText[join(RELEASE_DIR, "manifest.json")]);
} catch (e) {
  fail(`manifest.json does not parse: ${e.message}`);
}
if (manifest !== null) {
  for (const f of ["release", "version", "freeze_commit", "base_commit", "tasks", "files", "tests", "zip"]) {
    if (manifest[f] === undefined) fail(`manifest.json missing field: ${f}`);
  }
  if (manifest.version !== "1.0.0") fail(`manifest version is ${JSON.stringify(manifest.version)}, expected "1.0.0"`);
  if (manifest.release !== "patchrace-1.0.0") fail(`manifest release is ${JSON.stringify(manifest.release)}, expected "patchrace-1.0.0"`);
  if (!/^[0-9a-f]{40}$/.test(manifest.freeze_commit ?? "")) {
    fail(`manifest freeze_commit is not a 40-hex SHA: ${JSON.stringify(manifest.freeze_commit)}`);
  } else {
    const r = run("git", ["rev-parse", "--verify", `${manifest.freeze_commit}^{commit}`]);
    if (r.status !== 0) fail(`manifest freeze_commit does not exist in git: ${manifest.freeze_commit}`);
  }
  if (manifest.base_commit !== manifest.freeze_commit) {
    fail(`manifest base_commit (${manifest.base_commit}) != freeze_commit (${manifest.freeze_commit})`);
  }
  if (!Array.isArray(manifest.files) || manifest.files.length === 0) {
    fail("manifest.files is empty or not an array");
  }
  if (failures.length === 0) ok(`manifest parses; version 1.0.0; freeze commit ${manifest.freeze_commit}`);
}

// --- 3. Working-tree hashes match manifest ------------------------------
const manifestByPath = new Map();
if (manifest !== null && Array.isArray(manifest.files)) {
  const seen = new Set();
  for (const entry of manifest.files) {
    if (!entry.path || !entry.sha256 || typeof entry.bytes !== "number" || !entry.source) {
      fail(`manifest.files entry malformed: ${JSON.stringify(entry)}`);
      continue;
    }
    if (seen.has(entry.path)) fail(`manifest.files duplicates path: ${entry.path}`);
    seen.add(entry.path);
    manifestByPath.set(entry.path, entry);
    const src = join(ROOT, entry.source);
    try {
      const st = statSync(src);
      if (st.size !== entry.bytes) fail(`size mismatch for ${entry.path}: manifest ${entry.bytes}, working tree ${st.size}`);
      const actual = sha256File(src);
      if (actual !== entry.sha256) fail(`SHA-256 mismatch for ${entry.path}: manifest ${entry.sha256}, working tree ${actual}`);
    } catch (e) {
      fail(`cannot read manifest source for ${entry.path} (${entry.source}): ${e.message}`);
    }
  }
  if (failures.length === 0) ok(`all ${manifest.files.length} manifest files match working-tree hashes and sizes`);
}

// --- 4. Tracked files unmodified vs freeze commit -----------------------
if (manifest !== null && /^[0-9a-f]{40}$/.test(manifest.freeze_commit ?? "")) {
  const tracked = [];
  for (const entry of manifest.files) {
    const r = run("git", ["cat-file", "-e", `${manifest.freeze_commit}:${entry.source}`]);
    if (r.status === 0) tracked.push(entry.source);
  }
  if (tracked.length > 0) {
    const r = spawnSync("git", ["diff", "--quiet", manifest.freeze_commit, "--", ...tracked], { encoding: "utf8" });
    if (r.status !== 0) {
      const out = spawnSync("git", ["diff", "--name-only", manifest.freeze_commit, "--", ...tracked], { encoding: "utf8" });
      const changed = (out.stdout || "").trim().split("\n").filter(Boolean);
      // Allowlist (T014-FIX01): the two release documents regenerated or
      // synced AFTER the freeze commit are permitted to differ from it.
      // REVIEW_INDEX.md is written by build-release.mjs and records the
      // freeze hash itself, and REVIEW_PACK_01.md carries the freeze
      // commit/date in its header, so neither can match the frozen tree
      // by construction. Both are manifest members, verified against the
      // manifest by check 3 (hashes/sizes) and checks 9/10 (index table,
      // required sections), so check 4 adds nothing for them. At T014 no
      // allowlist was needed: neither file existed at freeze 361306d.
      // Separately, exactly one T014 freeze-infra change is permitted —
      // package.json gains the single "verify:handoff" script line (the
      // task card explicitly allows creating that gate). Anything else
      // modified vs the freeze commit fails the handoff.
      const REGENERATED = new Set(["07_release/REVIEW_INDEX.md", "07_release/REVIEW_PACK_01.md"]);
      const regenerated = changed.filter((p) => REGENERATED.has(p));
      const rest = changed.filter((p) => !REGENERATED.has(p));
      const allowed = rest.filter((p) => p === "package.json");
      const disallowed = rest.filter((p) => p !== "package.json");
      let packageOk = disallowed.length === 0 && allowed.length === 0;
      if (allowed.length === 1 && disallowed.length === 0) {
        const diff = spawnSync("git", ["diff", manifest.freeze_commit, "--", "package.json"], { encoding: "utf8" });
        const added = (diff.stdout || "").split("\n").filter((l) => l.startsWith("+") && !l.startsWith("+++")).map((l) => l.slice(1).trim());
        const removed = (diff.stdout || "").split("\n").filter((l) => l.startsWith("-") && !l.startsWith("---"));
        packageOk = removed.length === 0 && added.length === 1 &&
          added[0].trim() === '"verify:handoff": "node scripts/verify-handoff.mjs",';
      }
      if (!packageOk) {
        fail(`files modified vs freeze commit ${manifest.freeze_commit}: ${changed.join(", ")}`);
      } else {
        ok(`only permitted changes vs freeze commit: ${[
          ...(allowed.length === 1 ? ["package.json (+verify:handoff line)"] : []),
          ...(regenerated.length > 0 ? [`regenerated ${regenerated.join(", ")}`] : []),
        ].join(" + ")}`);
      }
    } else {
      ok(`${tracked.length} tracked files unmodified vs freeze commit ${manifest.freeze_commit}`);
    }
  } else {
    fail("no manifest file is tracked at the freeze commit — freeze anchor broken");
  }
}

// --- 5. ZIP size + SHA-256 match manifest -------------------------------
if (manifest !== null && manifest.zip) {
  try {
    const st = statSync(ZIP_PATH);
    if (st.size !== manifest.zip.bytes) fail(`ZIP size mismatch: manifest ${manifest.zip.bytes}, actual ${st.size}`);
    const actual = sha256File(ZIP_PATH);
    if (actual !== manifest.zip.sha256) fail(`ZIP SHA-256 mismatch: manifest ${manifest.zip.sha256}, actual ${actual}`);
    if (manifest.zip.name !== "patchrace-1.0.0.zip") fail(`ZIP name mismatch: ${manifest.zip.name}`);
    if (typeof manifest.zip.files !== "number" || manifest.zip.files !== manifest.files.length) {
      fail(`ZIP file count mismatch: manifest.zip.files=${manifest.zip.files}, manifest.files=${manifest.files.length}`);
    }
    if (failures.length === 0) ok(`ZIP matches manifest: ${st.size} bytes, sha256 ${actual.slice(0, 16)}…`);
  } catch (e) {
    fail(`cannot stat ZIP: ${e.message}`);
  }
}

// --- 6+7. ZIP member set + per-member content hashes --------------------
if (manifest !== null && Array.isArray(manifest.files)) {
  const list = run("unzip", ["-l", ZIP_PATH]);
  if (list.status !== 0) {
    fail(`unzip -l failed on ${ZIP_PATH}: ${(list.stderr || "").trim()}`);
  } else {
    const members = new Set();
    for (const line of list.stdout.split("\n")) {
      const m = line.match(/^\s*\d+\s+\S+\s+\S+\s+(.+)$/);
      if (!m) continue;
      const name = m[1].trim();
      if (name.endsWith("/")) continue;
      members.add(name);
    }
    const expected = new Set(manifest.files.map((e) => ZIP_PREFIX + e.path));
    const missing = [...expected].filter((x) => !members.has(x));
    const extra = [...members].filter((x) => !expected.has(x));
    if (missing.length > 0) fail(`ZIP missing members: ${missing.join(", ")}`);
    if (extra.length > 0) fail(`ZIP has extra members: ${extra.join(", ")}`);
    const banned = [...members].filter((x) => /(^|\/)node_modules\//.test(x) || /(^|\/)dist\//.test(x) || /(^|\/)\.git\//.test(x) || /06_runtime_evidence\/.*\/work\//.test(x));
    if (banned.length > 0) fail(`ZIP contains excluded members: ${banned.join(", ")}`);
    if (missing.length === 0 && extra.length === 0 && banned.length === 0) {
      ok(`ZIP member set equals manifest (${members.size} files, no excluded members)`);
    }
    // Per-member content hashes (only if the set matches, so names resolve).
    if (missing.length === 0 && extra.length === 0) {
      let bad = 0;
      for (const entry of manifest.files) {
        const r = spawnSync("unzip", ["-p", ZIP_PATH, ZIP_PREFIX + entry.path], { maxBuffer: 64 * 1024 * 1024 });
        if (r.status !== 0) {
          fail(`cannot extract ZIP member ${entry.path}`);
          bad++;
          continue;
        }
        const actual = createHash("sha256").update(r.stdout).digest("hex");
        if (actual !== entry.sha256) {
          fail(`ZIP member hash mismatch for ${entry.path}: manifest ${entry.sha256}, zipped ${actual}`);
          bad++;
        }
        if (r.stdout.length !== entry.bytes) {
          fail(`ZIP member size mismatch for ${entry.path}: manifest ${entry.bytes}, zipped ${r.stdout.length}`);
          bad++;
        }
      }
      if (bad === 0) ok(`all ${manifest.files.length} ZIP member contents hash to manifest values`);
    }
  }
}

// --- 8. SHA256SUMS parses and matches manifest --------------------------
{
  const text = deliverableText[join(RELEASE_DIR, "SHA256SUMS")];
  if (text !== undefined) {
    const sums = new Map();
    for (const [i, line] of text.split("\n").entries()) {
      if (line.trim() === "") continue;
      const m = line.match(/^([0-9a-f]{64})  (.+)$/);
      if (!m) {
        fail(`SHA256SUMS line ${i + 1} malformed: ${JSON.stringify(line)}`);
        continue;
      }
      if (sums.has(m[2])) fail(`SHA256SUMS duplicates path: ${m[2]}`);
      sums.set(m[2], m[1]);
    }
    if (manifest !== null && Array.isArray(manifest.files)) {
      const manifestPaths = new Set(manifest.files.map((e) => e.path));
      const sumPaths = new Set(sums.keys());
      for (const p of manifestPaths) if (!sumPaths.has(p)) fail(`SHA256SUMS missing path: ${p}`);
      for (const p of sumPaths) if (!manifestPaths.has(p)) fail(`SHA256SUMS extra path: ${p}`);
      for (const entry of manifest.files) {
        if (sums.has(entry.path) && sums.get(entry.path) !== entry.sha256) {
          fail(`SHA256SUMS hash mismatch for ${entry.path}`);
        }
      }
      if (failures.length === 0) ok(`SHA256SUMS matches manifest (${sums.size} entries)`);
    }
  }
}

// --- 9. REVIEW_INDEX.md table matches manifest --------------------------
{
  const text = deliverableText[join(RELEASE_DIR, "REVIEW_INDEX.md")];
  if (text !== undefined && manifest !== null && Array.isArray(manifest.files)) {
    const rows = new Map();
    for (const line of text.split("\n")) {
      const m = line.match(/^\|\s*(\S+)\s*\|\s*(\d+)\s*\|\s*([0-9a-f]{64})\s*\|/);
      if (m) rows.set(m[1], { bytes: Number(m[2]), sha256: m[3] });
    }
    // REVIEW_INDEX.md cannot list its own hash (self-reference), so its own
    // row is excluded by design; every other manifest file must be listed.
    const indexedPaths = new Set(manifest.files.map((e) => e.path).filter((p) => p !== "REVIEW_INDEX.md"));
    for (const p of indexedPaths) {
      if (!rows.has(p)) fail(`REVIEW_INDEX.md missing file: ${p}`);
      else if (rows.get(p).sha256 !== manifestByPath.get(p).sha256) fail(`REVIEW_INDEX.md hash mismatch for ${p}`);
      else if (rows.get(p).bytes !== manifestByPath.get(p).bytes) fail(`REVIEW_INDEX.md size mismatch for ${p}`);
    }
    for (const p of rows.keys()) if (!indexedPaths.has(p)) fail(`REVIEW_INDEX.md extra file: ${p}`);
    if (failures.length === 0) ok(`REVIEW_INDEX.md table matches manifest (${rows.size} rows; index itself excluded by design)`);
  }
}

// --- 10. No placeholders; REVIEW_PACK required sections ------------------
{
  const PLACEHOLDERS = [/\bTBD\b/, /\bTBC\b/, /\bTODO\b/, /\bFIXME\b/, /\bXXX\b/, /Lorem ipsum/i, /\[insert/i, /placeholder/i];
  for (const name of ["manifest.json", "SHA256SUMS", "REVIEW_INDEX.md", "REVIEW_PACK_01.md", "REVIEW_PACK_02.md"]) {
    const text = deliverableText[join(RELEASE_DIR, name)];
    if (text === undefined) continue;
    for (const re of PLACEHOLDERS) {
      if (re.test(text)) fail(`${name}: contains placeholder marker ${re}`);
    }
  }
  const pack = deliverableText[join(RELEASE_DIR, "REVIEW_PACK_01.md")];
  if (pack !== undefined) {
    for (const needle of ["T013", "P1-01", "P1-02", "P1-03", "P2", "KNOWN_LIMITATIONS", "repro:100", "npm ci", "freeze"]) {
      if (!pack.includes(needle)) fail(`REVIEW_PACK_01.md missing required content: ${needle}`);
    }
  }
  if (failures.length === 0) ok("no TBD/placeholder markers; REVIEW_PACK_01.md has required sections");
}

// --- 11. manifest.tests: exit 0 everywhere + frozen gate numbers --------
if (manifest !== null && manifest.tests) {
  const t = manifest.tests;
  const expect = (cond, msg) => { if (!cond) fail(`manifest.tests: ${msg}`); };
  for (const [name, rec] of Object.entries(t)) {
    if (rec.exit_code !== 0) fail(`manifest.tests.${name} exit_code is ${rec.exit_code}, expected 0`);
  }
  expect(t.full_suite && t.full_suite.passed === 379 && t.full_suite.total === 379, `full suite expected 379/379, got ${JSON.stringify(t.full_suite)}`);
  expect(t.repro_100 && t.repro_100.passed === 100 && t.repro_100.total === 100, `repro:100 expected 100/100, got ${JSON.stringify(t.repro_100)}`);
  expect(t.repro_100 && t.repro_100.lost_human_content === 0, `LOST_HUMAN_CONTENT expected 0, got ${JSON.stringify(t.repro_100)}`);
  expect(t.repro_100 && t.repro_100.conflict_identified === 25 && t.repro_100.conflict_denominator === 25, `conflict expected 25/25, got ${JSON.stringify(t.repro_100)}`);
  expect(t.repro_100 && t.repro_100.normal_apply === 35 && t.repro_100.apply_denominator === 35, `normal apply expected 35/35, got ${JSON.stringify(t.repro_100)}`);
  expect(t.test_race && t.test_race.passed === 2 && t.test_race.total === 2, `test:race expected 2/2, got ${JSON.stringify(t.test_race)}`);
  expect(t.verify_docs && t.verify_docs.result === "PASS", `verify:docs expected PASS, got ${JSON.stringify(t.verify_docs)}`);
  expect(t.verify_release && t.verify_release.result === "PASS", `verify:release expected PASS, got ${JSON.stringify(t.verify_release)}`);
  expect(t.typecheck && t.typecheck.exit_code === 0, "typecheck must be exit 0");
  expect(t.npm_ci && t.npm_ci.exit_code === 0, "npm ci must be exit 0");
  expect(t.build && t.build.exit_code === 0, "build must be exit 0");
  if (failures.length === 0) ok("manifest.tests: all exit 0, gate numbers match (379/379, 100/100, LOST 0, 25/25, 35/35, 2/2)");
}

// --- Verdict ---------------------------------------------------------------
if (failures.length > 0) {
  console.error(`verify:handoff FAILED (${failures.length} failure${failures.length === 1 ? "" : "s"}):`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log("verify:handoff PASS: manifest, SHA256SUMS, REVIEW_INDEX, REVIEW_PACK and ZIP are mutually consistent with the frozen tree.");
