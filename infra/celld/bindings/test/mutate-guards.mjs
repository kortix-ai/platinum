// WHICH GUARDS CANNOT FAIL?
//
// Three times now a claim written to catch drift turned out to be unable to
// fail: a KV durability claim that wrote and read in one request, a parser that
// matched `statFile` and so also matched `statFileV2`, a result-size branch no
// tool could reach. Each was found by hand-mutating one thing and noticing the
// suites stayed green. This does that systematically.
//
// Every `throw` in this package is a guard. Removing one and finding the suites
// still pass means one of two things, and both are worth knowing:
//   the guard is untested — a claim is missing
//   the guard is unreachable — the code is dead, or the limit is theoretical
//
// It reports survivors and says nothing about how to fix them; that judgement
// is the point of reading the list.
import { execFile } from "node:child_process";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { promisify } from "node:util";
import { commentMask } from "../../tools/js-mask.mjs";

const run = promisify(execFile);
const HERE = new URL("..", import.meta.url).pathname;
// r2-logic needs a real S3 and is included only when one is reachable. A suite
// that is not run cannot fail, so every guard it covers would be reported as a
// survivor — a tool that hunts guards which cannot fail must not have that
// defect itself. When S3 is absent the r2.js guards are declared UNAUDITED
// rather than surviving.
// The mapping lives in suite-map.mjs, shared with mutate-conditions, which had
// this defect rather than this comment.
import { UNAUDITED, canary, suitesFor } from "./suite-map.mjs";

// Single-line throws only. A multi-line one cannot be removed by deleting a
// line without breaking the parse, and a mutation that fails to compile proves
// nothing — the suites would "fail" for the wrong reason.
// SPANS, NOT LINES.
//
// The first version only mutated `throw new ...;` that fitted on one line,
// which was 3 of 9 guards here and 11 of 44 in the bindings — and it still
// printed "every guard is covered by a claim". An audit that silently skips
// two thirds of what it audits has the defect it exists to find.
//
// A throw is now located by scanning from `throw new` to the semicolon that
// closes it at bracket depth zero, and the whole span is replaced. Strings and
// template literals are tracked so a `;` or a bracket inside a message does not
// end the statement early.
function throwSpans(src) {
  const spans = [];
  // A `throw` written inside a comment is prose, not a guard — see js-mask.mjs.
  const comment = commentMask(src);
  const re = /\bthrow new\b/g;
  let m;
  while ((m = re.exec(src))) {
    let i = m.index, depth = 0, quote = null;
    for (; i < src.length; i++) {
      const c = src[i], prev = src[i - 1];
      if (quote) { if (c === quote && prev !== "\\") quote = null; continue; }
      if (c === '"' || c === "'" || c === "`") { quote = c; continue; }
      if (c === "(" || c === "[" || c === "{") depth++;
      else if (c === ")" || c === "]" || c === "}") depth--;
      else if (c === ";" && depth === 0) break;
    }
    if (i < src.length) {
      if (!comment[m.index]) spans.push([m.index, i + 1]);
      re.lastIndex = i;
    }
  }
  return spans;
}

const sources = readdirSync(HERE).filter((f) => f.endsWith(".js") && !UNAUDITED.includes(f));

async function suitesPass(SUITES) {
  for (const s of SUITES) {
    try { await run(process.execPath, [`test/${s}`], { cwd: HERE, timeout: 120_000 }); }
    catch { return false; }   // a suite failed: the guard is covered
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

const unverified = [];
const survivors = [];
let mutated = 0;

for (const file of sources) {
  const path = `${HERE}${file}`;
  const original = readFileSync(path, "utf8");
  const suites = suitesFor(path);
  if (throwSpans(original).length && !(await canaryFails(path, original, suites))) {
    unverified.push({ file, suites });
    process.stdout.write("?");
    continue;
  }
  for (const [from, to] of throwSpans(original)) {
    const mutant = `${original.slice(0, from)}/* guard removed by mutate-guards */;${original.slice(to)}`;
    writeFileSync(path, mutant);
    mutated++;
    const survived = await suitesPass(suites);
    writeFileSync(path, original);
    if (survived) {
      const line = original.slice(0, from).split("\n").length;
      survivors.push({ file, line, code: original.slice(from, to).replace(/\s+/g, " ").slice(0, 96) });
    }
    process.stdout.write(survived ? "!" : ".");
  }
}

console.log(`\n\n  ${mutated} guards mutated, ${survivors.length} survived`);
if (UNAUDITED.length) console.log(`  UNAUDITED (no S3 to run their suite): ${UNAUDITED.join(", ")}`);
console.log("");
if (survivors.length === 0) {
  console.log("  every guard is covered by a claim.");
} else {
  console.log("  SURVIVORS — removing these breaks nothing, so they are untested or unreachable:\n");
  for (const s of survivors) console.log(`    ${s.file}:${s.line}\n      ${s.code}`);
}
process.exit(0);
