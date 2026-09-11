// THE MUTATION CLASS BOTH OTHER AUDITORS ARE BLIND TO.
//
// mutate-guards.mjs audits `throw`. mutate-conditions.mjs audits `if`. Neither
// can see a BOUNDARY: turning `>=` into `>` removes no guard, deletes no throw
// and changes no branch structure, so both auditors report a clean file while
// the code is off by one. That is the classic off-by-one, and nothing here had
// ever tested for it.
//
// The mutation is deliberately narrow — a boundary SHIFT, not a negation:
//
//   >= -> >     <= -> <     > -> >=     < -> <=
//
// Negating a comparison usually breaks something loudly and proves little.
// Shifting it by one element is what real code gets wrong, and what a claim
// written against a happy-path value cannot notice.
//
// Comments and string literals are masked: html-tokenizer.js is full of `<` in
// prose and in the character classes it scans for, and rewriting those is not a
// mutation of anything.
//
// A survivor is a boundary no claim pins. Some are genuinely equivalent — a
// loop bound that cannot reach its edge — and those carry an AUDIT-EQUIVALENT
// note, read the same way mutate-conditions.mjs reads it.
import { execFile } from "node:child_process";
import { readFileSync, writeFileSync, readdirSync } from "node:fs";
import { promisify } from "node:util";
import { literalMask } from "../../tools/js-mask.mjs";
import { UNAUDITED, canary, suitesFor } from "./suite-map.mjs";

const run = promisify(execFile);
const HERE = new URL("..", import.meta.url).pathname;

const ONLY = process.argv.slice(2).filter((a) => !a.startsWith("-")).join(" ").toLowerCase();
const TARGETS = readdirSync(HERE)
  .filter((f) => f.endsWith(".js") && !UNAUDITED.includes(f))
  .filter((f) => !ONLY || f.toLowerCase().includes(ONLY))
  .map((f) => `${HERE}${f}`);
if (ONLY && TARGETS.length === 0) { console.error(`no source matches ${JSON.stringify(ONLY)}`); process.exit(2); }

const SHIFT = { ">=": ">", "<=": "<", ">": ">=", "<": "<=" };

/** Every relational operator outside a comment or a string, longest match first. */
function boundarySpans(src) {
  // literalMask, not commentMask: the scanner here first tracked quotes itself
  // and desynchronised on html-selector.js's attribute regex — which holds both
  // a " and a ' — so everything after line 33 read as "inside a string" and the
  // file reported ONE boundary out of fourteen, the one inside that regex.
  const skip = literalMask(src);
  const spans = [];
  for (let i = 0; i < src.length; i++) {
    const c = src[i], prev = src[i - 1];
    if (skip[i]) continue;
    if (c !== "<" && c !== ">") continue;
    // Not a comparison: => arrow, <<, >>, and the = of ==/=== handled by length.
    if (prev === "=" || prev === "<" || prev === ">" || prev === "!") continue;
    if (src[i + 1] === "<" || src[i + 1] === ">") { i++; continue; }
    const two = src.slice(i, i + 2);
    if (two === "<=" || two === ">=") { spans.push([i, i + 2, two]); i++; }
    else spans.push([i, i + 1, c]);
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

async function canaryFails(target, original, suites) {
  writeFileSync(target, canary(original));
  const noticed = !(await suitesPass(suites));
  writeFileSync(target, original);
  return noticed;
}

const survivors = [], explained = [], unverified = [];
let mutated = 0;

for (const TARGET of TARGETS) {
  const original = readFileSync(TARGET, "utf8");
  const suites = suitesFor(TARGET);
  if (!(await canaryFails(TARGET, original, suites))) {
    unverified.push({ file: TARGET.split("/").pop(), suites });
    process.stdout.write("?");
    continue;
  }
  for (const [from, to, op] of boundarySpans(original)) {
    writeFileSync(TARGET, original.slice(0, from) + SHIFT[op] + original.slice(to));
    mutated++;
    const survived = await suitesPass(suites);
    writeFileSync(TARGET, original);
    if (survived) {
      const line = original.slice(0, from).split("\n").length;
      const before = original.slice(0, from).split("\n").slice(-5).join("\n");
      const m = /AUDIT-EQUIVALENT:\s*(\S.*)/.exec(before);
      const ctx = original.slice(0, to).split("\n").pop().trim().slice(-70);
      const entry = { file: TARGET.split("/").pop(), line, op, shift: SHIFT[op], ctx };
      if (m) explained.push({ ...entry, why: m[1].trim() });
      else survivors.push(entry);
    }
    process.stdout.write(survived ? "!" : ".");
  }
}

console.log(`\n\n  ${mutated} boundaries shifted, ${survivors.length} survived\n`);
if (unverified.length) {
  console.log("  NOT AUDITED — the canary did not fail these suites, so a survivor here would");
  console.log("  mean 'nothing ran' rather than 'nothing depends on it':\n");
  for (const u of unverified) console.log(`    ${u.file}  (${u.suites.join(", ") || "no suite"})`);
  console.log("");
}
if (survivors.length === 0) {
  console.log("  every boundary in the bindings is pinned by a claim, or explained below.");
} else {
  console.log("  UNPINNED BOUNDARIES — no claim fails when these move by one:\n");
  for (const s of survivors) console.log(`    ${s.file}:${s.line}  ${s.op} -> ${s.shift}\n      ${s.ctx}`);
}
if (explained.length) {
  console.log(`\n  EQUIVALENT BY CONSTRUCTION (${explained.length}) — no claim can fail on these, and here is why:\n`);
  for (const e of explained) console.log(`    ${e.file}:${e.line}  ${e.op} -> ${e.shift}\n      ${e.why}`);
}
process.exit(survivors.length ? 1 : 0);
