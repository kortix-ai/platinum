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

// Sources whose guards these suites cannot reach. Named rather than silently
// mis-reported: providers.* are bundle manifests exercised by build-and-model,
// and tools.js is the retired hand-rolled tool set kept for reference.
const UNAUDITED = ["providers.all.js", "providers.slim.js", "tools.js"];

const SINGLE_LINE_THROW = /^(\s*)throw new [\s\S]*;\s*$/;
const sources = readdirSync(`${HERE}src`).filter((f) => f.endsWith(".js") && !UNAUDITED.includes(f));

async function suitesPass() {
  for (const s of SUITES) {
    try { await run(process.execPath, [`test/${s}`], { cwd: HERE, timeout: 180_000 }); }
    catch { return false; }
  }
  return true;
}

const survivors = [];
let mutated = 0, skipped = 0;

for (const file of sources) {
  const path = `${HERE}src/${file}`;
  const original = readFileSync(path, "utf8");
  const lines = original.split("\n");
  for (let i = 0; i < lines.length; i++) {
    if (!SINGLE_LINE_THROW.test(lines[i])) { if (/throw new/.test(lines[i])) skipped++; continue; }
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
console.log(`  UNAUDITED (no fast suite reaches them): ${UNAUDITED.join(", ")}\n`);
if (survivors.length === 0) console.log("  every guard a fast suite can reach is covered by a claim.");
else {
  console.log("  SURVIVORS — removing these breaks nothing, so they are untested or unreachable:\n");
  for (const s of survivors) console.log(`    src/${s.file}:${s.line}\n      ${s.code}`);
}
process.exit(0);
