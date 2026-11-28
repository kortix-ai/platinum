import { describe, test, expect } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { reportFatal, enterPhase, resetPhases, phaseSummary, runPhase, RUN_DEADLINE_MS, CHECK_BUDGET_MS, type FatalDeps } from './alert-cron';
import { IGNORED_ERROR_MESSAGES, unfiltered } from '../src/observability';

// Prod us-east 2026-11-23: platinum-alert-cron "entered failed state" on boring-tesla
// about 2,000 times in Better Stack. onfailure-alert.sh says only that the unit failed,
// so the cause was readable nowhere but the CP's own journal. These pin the other half:
// every way a run can fail now reaches Better Stack with its phase and its cause.

const API = join(import.meta.dir, '..');

function fakeDeps(over: Partial<FatalDeps> = {}) {
  const captured: { message: string; level: string; context?: Record<string, unknown> }[] = [];
  let flushed = 0;
  const deps: FatalDeps = {
    enabled: () => true,
    capture: (message, level, context) => { captured.push({ message, level, context }); },
    flush: async () => { flushed++; },
    host: () => 'boring-tesla',
    ...over,
  };
  return { deps, captured, flushed: () => flushed };
}

describe('reportFatal', () => {
  test('the message names the phase and the cause; the context carries the full error', async () => {
    enterPhase('checks');
    const { deps, captured, flushed } = fakeDeps();
    const err = new Error('relation "runner_jobs" does not exist\n    at gather (alert-cron.ts:1)');
    const msg = await reportFatal('crashed', err, deps);
    expect(msg).toBe('platinum-alert-cron crashed in phase checks: relation "runner_jobs" does not exist');
    expect(captured).toHaveLength(1);
    expect(captured[0].level).toBe('error');
    expect(captured[0].message).toBe(msg);
    expect(captured[0].context?.host).toBe('boring-tesla');
    expect(captured[0].context?.phase).toBe('checks');
    expect(String(captured[0].context?.error)).toContain('runner_jobs');
    expect(String(captured[0].context?.stack)).toContain('Error: relation');
    expect(flushed(), 'flushed before the process exits').toBe(1);
  });

  test('a transport error still arrives: the Sentry noise filter cannot match the message', async () => {
    const { deps, captured } = fakeDeps();
    for (const token of IGNORED_ERROR_MESSAGES) {
      captured.length = 0;
      await reportFatal('crashed', new Error(`connect ${token} 10.0.0.5:5432`), deps);
      const m = captured[0].message;
      for (const t of IGNORED_ERROR_MESSAGES) expect(m.includes(t), `"${m}" would be dropped by '${t}'`).toBe(false);
      expect(m.toLowerCase()).toContain(token.toLowerCase().replace(/ /g, '-'));
    }
  });

  test('no DSN: journal only, nothing captured, no throw', async () => {
    const { deps, captured } = fakeDeps({ enabled: () => false });
    const msg = await reportFatal('overran its 100 s deadline', undefined, deps);
    expect(msg).toMatch(/^platinum-alert-cron overran its 100 s deadline in phase \S+$/);
    expect(captured).toHaveLength(0);
  });

  test('a failing capture or flush never throws out of the report', async () => {
    const { deps } = fakeDeps({ capture: () => { throw new Error('sdk down'); }, flush: async () => { throw new Error('x'); } });
    await expect(reportFatal('crashed', new Error('boom'), deps)).resolves.toContain('boom');
  });
});

