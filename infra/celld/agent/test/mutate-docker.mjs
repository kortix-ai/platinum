#!/usr/bin/env node
// DO THE DOCKER SUITES ACTUALLY PROVE WHAT THEY SAY?
//
// mutate-conditions and mutate-guards cannot run e2e, streaming, crash,
// platinum or eviction — they need a live container and a bucket, and one
// mutation per condition would take a day. Their own footer says so, which
// leaves the question open rather than answered: those five suites make the
// claims that matter most, and nothing checked that any of them could fail.
//
// Checking it by hand found three that could not:
//
//   streaming grepped the WHOLE container log for a constant string, and `up`
//     keeps the node alive between suites — one successful run satisfied it
//     forever
//   eviction identified "the cell I just made" with `tail -1` over that same
//     shared log, and measured a stranger's cell
//   crash compared a run counter that lives in the daemon it SIGKILLs, so both
//     readings were 0 and `0 = 0` passed whatever the code did
//
// So the check is written down. Each entry breaks the code one headline claim
// is about and asserts the suite NOTICES. It is slow — a build, a deploy and a
// full suite per entry — so it is not in all.sh; run it when the Docker suites
// change, or when a claim starts looking too comfortable.
//
// Verdicts come from tools/mutant.mjs, because the four times I classified a
// mutation by hand in a shell wrapper, I got it wrong four times.
//
// ONE ENTRY WAS REMOVED RATHER THAN LEFT FLAKY. The daemon's ledger replay used
// to be checked here through crash.sh, and it reported NOT PROVEN about half the
// time: that branch is only reached when the SIGKILL lands after the command
// finished, and the suite deliberately does not control that race.
//
// The branch is not uncovered. Measured, twice: removing it fails
// daemon-persist, daemon-safety and ledger-parity, all deterministically. So
// what the entry added was a NOT PROVEN section that is usually noise — and a
// report with standing noise in it is one people stop reading, which is the
// same failure as a guard that fires when nothing is wrong.
//
// What belongs here is a claim whose ONLY proof is the Docker suite.
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { verdict } from "../../tools/mutant.mjs";

const run = promisify(execFile);
const HERE = new URL("..", import.meta.url).pathname;
const CELLD = new URL("../..", import.meta.url).pathname;

/** One headline claim per entry, and the smallest change that should break it. */
const CHECKS = [
  { claim: "the transcript is user,assistant,toolResult,assistant", suite: "e2e.sh",
    file: "src/worker.js",
    from: 'for (const r of event.toolResults ?? []) this.saveMessage("toolResult", r);', to: ";" },
  { claim: "the assistant message reaches the transcript", suite: "e2e.sh",
    file: "src/worker.js",
    from: "if (event.message) this.saveMessage(\"assistant\", event.message);", to: ";" },
  { claim: "every tool call is in the op ledger", suite: "e2e.sh",
    file: "src/pitools.js",
    from: "        log.begin(toolCallId, tool.name, detailOf(tool.name, input));", to: "        ;" },
  { claim: "concurrent prompts do not interleave", suite: "e2e.sh",
    file: "src/worker.js",
    from: "          AND NOT EXISTS (SELECT 1 FROM turns WHERE status='running')", to: "" },
  { claim: "one session's events do not reach another's watcher", suite: "streaming.sh",
    file: "src/worker.js",
    from: 'const name = url.searchParams.get("c") ?? "default";', to: 'const name = "default";' },
  { claim: "a scope refusal is an error, not an empty success", suite: "platinum.sh",
    file: "src/execenv.platinum.js",
    from: "if (r.status !== 200) return { ok: false, status: r.status, error: r.json?.error ?? `exec ${r.status}`, code: r.json?.code };",
    to: 'if (r.status !== 200) return { ok: true, stdout: "", stderr: "", exitCode: 0 };' },
  { claim: "requests are metered", suite: "eviction.sh",
    file: "src/worker.js",
    from: '    if (!UNBILLED_PATHS.has(url.pathname)) this.meter("requests");', to: "    ;" },
  { claim: "the meter is in SQLite, so it survives object storage", suite: "eviction.sh",
    file: "src/worker.js",
    from: '      "INSERT INTO meter(k, n) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET n = n + ?",',
    to: '      "SELECT ? AS k, ? AS n, ? AS m",' },
];

/**
 * Prune the cells this run creates.
 *
 * Nine entries, each a full e2e or eviction run, each making its own cells and
 * leaving them. The bindings version of this file has to reset its store for
 * CORRECTNESS — its fixture uses a fixed name, and a mutant poisoned it. Here
 * every suite names its cell with $$ or $RANDOM, so nothing is poisoned and the
 * cost is only growth: measured 48 MiB and 37,723 objects of test residue on
 * this machine before the first prune.
 *
 * Deployments are untouched. They are what a node loads at startup.
 */
const prune = async () => { await run(process.execPath, [`${HERE}clean-store.mjs`], { cwd: HERE }).catch(() => {}); };

const bad = [];
for (const c of CHECKS) {
  process.stdout.write(`  ${c.claim.padEnd(58)} `);
  let out = "", code = 0;
  try {
    const r = await run(process.execPath, [
      `${CELLD}tools/mutate.mjs`, "--file", `${HERE}${c.file}`, "--from", c.from, "--to", c.to,
      "--build", "npm run --silent build", "--", "sh", "-c", `cd ${HERE} && ./test/${c.suite}`,
    ], { cwd: HERE, maxBuffer: 64 * 1024 * 1024, timeout: 900_000 });
    out = `${r.stdout ?? ""}${r.stderr ?? ""}`;
  } catch (e) {
    out = `${e.stdout ?? ""}${e.stderr ?? ""}`;
    code = typeof e.code === "number" ? e.code : 1;
  }
  const v = verdict({ code, output: out });
  console.log(`${v.outcome.toUpperCase().padEnd(9)} ${c.suite}`);
  if (v.outcome !== "caught") bad.push({ ...c, v });
}

await prune();

console.log("");
if (bad.length === 0) {
  console.log(`  every one of the ${CHECKS.length} headline claims noticed its mutation.`);
} else {
  console.log("  NOT PROVEN — these claims did not notice the code they are about changing:\n");
  for (const b of bad) {
    console.log(`    ${b.suite}: ${b.claim}\n      ${b.v.outcome}: ${b.v.detail}`);
  }
}
process.exit(bad.length ? 1 : 0);
