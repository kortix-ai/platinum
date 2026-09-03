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
// EVERY SOURCE, not only the worker. worker.js was audited first because it had
// zero throws and so was invisible to mutate-guards; the other eleven files
// carry 61 more conditions that had never been audited either.
import { readdirSync } from "node:fs";
const TARGETS = readdirSync(`${HERE}src`).filter((f) => f.endsWith(".js")).map((f) => `${HERE}src/${f}`);
// WHICH SUITES ACTUALLY EXERCISE WHICH SOURCE — DERIVED, NOT DECLARED.
//
// This was a hand-written map, and it was wrong within one run: execenv.js was
// mapped to three suites and the abort-signal branches are exercised only by
// cancel-logic, which was not among them. Both were reported as survivors —
// false ones, produced by the optimisation itself. A suite that is not run
// cannot fail, and that is the whole defect these auditors exist to find.
//
// So the mapping is computed from the imports instead. A suite reaches a source
// if it imports it, directly or through another module; importing
// dist/worker.js reaches EVERY src file, because that is what the bundle
// contains. A source nothing imports runs every suite, which is slow and
// correct rather than fast and wrong.
function suitesFor(sourceFile) {
  const reaches = (suite) => {
    const seen = new Set();
    const walk = (file) => {
      if (seen.has(file)) return false;
      seen.add(file);
      let text;
      try { text = readFileSync(file, "utf8"); } catch { return false; }
      // The bundle contains every source, so importing it reaches all of them.
      if (/["']\.\.\/dist\/worker\.js["']/.test(text) && sourceFile.startsWith(`${HERE}src/`)) return true;
      for (const m of text.matchAll(/from\s+["'](\.[^"']+)["']/g)) {
        const target = new URL(m[1], `file://${file}`).pathname;
        if (target === sourceFile) return true;
        if (walk(target)) return true;
      }
      return false;
    };
    return walk(`${HERE}test/${suite}`);
  };
  const hits = ALL_SUITES.filter(reaches);
  return hits.length ? hits : ALL_SUITES;
}

const ALL_SUITES = [
  "cell-logic.mjs", "archive-logic.mjs", "meter-logic.mjs", "skills-logic.mjs", "cancel-logic.mjs",
  "execenv-logic.mjs", "execenv-platinum.mjs", "ledger-parity.mjs", "opid-identity.mjs",
  "compaction-logic.mjs", "model-logic.mjs", "platinum-shapes.mjs", "atob-shim.mjs",
];

/** Every `if (` at the start of a statement, with the span of its condition. */
function conditionSpans(src) {
  const spans = [];
  // A conditional written inside a comment is prose, not a guard. Not a live
  // problem in this package today — measured, zero matches — but worker.js is
  // more comment than code and the bindings auditor already reported one.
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

async function build() {
  try { await run("npm", ["run", "build"], { cwd: HERE, timeout: 120_000 }); return true; }
  catch { return false; }
}

async function suitesPass(suites) {
  for (const s of suites) {
    try { await run(process.execPath, [`test/${s}`], { cwd: HERE, timeout: 180_000 }); }
    catch { return false; }
  }
  return true;
}

// RESTORE ON A SIGNAL, NOT ONLY ON THE NORMAL PATH.
//
// This auditor was killed mid-mutation and left src/pitools.js modified in the
// working tree — the exact hazard tools/mutate.mjs was written to prevent, in
// the one place that did not use it. A long-running mutator WILL be interrupted:
// it is slow by nature and it holds the machine's test ports while it runs.
let inFlight = null;   // { file, original }
const putBack = () => { if (inFlight) { try { writeFileSync(inFlight.file, inFlight.original); } catch { /* best effort */ } inFlight = null; } };
for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(sig, () => { putBack(); process.exit(130); });
process.on("exit", putBack);

const survivors = [];
let mutated = 0, unbuildable = 0;

for (const TARGET of TARGETS) {
 const original = readFileSync(TARGET, "utf8");
 const suites = suitesFor(TARGET);
 for (const [from, to] of conditionSpans(original)) {
  const cond = original.slice(from, to).replace(/\s+/g, " ").trim();
  // `if (false)` on a condition that is already constant proves nothing.
  if (cond === "false" || cond === "true") continue;
  inFlight = { file: TARGET, original };
  writeFileSync(TARGET, `${original.slice(0, from)}false${original.slice(to)}`);
  if (!(await build())) { writeFileSync(TARGET, original); inFlight = null; unbuildable++; process.stdout.write("x"); continue; }
  mutated++;
  const survived = await suitesPass(suites);
  writeFileSync(TARGET, original);
  inFlight = null;
  if (survived) {
    const line = original.slice(0, from).split("\n").length;
    survivors.push({ file: TARGET.split("/").pop(), line, cond: cond.slice(0, 88) });
  }
  process.stdout.write(survived ? "!" : ".");
 }
}
await build();

console.log(`\n\n  ${mutated} conditions disabled, ${unbuildable} unbuildable, ${survivors.length} survived\n`);
if (survivors.length === 0) console.log("  every conditional guard in the agent sources is required by a claim.");
else {
  console.log("  SURVIVORS — disabling these breaks no claim. Read, do not just count:\n");
  for (const s of survivors) console.log(`    src/${s.file}:${s.line}\n      if (${s.cond})`);
}
process.exit(0);