describe('phases', () => {
  test('time accumulates per phase and the summary lists the slowest first', () => {
    const t = 1_000_000;
    resetPhases(t);
    enterPhase('probe', t);
    enterPhase('checks', t + 2_000);
    enterPhase('deliver', t + 41_000);
    const s = phaseSummary(t + 41_500);
    expect(runPhase.name).toBe('deliver');
    expect(s).toMatch(/^\d+\.\d s \(/);
    expect(s.startsWith('41.5 s ('), s).toBe(true);
    expect(s.indexOf('checks=39.0s')).toBeGreaterThan(-1);
    expect(s.indexOf('checks=39.0s')).toBeLessThan(s.indexOf('probe=2.0s'));
  });

  test('unfiltered keeps text without a noise token unchanged', () => {
    expect(unfiltered('relation "x" does not exist')).toBe('relation "x" does not exist');
  });
});

describe('limits stay ordered: checks < deadline < unit timeout < timer', () => {
  const unit = readFileSync(join(API, '../../infra/systemd/platinum-alert-cron.service'), 'utf8');
  const timer = readFileSync(join(API, '../../infra/systemd/platinum-alert-cron.timer'), 'utf8');
  const timeoutS = Number(/^TimeoutStartSec=(\d+)$/m.exec(unit)?.[1]);
  const everyMin = Number(/^OnUnitActiveSec=(\d+)min$/m.exec(timer)?.[1]);
  test('values parse', () => {
    expect(timeoutS).toBeGreaterThan(0);
    expect(everyMin).toBeGreaterThan(0);
  });
  test('the deadline leaves the checks 30 s to finish around them', () => {
    expect(RUN_DEADLINE_MS).toBeGreaterThanOrEqual(CHECK_BUDGET_MS + 30_000);
  });
  test('the deadline fires (and reports) at least 5 s before systemd kills the unit', () => {
    expect(timeoutS * 1000).toBeGreaterThanOrEqual(RUN_DEADLINE_MS + 5_000);
  });
  test('a killed run still ends before the next tick', () => {
    expect(timeoutS).toBeLessThan(everyMin * 60);
  });
  test('main() starts observability before it can fail on config', () => {
    const src = readFileSync(join(import.meta.dir, 'alert-cron.ts'), 'utf8');
    const main = src.slice(src.indexOf('async function main() {'));
    expect(main.indexOf('initObservability(')).toBeGreaterThan(-1);
    expect(main.indexOf('initObservability(')).toBeLessThan(main.indexOf('process.env.DATABASE_URL'));
    expect(main.indexOf('RUN_DEADLINE_MS')).toBeLessThan(main.indexOf('process.env.DATABASE_URL'));
  });
});

// End to end: the real script as systemd runs it, a real Sentry SDK, and a local
// endpoint standing in for Better Stack. What arrives there is what a person sees.
describe('the real process reports to Better Stack', () => {
  async function runCron(env: Record<string, string>, timeoutMs = 30_000) {
    const got: string[] = [];
    const sentry = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: async (req) => {
      got.push(await req.text());
      return new Response('{}', { headers: { 'content-type': 'application/json' } });
    } });
    const base: Record<string, string> = { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '',
      PT_SENTRY_DSN: `http://publickey@127.0.0.1:${sentry.port}/42`, PT_SENTRY_ENV: 'test' };
    const t0 = Date.now();
    const p = Bun.spawn(['bun', 'scripts/alert-cron.ts'], { cwd: API, env: { ...base, ...env }, stdout: 'pipe', stderr: 'pipe' });
    const killer = setTimeout(() => p.kill(), timeoutMs);
    const code = await p.exited;
    clearTimeout(killer);
    const out = (await new Response(p.stdout).text()) + (await new Response(p.stderr).text());
    sentry.stop(true);
    return { code, out, got: got.join('\n'), ms: Date.now() - t0 };
  }

  test('no DATABASE_URL: exit 2, and Better Stack gets the cause', async () => {
    const r = await runCron({});
    expect(r.code, r.out).toBe(2);
    expect(r.got).toContain('platinum-alert-cron cannot start (config) in phase start: DATABASE_URL is not set');
  }, 40_000);

  test('a database that accepts and never answers: the deadline reports the phase, then exits 1', async () => {
    const hang = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data() {}, open() {} } });
    try {
      const r = await runCron({ DATABASE_URL: `postgres://u:p@127.0.0.1:${hang.port}/db`, PT_ALERT_RUN_DEADLINE_MS: '3000' });
      expect(r.code, r.out).toBe(1);
      expect(r.out).toContain('FATAL platinum-alert-cron overran its 3 s deadline in phase probe');
      expect(r.got).toContain('platinum-alert-cron overran its 3 s deadline in phase probe');
      expect(r.ms, 'the deadline, not the 5 s connect timeouts x 3, ended it').toBeLessThan(15_000);
    } finally { hang.stop(true); }
  }, 40_000);

  test('a database that refuses: db_unreachable is raised, the run exits 0 and logs its timing', async () => {
    const closed = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data() {} } });
    const port = closed.port; closed.stop(true);
    const r = await runCron({ DATABASE_URL: `postgres://u:p@127.0.0.1:${port}/db` });
    expect(r.code, r.out).toBe(0);
    expect(r.got).toContain('db_unreachable');
    expect(r.out).toMatch(/\[alert-cron\] run took \d+\.\d s \(/);
    expect(r.ms, 'the cleared deadline does not hold the process open').toBeLessThan(25_000);
  }, 40_000);
});
