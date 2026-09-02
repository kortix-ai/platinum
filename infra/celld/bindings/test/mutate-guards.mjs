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

const run = promisify(execFile);
const HERE = new URL("..", import.meta.url).pathname;
// r2-logic needs a real S3 and is included only when one is reachable. A suite
// that is not run cannot fail, so every guard it covers would be reported as a
// survivor — a tool that hunts guards which cannot fail must not have that
// defect itself. When S3 is absent the r2.js guards are declared UNAUDITED
// rather than surviving.
const CORE = ["wrangler-logic.mjs", "kv-logic.mjs", "queue-logic.mjs", "cache-logic.mjs", "html-logic.mjs"];
const haveS3 = Boolean(process.env.AWS_SECRET_ACCESS_KEY);
const SUITES = haveS3 ? [...CORE, "r2-logic.mjs"] : CORE;
const UNAUDITED = haveS3 ? [] : ["r2.js", "sigv4.js"];

// Single-line throws only. A multi-line one cannot be removed by deleting a
// line without breaking the parse, and a mutation that fails to compile proves
// nothing — the suites would "fail" for the wrong reason.
const SINGLE_LINE_THROW = /^(\s*)throw new [\s\S]*;\s*$/;

const sources = readdirSync(HERE).filter((f) => f.endsWith(".js") && !UNAUDITED.includes(f));

async function suitesPass() {
  for (const s of SUITES) {
    try { await run(process.execPath, [`test/${s}`], { cwd: HERE, timeout: 120_000 }); }
    catch { return false; }   // a suite failed: the guard is covered
  }
  return true;
}

const survivors = [];
let mutated = 0, skipped = 0;

for (const file of sources) {
  const path = `${HERE}${file}`;
  const original = readFileSync(path, "utf8");
  const lines = original.split("\n");
  for (let i = 0; i < lines.length; i++) {
    if (!SINGLE_LINE_THROW.test(lines[i])) {
      if (/throw new/.test(lines[i])) skipped++;
      continue;
    }
    const copy = [...lines];
    copy[i] = `${/^\s*/.exec(lines[i])[0]}/* guard removed by mutate-guards */;`;
    writeFileSync(path, copy.join("\n"));
    mutated++;
    const survived = await suitesPass();
    writeFileSync(path, original);
    if (survived) survivors.push({ file, line: i + 1, code: lines[i].trim().slice(0, 96) });
    process.stdout.write(survived ? "!" : ".");
  }
}

console.log(`\n\n  ${mutated} guards mutated, ${skipped} skipped (multi-line), ${survivors.length} survived`);
if (UNAUDITED.length) console.log(`  UNAUDITED (no S3 to run their suite): ${UNAUDITED.join(", ")}`);
console.log("");
if (survivors.length === 0) {
  console.log("  every guard is covered by a claim.");
} else {
  console.log("  SURVIVORS — removing these breaks nothing, so they are untested or unreachable:\n");
  for (const s of survivors) console.log(`    ${s.file}:${s.line}\n      ${s.code}`);
}
process.exit(0);
