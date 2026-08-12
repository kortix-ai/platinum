#!/usr/bin/env bun
// Lane-parameterized orchestrator for the verify/ corpus with machine-readable
// results. First runner version — the continual harness is expected to refine
// the suite map and the per-script lane wiring as it learns which scripts
// still assume a hardcoded environment (those are marked needs-lane-param and
// SKIPPED, never silently run against the wrong lane).
//
//   bun agent1/run-verify.ts --lane agent1 --suite smoke
//   bun agent1/run-verify.ts --lane agent1 --suite stress --repeat 5 --json out.json
//
// Exit code: 0 = every script passed in every repeat, 1 = failures, 2 = usage/
// guardrail refusal. JSON always lands in reports/agent1/verify/.

import { mkdirSync, writeFileSync, existsSync, rmSync } from "node:fs";
import { join } from "node:path";

const ROOT = new URL("..", import.meta.url).pathname.replace(/\/$/, "");

// ── Lanes ────────────────────────────────────────────────────────────────────
// The agent1 harness holds credentials for agent1 ONLY. Other lanes are
// listed so a human operator can use this runner too; the guardrail below
// still health-probes the exact expected host before anything runs.
type Lane = { api: string; cpSsh: string; hostSsh?: string; dbName?: string; sbxDomain: string; e2bDomain?: string };
const LANES: Record<string, Lane> = {
  agent1: { api: "https://agent1-api.platinum.dev", cpSsh: "agent1-cp", hostSsh: "agent1-host", dbName: "platinum_agent1", sbxDomain: "sbx-agent1.platinum.dev", e2bDomain: "sbx-agent1.platinum.dev" },
  dev: { api: "https://api-dev.platinum.dev", cpSsh: "dev-cp", sbxDomain: "sbx-dev.platinum.dev" },
  staging: { api: "https://api-staging.platinum.dev", cpSsh: "staging-cp", sbxDomain: "sbx-staging.platinum.dev" },
};

// ── Suites ───────────────────────────────────────────────────────────────────
type Script = {
  path: string; // repo-relative
  destructive?: boolean;
  // Known to hardcode prod hosts/ids (see .kortix/opencode/skills/platinum-verify).
  // Ported scripts drop this flag — porting one is a standing objective.
  needsLaneParam?: boolean;
  timeoutMin?: number;
};
const SUITES: Record<string, Script[]> = {
  smoke: [{ path: "verify/e2e-30.sh", timeoutMin: 15 }],
  deep: [{ path: "verify/e2e-deep.sh", timeoutMin: 45 }],
  stressIsolation: [{ path: "verify/stress-and-isolation.sh", destructive: true, timeoutMin: 30 }],
  casStress: [{ path: "verify/cas-stress.sh", destructive: true, timeoutMin: 60 }],
  stress: [
    { path: "verify/stress-and-isolation.sh", destructive: true, timeoutMin: 60 },
    { path: "verify/cas-stress.sh", destructive: true, timeoutMin: 60 },
  ],
  perf: [
    { path: "verify/perf-prod.sh", timeoutMin: 30 },
  ],
  scale: [
    { path: "verify/perf-saturate.sh", destructive: true, timeoutMin: 90 },
    { path: "verify/perf-overcommit.sh", destructive: true, timeoutMin: 60 },
    { path: "verify/perf-fairness.sh", destructive: true, timeoutMin: 60 },
  ],
  compat: [{ path: "verify/compat/run.sh", timeoutMin: 45 }],
  adversarial: [
    { path: "verify/qa-adversarial.sh", timeoutMin: 45 },
    { path: "verify/qa-adversarial-round2.sh", timeoutMin: 45 },
  ],
  stability: [{ path: "verify/stability-e2e.sh", timeoutMin: 90 }],
  parity: [{ path: "verify/sdk-parity.sh", timeoutMin: 30 }],
  filesStreaming: [{ path: "verify/files-streaming-e2e.sh", timeoutMin: 10 }],
  autoLifecycle: [{ path: "verify/auto-lifecycle-e2e.sh", destructive: true, timeoutMin: 10 }],
  lifecycleResize: [{ path: "verify/lifecycle-resize-e2e.sh", destructive: true, timeoutMin: 20 }],
  cloneSnapshot: [{ path: "verify/clone-snapshot-e2e.sh", destructive: true, timeoutMin: 20 }],
  webhookRetry: [{ path: "verify/webhook-retry-e2e.sh", destructive: true, timeoutMin: 10 }],
  rateLimits: [{ path: "verify/rate-limit-e2e.sh", destructive: true, timeoutMin: 10 }],
};

