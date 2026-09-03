// WHICH GUARDS CANNOT FAIL? — the agent's half.
//
// The bindings package has this audit and its first run found three guards no
// claim covered. Same idea here: every `throw` is a guard, and removing one
// without breaking a suite means it is untested or unreachable.
//
// Only the no-Docker suites are run, and that is a real limit rather than a
// convenience: a guard covered only by e2e.sh or platinum.sh will look like a
// survivor. Those files are listed as UNAUDITED instead of being reported
// wrongly — a tool that hunts guards which cannot fail must not have that
// defect itself, which the bindings version did on its first run.
import { execFile } from "node:child_process";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { promisify } from "node:util";

const run = promisify(execFile);
const HERE = new URL("..", import.meta.url).pathname;

// The fast suites, in rough order of how much they cover.
const SUITES = [
  "cell-logic.mjs", "execenv-logic.mjs", "execenv-platinum.mjs", "ledger-parity.mjs",
  "opid-identity.mjs", "cancel-logic.mjs", "skills-logic.mjs", "archive-logic.mjs",
  "meter-logic.mjs", "daemon-safety.mjs", "model-logic.mjs", "compaction-logic.mjs",
  "platinum-shapes.mjs",
];

// Nothing is excluded any more, and both previous exclusions were wrong.
//
// providers.all.js and providers.slim.js were listed as unreachable, but
// model-logic.mjs imports them and is in the suite list above — they were
// simply not being audited for no reason.
//
// tools.js was listed as "retired but kept for reference" and was imported by
// NOTHING: 130 lines of dead code whose guards no suite could ever reach. An
// exclusion list is where that hides, so the file is deleted rather than
// excused. If a source genuinely cannot be reached by these suites, the honest
// options are to add a suite or to delete it — not to name it here.
const UNAUDITED = [];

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
    if (i < src.length) { spans.push([m.index, i + 1]); re.lastIndex = i; }
  }
  return spans;
}
const sources = readdirSync(`${HERE}src`).filter((f) => f.endsWith(".js") && !UNAUDITED.includes(f));

async function suitesPass() {
  for (const s of SUITES) {
    try { await run(process.execPath, [`test/${s}`], { cwd: HERE, timeout: 180_000 }); }
    catch { return false; }
  }
  return true;
}

const survivors = [];
let mutated = 0;

for (const file of sources) {
  const path = `${HERE}src/${file}`;
  const original = readFileSync(path, "utf8");
  for (const [from, to] of throwSpans(original)) {
    const mutant = `${original.slice(0, from)}/* guard removed by mutate-guards */;${original.slice(to)}`;
    writeFileSync(path, mutant);
    mutated++;
    const survived = await suitesPass();
    writeFileSync(path, original);
    if (survived) {
      const line = original.slice(0, from).split("\n").length;
      survivors.push({ file, line, code: original.slice(from, to).replace(/\s+/g, " ").slice(0, 96) });
    }
    process.stdout.write(survived ? "!" : ".");
  }
}

console.log(`\n\n  ${mutated} guards mutated, ${survivors.length} survived`);
console.log(`  UNAUDITED (no fast suite reaches them): ${UNAUDITED.join(", ")}\n`);
if (survivors.length === 0) console.log("  every guard a fast suite can reach is covered by a claim.");
else {
  console.log("  SURVIVORS — removing these breaks nothing, so they are untested or unreachable:\n");
  for (const s of survivors) console.log(`    src/${s.file}:${s.line}\n      ${s.code}`);
}
process.exit(0);
