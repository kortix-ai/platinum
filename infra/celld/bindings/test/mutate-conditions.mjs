// THE GUARDS THAT ARE NOT THROWS.
//
// mutate-guards.mjs audits `throw` statements, and worker.js has ZERO of them
// across 1002 lines and 48 `if` guards — so the audit says nothing at all about
// the agent's most important file. Its guards are early returns, alarm claims,
// 409 refusals, the unbilled-path set: conditionals, every one.
//
// This disables each condition in turn (`if (X)` -> `if (false)`) and runs the
// suites that drive the worker. A survivor means the guarded branch is never
// required by any claim.
//
// A survivor is NOT automatically a bug, and the list is meant to be read
// rather than counted: some branches are genuinely optional (a broadcast that
// nobody is listening to), while others are the difference between a refusal
// and silent corruption. Telling those apart is the point.
//
// The suites import dist/worker.js, so each mutant is rebuilt before running.
import { execFile } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { promisify } from "node:util";
import { commentMask } from "../../tools/js-mask.mjs";

const run = promisify(execFile);
const HERE = new URL("..", import.meta.url).pathname;
// Every source in the package, not one file: the bindings are small enough to
// audit whole, and the stores are where the conditionals live.
import { readdirSync } from "node:fs";
import { UNAUDITED, canary, suitesFor } from "./suite-map.mjs";
// The suite list used to be typed out here, and left out r2-logic — so all
// forty-odd conditions in r2.js were reported as survivors when nothing that
// covers them had been run. Derived from imports now, per file, which also
// means mutating html-selector.js runs html-logic and nothing else.
// An optional substring filter over the file name, so one file can be audited
// on its own. Auditing the whole package rebuilds and re-runs the suites once
// per conditional, which is minutes; attacking a single file should not be.
const ONLY = process.argv.slice(2).filter((a) => !a.startsWith("-")).join(" ").toLowerCase();
const TARGETS = readdirSync(HERE)
  .filter((f) => f.endsWith(".js") && !UNAUDITED.includes(f))
  .filter((f) => !ONLY || f.toLowerCase().includes(ONLY))
  .map((f) => `${HERE}${f}`);
if (ONLY && TARGETS.length === 0) {
  console.error(`no source matches ${JSON.stringify(ONLY)}`);
  process.exit(2);
}

/** Every `if (` at the start of a statement, with the span of its condition. */
function conditionSpans(src) {
  const spans = [];
  // Prose is not a guard. r2.js's header comment contains `; if (!o) ...` as an
  // example, and rewriting a sentence to `if (false)` changes nothing — which
  // the auditor then reported as an untested conditional.
  const comment = commentMask(src);
  const re = /(^|[\s;{}])if\s*\(/g;
  let m;
  while ((m = re.exec(src))) {
    const open = src.indexOf("(", m.index + m[0].length - 1);
    let i = open, depth = 0, quote = null;
    for (; i < src.length; i++) {
      const c = src[i], prev = src[i - 1];
      if (quote) { if (c === quote && prev !== "\\") quote = null; continue; }
      if (c === '"' || c === "'" || c === "`") { quote = c; continue; }
      if (c === "(") depth++;
      else if (c === ")") { depth--; if (depth === 0) break; }
    }
    if (i < src.length) {
      if (!comment[m.index]) spans.push([open + 1, i]);
      re.lastIndex = i;
    }
  }
  return spans;
}

async function suitesPass(SUITES) {
  for (const s of SUITES) {
    try { await run(process.execPath, [`test/${s}`], { cwd: HERE, timeout: 180_000 }); }
    catch { return false; }
  }
  return true;
}

/**
 * Break the file completely and check that the chosen suites notice.
 *
 * Every wrong finding these tools have produced came from running suites that
 * could not reach the mutated code. A survivor then means "nothing ran", which
 * is indistinguishable in the output from "nothing depends on it". This makes
 * them distinguishable.
 */
async function canaryFails(target, original, suites) {
  writeFileSync(target, canary(original));
  const noticed = !(await suitesPass(suites));
  writeFileSync(target, original);
  return noticed;
}

const survivors = [];
const explained = [];
const unverified = [];
let mutated = 0, unbuildable = 0;

for (const TARGET of TARGETS) {
 const original = readFileSync(TARGET, "utf8");
 const suites = suitesFor(TARGET);
 if (!(await canaryFails(TARGET, original, suites))) {
   unverified.push({ file: TARGET.split("/").pop(), suites });
   process.stdout.write("?");
   continue;
 }
 for (const [from, to] of conditionSpans(original)) {
  const cond = original.slice(from, to).replace(/\s+/g, " ").trim();
  // `if (false)` on a condition that is already constant proves nothing.
  if (cond === "false" || cond === "true") continue;
  writeFileSync(TARGET, `${original.slice(0, from)}false${original.slice(to)}`);
  mutated++;
  const survived = await suitesPass(suites);
  writeFileSync(TARGET, original);
  if (survived) {
    const line = original.slice(0, from).split("\n").length;
    // A branch can be UNREACHABLE-BUT-CORRECT: `if (!raw) return null` in front
    // of a parser that already answers empty for undefined. Disabling it changes
    // nothing and no claim can be written for it, so it would sit in this list
    // forever and every reader would re-derive the same conclusion.
    //
    // Marking it costs a written reason, which is the point. An AUDIT-EQUIVALENT
    // note in the four lines above the condition moves it out of the findings
    // and into a section that prints WHY — and a marker with no reason after it
    // does not count, so the marker cannot be used to silence something.
    const before = original.slice(0, from).split("\n").slice(-5).join("\n");
    const m = /AUDIT-EQUIVALENT:\s*(\S.*)/.exec(before);
    const entry = { file: TARGET.split("/").pop(), line, cond: cond.slice(0, 88) };
    if (m) explained.push({ ...entry, why: m[1].trim() });
    else survivors.push(entry);
  }
  process.stdout.write(survived ? "!" : ".");
 }
}

console.log(`\n\n  ${mutated} conditions disabled, ${unbuildable} unbuildable, ${survivors.length} survived\n`);
if (unverified.length) {
  console.log("  NOT AUDITED — a module that throws on load did not fail these suites, so the");
  console.log("  mapping is wrong and any survivor from this file would be noise:\n");
  for (const u of unverified) console.log(`    ${u.file}  (${u.suites.join(", ") || "none"})`);
  console.log("");
}
if (survivors.length === 0) console.log("  every conditional guard in the bindings is required by a claim, or explained below.");
else {
  console.log("  SURVIVORS — disabling these breaks no claim. Read, do not just count:\n");
  for (const s of survivors) console.log(`    ${s.file}:${s.line}\n      if (${s.cond})`);
}
if (explained.length) {
  console.log(`\n  EQUIVALENT BY CONSTRUCTION (${explained.length}) — no claim can fail on these, and here is why:\n`);
  for (const e of explained) console.log(`    ${e.file}:${e.line}  if (${e.cond})\n      ${e.why}`);
}
process.exit(0);