// ── Args ─────────────────────────────────────────────────────────────────────
const args = process.argv.slice(2);
const opt = (name: string): string | undefined => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
};
const laneName = opt("lane");
const suiteName = opt("suite");
const repeat = Math.max(1, Number(opt("repeat") ?? 1) || 1);
const jsonOut = opt("json");

const usage = () => {
  console.error(`usage: bun agent1/run-verify.ts --lane <${Object.keys(LANES).join("|")}> --suite <${Object.keys(SUITES).join("|")}> [--repeat N] [--json out.json]`);
  process.exit(2);
};
if (!laneName || !suiteName) usage();
const lane = LANES[laneName!];
const suite = SUITES[suiteName!];
if (!lane || !suite) usage();

// ── Guardrails ───────────────────────────────────────────────────────────────
// 1. The lane must be reachable and be exactly who we think it is.
const health = await fetch(`${lane.api}/health`, { signal: AbortSignal.timeout(10_000) }).catch(() => null);
if (!health || !health.ok) {
  console.error(`refusing: ${lane.api}/health is not answering — wrong lane, dead lane, or no route from here`);
  process.exit(2);
}
// 2. One suite at a time per checkout: destructive suites racing each other
// produce phantom "failures" that poison the flake table.
const reportsDir = join(ROOT, "reports", "agent1");
const lockPath = join(reportsDir, ".verify.lock");
mkdirSync(join(reportsDir, "verify"), { recursive: true });
if (existsSync(lockPath)) {
  console.error(`refusing: ${lockPath} exists — another suite is running (or crashed; remove the lock if you are sure)`);
  process.exit(2);
}
writeFileSync(lockPath, JSON.stringify({ pid: process.pid, suite: suiteName, started: new Date().toISOString() }));
const releaseLock = () => { try { rmSync(lockPath); } catch {} };
process.on("exit", releaseLock);
process.on("SIGINT", () => { releaseLock(); process.exit(130); });
process.on("SIGTERM", () => { releaseLock(); process.exit(143); });

// ── Run ──────────────────────────────────────────────────────────────────────
// Export the union of env names the corpus reads; scripts ignore what they
// don't use. PT_VERIFY_LANE lets ported scripts assert they were given a lane.
const laneEnv = {
  ...process.env,
  PT_VERIFY_LANE: laneName!,
  PT_API: lane.api,
  API: lane.api,
  PT_API_URL: lane.api,
  PT_CP_SSH: lane.cpSsh,
  CP_SSH: lane.cpSsh,
  PT_HOST_SSH: lane.hostSsh,
  PT_DB_NAME: lane.dbName ?? process.env.PT_DB_NAME,
  PT_SBX_DOMAIN: lane.sbxDomain,
  E2B_DOMAIN: lane.e2bDomain ?? process.env.E2B_DOMAIN,
  // The runner's documented token is enough for every lane-aware suite. Keep
  // accepting the older PT_ADMIN_TOK spelling inside scripts during migration.
  PT_ADMIN_TOK: process.env.PT_ADMIN_TOK ?? process.env.PT_TOKEN,
  ADMIN_TOKEN: process.env.ADMIN_TOKEN ?? process.env.PT_ADMIN_TOK ?? process.env.PT_TOKEN,
};

type Result = {
  script: string;
  run: number;
  status: "pass" | "fail" | "skipped-needs-lane-param" | "timeout";
  exitCode: number | null;
  durationSec: number;
  tally: { pass?: number; fail?: number } | null;
  logTail: string[];
};
const results: Result[] = [];

