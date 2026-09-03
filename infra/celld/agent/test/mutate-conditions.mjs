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

const run = promisify(execFile);
const HERE = new URL("..", import.meta.url).pathname;
const TARGET = `${HERE}src/worker.js`;
const SUITES = ["cell-logic.mjs", "archive-logic.mjs", "meter-logic.mjs", "skills-logic.mjs", "cancel-logic.mjs"];

/** Every `if (` at the start of a statement, with the span of its condition. */
function conditionSpans(src) {
  const spans = [];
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
    if (i < src.length) { spans.push([open + 1, i]); re.lastIndex = i; }
  }
  return spans;
}

async function build() {
  try { await run("npm", ["run", "build"], { cwd: HERE, timeout: 120_000 }); return true; }
  catch { return false; }
}

async function suitesPass() {
  for (const s of SUITES) {
    try { await run(process.execPath, [`test/${s}`], { cwd: HERE, timeout: 180_000 }); }
    catch { return false; }
  }
  return true;
}

const original = readFileSync(TARGET, "utf8");
const spans = conditionSpans(original);
const survivors = [];
let mutated = 0, unbuildable = 0;

for (const [from, to] of spans) {
  const cond = original.slice(from, to).replace(/\s+/g, " ").trim();
  // `if (false)` on a condition that is already constant proves nothing.
  if (cond === "false" || cond === "true") continue;
  writeFileSync(TARGET, `${original.slice(0, from)}false${original.slice(to)}`);
  if (!(await build())) { writeFileSync(TARGET, original); unbuildable++; process.stdout.write("x"); continue; }
  mutated++;
  const survived = await suitesPass();
  writeFileSync(TARGET, original);
  if (survived) {
    const line = original.slice(0, from).split("\n").length;
    survivors.push({ line, cond: cond.slice(0, 88) });
  }
  process.stdout.write(survived ? "!" : ".");
}
await build();

console.log(`\n\n  ${mutated} conditions disabled, ${unbuildable} unbuildable, ${survivors.length} survived\n`);
if (survivors.length === 0) console.log("  every conditional guard in worker.js is required by a claim.");
else {
  console.log("  SURVIVORS — disabling these breaks no claim. Read, do not just count:\n");
  for (const s of survivors) console.log(`    src/worker.js:${s.line}\n      if (${s.cond})`);
}
process.exit(0);
