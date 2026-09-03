// WHICH SUITES ACTUALLY EXERCISE THIS FILE.
//
// Both auditors mutate a source and ask "did any claim notice?". That question
// is only meaningful if the suites they run can reach the mutated file, and
// mutate-conditions got it wrong in the way that matters: its suite list simply
// omitted r2-logic. Every one of r2.js's forty-odd conditions came back a
// survivor, not because they are untested but because nothing that tests them
// was ever run. Forty false findings look exactly like forty real ones.
//
// mutate-guards had already written the rule down — "a tool that hunts guards
// which cannot fail must not have that defect itself" — and then the other
// auditor had the defect. So the mapping is derived rather than typed: follow
// the relative imports out of each suite and see whether the file is reachable.
//
// A file no suite reaches falls back to running everything, which is slower and
// never wrong. Being unable to place a file must not silently mean "audited".
import { readFileSync } from "node:fs";

const HERE = new URL("..", import.meta.url).pathname;

const CORE = ["wrangler-logic.mjs", "kv-logic.mjs", "queue-logic.mjs", "cache-logic.mjs", "html-logic.mjs", "runtime-logic.mjs"];

/**
 * r2-logic needs a real S3. A suite that is not run cannot fail, so its guards
 * would all read as survivors; when there is no S3 the files it covers are
 * declared UNAUDITED instead of being reported as findings.
 */
export const haveS3 = Boolean(process.env.AWS_SECRET_ACCESS_KEY);
export const ALL_SUITES = haveS3 ? [...CORE, "r2-logic.mjs"] : CORE;
export const UNAUDITED = haveS3 ? [] : ["r2.js", "sigv4.js"];

/** Does `suite` reach `sourceFile` through relative imports, at any depth? */
function reaches(suite, sourceFile) {
  const seen = new Set();
  const walk = (file) => {
    if (seen.has(file)) return false;
    seen.add(file);
    let text;
    try { text = readFileSync(file, "utf8"); } catch { return false; }
    // STATIC AND DYNAMIC. Matching only `from "..."` missed
    // `await import("../daemon/server.js")`, which is how three suites reach the
    // tool daemon — so derivation found nothing, a hand-written fallback with
    // two suites in it was used instead, and sixteen of that file's branches
    // were reported as untested when the suites that test them were simply not
    // run. The same shape of wrong answer this map exists to prevent.
    for (const m of text.matchAll(/(?:from\s*|\bimport\s*\(\s*)["'](\.[^"']+)["']/g)) {
      const target = new URL(m[1], `file://${file}`).pathname;
      if (target === sourceFile) return true;
      if (walk(target)) return true;
    }
    return false;
  };
  return walk(`${HERE}test/${suite}`);
}

/** The suites that import `sourceFile`, or all of them when none does. */
export function suitesFor(sourceFile) {
  const hits = ALL_SUITES.filter((s) => reaches(s, sourceFile));
  return hits.length ? hits : ALL_SUITES;
}

/**
 * A mutation so total that the chosen suites MUST notice it.
 *
 * The mapping above is derived, which is better than typed, and still only a
 * claim about what imports what. If it is wrong the auditors report covered
 * code as untested and the output looks exactly the same as a real finding —
 * the failure this file was written for, one level up.
 *
 * So before a file's results are believed, the file is broken completely: a
 * module that throws the moment it loads. If the suites do not fail, nothing
 * that runs them touches this file, and its survivors are noise rather than
 * findings.
 */
export const canary = (src) => `throw new Error("audit canary");\n${src}`;
