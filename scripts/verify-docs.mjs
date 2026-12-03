#!/usr/bin/env node
/**
 * P037-T012 — `npm run verify:docs`.
 *
 * Real checks on the four T012 documents (README.md, SECURITY.md,
 * KNOWN_LIMITATIONS.md, THIRD_PARTY_NOTICES.md) plus LICENSE:
 *
 *  1. No TBD / placeholder markers anywhere in the docs.
 *  2. LICENSE exists, starts with "MIT License", and package.json
 *     declares the same license.
 *  3. Version consistency: package.json version appears in README and
 *     in `node dist/cli.js --version` output (dist must be built first).
 *  4. Numbers quoted in the docs match the measured evidence files:
 *     T010 repro-100.json (100/100, LOST 0, 25/25, 35/35) and the T001
 *     probe result.json (8/8).
 *  5. Every `npm run <script>` named in the docs exists in
 *     package.json; every CLI subcommand named in the docs appears in
 *     `node dist/cli.js --help`.
 *  6. Every repo-relative file path named in the docs exists.
 *  7. THIRD_PARTY_NOTICES.md lists every actually installed package
 *     (live walk of node_modules/), with the right total count.
 *  8. Required honesty anchors are present: Windows NOT TESTED, the
 *     OpenCode patch refusal (FIX-R1: patch direct writes are refused),
 *     CRLF, snapshot.json, the bare `@@` rejection, adjacent-line
 *     conflicts, unknown tools protected:false, the timing-dependent
 *     APPLIED count, and the npm-link limitation.
 *
 * Fails loudly (non-zero exit, one line per failure). No network use.
 */