const parseTally = (out: string) => {
  // The corpus prints tallies in a few shapes ("PASS: 28  FAIL: 2",
  // "28 passed, 2 failed", "✓ 28 ✗ 2"). Best-effort; null when unparseable.
  const m =
    out.match(/PASS(?:ED)?[:\s]+(\d+)[\s\S]*?FAIL(?:ED)?[:\s]+(\d+)/i) ??
    out.match(/(\d+)\s+passed[\s\S]*?(\d+)\s+failed/i);
  return m ? { pass: Number(m[1]), fail: Number(m[2]) } : null;
};

const sanitizeLog = (out: string) => out
  // Preview URLs are bearer capabilities until their short TTL expires. Raw
  // evidence keeps the route and assertion result, never the credential.
  .replace(/([?&]t=)[^\s"']+/g, "$1[REDACTED]")
  .replace(/("token"\s*:\s*")[^"]+("?)/g, "$1[REDACTED]$2");

for (let run = 1; run <= repeat; run++) {
  for (const s of suite!) {
    if (s.needsLaneParam) {
      results.push({ script: s.path, run, status: "skipped-needs-lane-param", exitCode: null, durationSec: 0, tally: null, logTail: [] });
      continue;
    }
    const started = Date.now();
    console.log(`▶ [${run}/${repeat}] ${s.path} → ${laneName}`);
    const proc = Bun.spawn(["bash", join(ROOT, s.path)], {
      cwd: ROOT,
      env: laneEnv,
      stdout: "pipe",
      stderr: "pipe",
    });
    const timeoutMs = (s.timeoutMin ?? 30) * 60_000;
    const timer = setTimeout(() => proc.kill("SIGKILL"), timeoutMs);
    const [out, err] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
    const exitCode = await proc.exited;
    clearTimeout(timer);
    const durationSec = Math.round((Date.now() - started) / 1000);
    const combined = out + "\n" + err;
    const retainedLog = sanitizeLog(combined);
    const timedOut = durationSec >= timeoutMs / 1000 - 1 && exitCode !== 0;
    results.push({
      script: s.path,
      run,
      status: timedOut ? "timeout" : exitCode === 0 ? "pass" : "fail",
      exitCode,
      durationSec,
      tally: parseTally(combined),
      // Deep suites often print a long bounded cleanup after their summary.
      // Retain enough output that the actual failing assertions survive in the
      // report instead of leaving only cleanup ids and a final curl warning.
      logTail: retainedLog.trimEnd().split("\n").slice(-120),
    });
    console.log(`  ${exitCode === 0 ? "✓" : "✗"} exit ${exitCode} in ${durationSec}s`);
  }
}

// ── Flake table ──────────────────────────────────────────────────────────────
// A script whose verdict differs across identical runs is a flake — that is a
// finding, not noise. The harness treats every entry here as work.
const flakes: Record<string, string[]> = {};
if (repeat > 1) {
  for (const s of suite!) {
    const verdicts = results.filter((r) => r.script === s.path).map((r) => r.status);
    if (new Set(verdicts).size > 1) flakes[s.path] = verdicts;
  }
}

const summary = {
  lane: laneName,
  suite: suiteName,
  repeat,
  startedAt: new Date(Date.now() - results.reduce((a, r) => a + r.durationSec * 1000, 0)).toISOString(),
  finishedAt: new Date().toISOString(),
  pass: results.filter((r) => r.status === "pass").length,
  fail: results.filter((r) => r.status === "fail" || r.status === "timeout").length,
  skipped: results.filter((r) => r.status === "skipped-needs-lane-param").length,
  flakes,
  results,
};

const stamp = new Date().toISOString().replace(/[:.]/g, "-");
const outPath = jsonOut ?? join(reportsDir, "verify", `${stamp}-${suiteName}.json`);
writeFileSync(outPath, JSON.stringify(summary, null, 2));
console.log(`\n${summary.pass} pass, ${summary.fail} fail, ${summary.skipped} skipped` +
  (Object.keys(flakes).length ? `, FLAKY: ${Object.keys(flakes).join(", ")}` : "") +
  `\nresults → ${outPath}`);
process.exit(summary.fail === 0 && Object.keys(flakes).length === 0 ? 0 : 1);
