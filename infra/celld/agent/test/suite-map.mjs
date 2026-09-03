// WHICH SUITES ACTUALLY EXERCISE WHICH SOURCE — AND A CHECK THAT THEY DO.
//
// Both auditors mutate a file and ask "did any claim notice?". The question is
// only meaningful if the suites they run can reach the file, and a map that is
// wrong about that manufactures findings: it reports covered code as untested,
// which sends someone to write claims for guards that already have them.
//
// This has gone wrong twice in this repo. A hand-written map here mapped
// execenv.js to three suites and left out cancel-logic, which is the only suite
// that drives its abort branches. The bindings auditor simply omitted r2-logic
// and reported forty of r2.js's conditions as survivors.
//
// So the mapping is DERIVED — follow the relative imports out of each suite —
// and where derivation cannot work it is declared AND VERIFIED.
//
// Derivation cannot work for two files: daemon/server.js and celldctl.mjs are
// exercised by SPAWNING them, not importing them, so no import graph reaches
// them from any suite. Falling back to "run everything" would be correct and
// far too slow. Declaring their suites brings back exactly the hazard above —
// unless the declaration is checked, which is what canaryFor is for.
import { readFileSync } from "node:fs";

const HERE = new URL("..", import.meta.url).pathname;

/** Every node suite test/all.sh runs. The shell suites need a live container. */
export const ALL_SUITES = [
  "platinum-shapes.mjs", "compaction-logic.mjs", "daemon-safety.mjs", "cell-logic.mjs",
  "atob-shim.mjs", "model-logic.mjs", "celldctl-logic.mjs", "deploy-contract.mjs",
  "build-and-model.mjs", "execenv-logic.mjs", "daemon-persist.mjs", "opid-identity.mjs",
  "cancel-logic.mjs", "skills-logic.mjs", "ledger-parity.mjs", "archive-logic.mjs",
  "meter-logic.mjs", "execenv-platinum.mjs",
];

/** cell-logic needs node's SQLite; the rest run plain. */
export const nodeArgsFor = (suite) => (suite === "cell-logic.mjs" ? ["--experimental-sqlite"] : []);

/**
 * Files reached by being RUN, not imported, with the suites that run them.
 * Hand-written, and therefore verified by a canary before it is believed.
 */
const DECLARED = {
  "daemon/server.js": ["daemon-safety.mjs", "daemon-persist.mjs"],
  "celldctl.mjs": ["celldctl-logic.mjs", "deploy-contract.mjs", "build-and-model.mjs"],
};

/** Does `suite` reach `sourceFile` through relative imports, at any depth? */
function reaches(suite, sourceFile) {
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
}

/** The suites that exercise `sourceFile`: derived, then declared, then all. */
export function suitesFor(sourceFile) {
  const derived = ALL_SUITES.filter((s) => reaches(s, sourceFile));
  if (derived.length) return derived;
  const rel = sourceFile.startsWith(HERE) ? sourceFile.slice(HERE.length) : sourceFile;
  return DECLARED[rel] ?? ALL_SUITES;
}

/** True when the mapping for this file was declared rather than derived. */
export const wasDeclared = (sourceFile) => {
  const rel = sourceFile.startsWith(HERE) ? sourceFile.slice(HERE.length) : sourceFile;
  return !ALL_SUITES.some((s) => reaches(s, sourceFile)) && rel in DECLARED;
};

/**
 * A mutation so total that the chosen suites MUST notice it.
 *
 * If they do not, the mapping is wrong and every survivor this file produces is
 * noise. Prepending a throw at module scope breaks the file for an importer and
 * for a spawned process alike, so the same canary works for both kinds of
 * mapping — which is the point: the declared ones get the same check as the
 * derived ones rather than being taken on trust.
 */
export const canary = (src) => `throw new Error("audit canary");\n${src}`;