import { execFile } from "node:child_process";
import { readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const ROOT = new URL("..", import.meta.url).pathname;
const failures = [];
const fail = (msg) => failures.push(msg);

const DOCS = ["README.md", "SECURITY.md", "KNOWN_LIMITATIONS.md", "THIRD_PARTY_NOTICES.md"];
const docText = {};

for (const doc of DOCS) {
  try {
    docText[doc] = await readFile(join(ROOT, doc), "utf8");
  } catch {
    fail(`missing document: ${doc}`);
    docText[doc] = "";
  }
}
const allDocs = DOCS.map((d) => docText[d]).join("\n");

// 1. No TBD / placeholder markers.
const PLACEHOLDERS = [/\bTBD\b/, /\bTBC\b/, /TODO/, /FIXME/, /XXX/, /Lorem ipsum/i, /\[insert/i, /placeholder/i];
for (const doc of DOCS) {
  for (const re of PLACEHOLDERS) {
    if (re.test(docText[doc])) fail(`${doc}: contains placeholder marker ${re}`);
  }
}

// 2. LICENSE.
let licenseText = "";
try {
  licenseText = await readFile(join(ROOT, "LICENSE"), "utf8");
} catch {
  fail("LICENSE file is missing");
}
if (licenseText && !licenseText.startsWith("MIT License")) {
  fail("LICENSE does not start with 'MIT License'");
}
if (licenseText && !/Copyright \(c\) 2026 PatchRace contributors/.test(licenseText)) {
  fail("LICENSE copyright holder line is missing or wrong");
}
const pkg = JSON.parse(await readFile(join(ROOT, "package.json"), "utf8"));
if (pkg.license !== "MIT") fail(`package.json license is ${pkg.license}, not MIT`);
if (pkg.name !== "patchrace") fail(`package.json name is ${pkg.name}, not patchrace`);

// 3. Version consistency.
const version = pkg.version;
if (!docText["README.md"].includes(version)) {
  fail(`README.md does not state the package version ${version}`);
}
let cliVersionOut = "";
try {
  const { stdout } = await execFileAsync("node", [join(ROOT, "dist/cli.js"), "--version"], { cwd: ROOT });
  cliVersionOut = stdout;
} catch (err) {
  fail(`could not run node dist/cli.js --version (run npm run build first): ${err.message}`);
}
if (cliVersionOut && !cliVersionOut.includes(`patchrace ${version}`)) {
  fail(`CLI --version output (${JSON.stringify(cliVersionOut)}) does not match package version ${version}`);
}

// 4. Numbers quoted in docs must match measured evidence.
const repro = JSON.parse(
  await readFile(join(ROOT, "06_runtime_evidence/t010-race/run-2026-12-02T21-58-53-879Z/repro-100.json"), "utf8"),
);
const m = repro.metrics;
const expected = [
  [`${m.passed}/${m.total}`, "T010 cases passed"],
  [`${m.conflictIdentified}/${m.conflictDenominator}`, "T010 conflict identification"],
  [`${m.applyCount}/${m.applyDenominator}`, "T010 normal apply rate"],
];
for (const [text, label] of expected) {
  for (const doc of ["README.md", "KNOWN_LIMITATIONS.md"]) {
    if (!docText[doc].includes(text)) fail(`${doc}: missing measured T010 figure ${text} (${label})`);
  }
}
if (m.lostHumanContent !== 0) fail(`T010 evidence itself reports lostHumanContent=${m.lostHumanContent}, not 0`);
const probe = JSON.parse(await readFile(join(ROOT, "06_runtime_evidence/t001-probe/result.json"), "utf8"));
if (probe.passed !== 8 || probe.total !== 8) {
  fail(`T001 probe result.json is ${probe.passed}/${probe.total}, not 8/8`);
}
if (!docText["README.md"].includes("8/8")) fail("README.md: missing measured T001 probe figure 8/8");

// 5a. Every `npm run <script>` named in the docs must exist.
const scripts = new Set(Object.keys(pkg.scripts ?? {}));
const namedScripts = new Set([...allDocs.matchAll(/npm run ([a-z0-9:._-]+)/g)].map((x) => x[1]));
for (const s of namedScripts) {
  if (!scripts.has(s)) fail(`docs name 'npm run ${s}' but package.json has no such script`);
}

// 5b. Every CLI subcommand named in the docs must appear in --help.
let helpOut = "";
try {
  const { stdout } = await execFileAsync("node", [join(ROOT, "dist/cli.js"), "--help"], { cwd: ROOT });
  helpOut = stdout;
} catch (err) {
  fail(`could not run node dist/cli.js --help: ${err.message}`);
}
if (helpOut) {
  const namedCmds = new Set(
    [...allDocs.matchAll(/(?:patchrace|dist\/cli\.js)\s+([a-z][a-z-]*)/g)].map((x) => x[1]),
  );
  for (const c of namedCmds) {
    if (!helpOut.includes(c)) fail(`docs name CLI subcommand '${c}' but --help does not list it`);
  }
  for (const flag of ["--help", "--version", "--confirm", "--json"]) {
    if (!helpOut.includes(flag)) fail(`--help output does not mention ${flag}`);
  }
}

// 6. Every repo-relative file path named in the docs must exist.
const PATH_PREFIXES = ["src/", "tests/", "docs/", "scripts/", "fixtures/", "evidence/", "examples/", "01_spec/", "06_runtime_evidence/", ".opencode/"];
const ROOT_FILES = new Set(["README.md", "SECURITY.md", "KNOWN_LIMITATIONS.md", "THIRD_PARTY_NOTICES.md", "LICENSE", "package.json", "package-lock.json", "dist/cli.js", "tsconfig.json"]);
const candidates = new Set();
for (const match of allDocs.matchAll(/`([A-Za-z0-9_./][A-Za-z0-9_./-]*\.(?:md|json|ts|js|mjs|html|log|out|txt))`/g)) {
  candidates.add(match[1]);
}
for (const p of candidates) {
  if (p.includes("...") || p.includes("<") || p.includes("$") || p.includes("~") || p.includes("%") || p.includes("*")) continue;
  if (ROOT_FILES.has(p)) continue;
  if (!PATH_PREFIXES.some((pre) => p.startsWith(pre))) continue;
  try {
    await stat(join(ROOT, p));
  } catch {
    fail(`docs reference missing file: ${p}`);
  }
}

// 7. THIRD_PARTY_NOTICES.md must list every installed package.
function licenseOf(p) {
  const l = p.license ?? p.licenses;
  if (!l) return "UNKNOWN";
  if (typeof l === "string") return l;
  if (Array.isArray(l)) return l.map((x) => (typeof x === "string" ? x : x.type)).join(" OR ");
  if (typeof l === "object") return l.type ?? "UNKNOWN";
  return "UNKNOWN";
}
const installed = new Map();
async function walk(dir, scope) {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    if (!e.isDirectory() || e.name.startsWith(".") || e.name === ".bin") continue;
    if (e.name.startsWith("@")) {
      await walk(join(dir, e.name), `${e.name}/`);
      continue;
    }
    try {
      const p = JSON.parse(await readFile(join(dir, e.name, "package.json"), "utf8"));
      installed.set(`${p.name}@${p.version}`, licenseOf(p));
    } catch {
      // Not a package directory; still descend for nested node_modules.
    }
    await walk(join(dir, e.name, "node_modules"), null);
  }
}
await walk(join(ROOT, "node_modules"), null);
const notices = docText["THIRD_PARTY_NOTICES.md"];
for (const [nv] of installed) {
  const at = nv.lastIndexOf("@");
  const row = `| ${nv.slice(0, at)} | ${nv.slice(at + 1)} |`;
  if (!notices.includes(row)) fail(`THIRD_PARTY_NOTICES.md is missing installed package ${nv}`);
}
if (!notices.includes(`**${installed.size}**`)) {
  fail(`THIRD_PARTY_NOTICES.md does not state the installed total **${installed.size}**`);
}
for (const [nv, lic] of installed) {
  if (lic === "UNKNOWN") fail(`installed package ${nv} has no determinable license`);
}

// 8. Required honesty anchors (no unverified capability claims).
const anchors = [
  ["README.md", "NOT TESTED", "Windows ReplaceFileW must be labelled NOT TESTED"],
  ["README.md", "patch direct writes are refused", "OpenCode patch direct writes must be disclosed as refused (FIX-R1)"],
  ["README.md", "Not protected", "unprotected channels must be listed"],
  ["KNOWN_LIMITATIONS.md", "CRLF", "CRLF baseline limitation must be recorded"],
  ["KNOWN_LIMITATIONS.md", "snapshot.json", "snapshot.json extra file must be recorded"],
  ["KNOWN_LIMITATIONS.md", "bare `@@`", "project book §8.2 bare @@ rejection must be recorded"],
  ["KNOWN_LIMITATIONS.md", "Adjacent-line", "adjacent-line edits are conflicts under git"],
  ["KNOWN_LIMITATIONS.md", "protected: false", "unknown tools protected:false must be recorded"],
  ["KNOWN_LIMITATIONS.md", "0 or 1", "timing-dependent APPLIED count must be recorded"],
  ["KNOWN_LIMITATIONS.md", "TOOL_APPLIED_VERIFIED", "patch receipt wording must be recorded"],
  ["KNOWN_LIMITATIONS.md", "npm link", "npm-link silent no-op finding must be recorded"],
  ["KNOWN_LIMITATIONS.md", "NOT TESTED", "Windows NOT TESTED must be recorded"],
  ["SECURITY.md", "NOT TESTED", "Windows NOT TESTED must be in the security boundary"],
  ["SECURITY.md", "No telemetry", "privacy claims must be in SECURITY.md"],
];
for (const [doc, anchor, why] of anchors) {
  if (!docText[doc].toLowerCase().includes(anchor.toLowerCase())) {
    fail(`${doc}: missing honesty anchor "${anchor}" (${why})`);
  }
}
// README must not present `npm link` as a working install route.
if (/npm link/.test(docText["README.md"]) && !/does nothing|known limitation/i.test(docText["README.md"])) {
  fail("README.md mentions npm link without the known-limitation warning");
}

if (failures.length > 0) {
  console.error(`verify:docs FAILED (${failures.length}):`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log(
  `verify:docs PASS: ${DOCS.length} docs + LICENSE checked, ` +
    `${installed.size} installed packages listed, T010 ${m.passed}/${m.total} ` +
    `LOST ${m.lostHumanContent} conflict ${m.conflictIdentified}/${m.conflictDenominator} ` +
    `apply ${m.applyCount}/${m.applyDenominator}, T001 probe ${probe.passed}/${probe.total}.`,
);
