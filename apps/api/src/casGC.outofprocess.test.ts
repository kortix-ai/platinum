// THE NIGHTLY SWEEP MUST NOT RUN ON THE API'S EVENT LOOP.
//
// 2026-09-29: run in-process at prod size, the sweep's manifest fill (~80 k
// manifests, ~73 GB of JSON) pinned the control plane's single event loop and
// API p50 went from 38 ms to 3 s, p95 to 9.8 s, until the colour was swapped.
// It now runs as platinum-cas-gc.service in its own cgroup. These fail if the
// in-process scheduler becomes the default again or the timer stops shipping.
import { test, expect } from 'bun:test';
import { SWEEP_DAILY_HOUR_UTC } from './casSweepAutopilot';

const read = (p: string) => Bun.file(`${import.meta.dir}/${p}`).text();

test('the control plane does NOT schedule the sweep in-process unless explicitly asked', async () => {
  const src = await read('casGC.ts');
  const fn = src.slice(src.indexOf('export function startCasChunkGc'));
  const gate = fn.indexOf("process.env.PT_CAS_GC_IN_PROCESS !== '1'");
  expect(gate).toBeGreaterThan(-1);
  // The opt-out comes before anything is scheduled.
  expect(gate).toBeLessThan(fn.indexOf('const tick = async'));
});

test('PT_CAS_GC_ENABLED=0 still raises cas.gc.disabled on a CP that does not run the sweep', async () => {
  const src = await read('casGC.ts');
  const fn = src.slice(src.indexOf('export function startCasChunkGc'));
  const kill = fn.indexOf("(process.env.PT_CAS_GC_ENABLED ?? '1') === '0'");
  expect(kill).toBeGreaterThan(-1);
  expect(kill).toBeLessThan(fn.indexOf("process.env.PT_CAS_GC_IN_PROCESS !== '1'"));
});

test('the timer runs the out-of-process script, capped and niced, and deploy-bundle installs it', async () => {
  const svc = await read('../../../infra/systemd/platinum-cas-gc.service');
  expect(svc).toContain('ExecStart=/root/.bun/bin/bun scripts/cas-sweep.ts');
  expect(svc).toMatch(/^Nice=\d+/m);
  expect(svc).toMatch(/^CPUQuota=/m);
  expect(svc).toMatch(/^MemoryMax=/m);
  expect(svc).toMatch(/^OnFailure=platinum-cas-gc-alert\.service$/m);
  const bundle = await read('../../../infra/deploy-bundle.sh');
  expect(bundle).toContain('systemctl enable --now platinum-cas-gc.timer');
  expect(bundle).toContain('infra/systemd/platinum-cas-gc-alert.service');
  const script = await read('../scripts/cas-sweep.ts');
  expect(script).toContain('runScheduledCasSweepOnce(');
  expect(script).toContain("PT_CAS_GC_ENABLED");
  expect(script).toContain('initObservability(');
});

// The timer fires hourly since storage.cas_sweep_catchup, and 04:00 is still the
// daily run: it is now one firing of the 24, picked out by SWEEP_DAILY_HOUR_UTC.
// These used to assert OnCalendar=...04:00:00 directly. If this fails, the daily
// run moved or the tick stopped being what the timer fires.
test('the timer fires the tick hourly, 04:00 stays the daily run, and a deploy re-arms it', async () => {
  const timer = await read('../../../infra/systemd/platinum-cas-gc.timer');
  expect(timer).toMatch(/^OnCalendar=\*-\*-\* \*:00:00 UTC$/m);
  // Up to 15 min past the hour, as ever: the firing can never leave the hour
  // that sweepFiringDecision recognises it by.
  expect(timer).toMatch(/^RandomizedDelaySec=15min$/m);
  expect(timer).toMatch(/^Persistent=false$/m);
  expect(SWEEP_DAILY_HOUR_UTC).toBe(4);
  // The timer must not fire the sweep itself: nothing inside the sweep's unit can
  // tell a firing from a manual start on systemd 249 (scripts/cas-sweep-tick.ts).
  expect(timer).toMatch(/^Unit=platinum-cas-gc-tick\.service$/m);

  const tick = await read('../../../infra/systemd/platinum-cas-gc-tick.service');
  expect(tick).toContain('ExecStart=/root/.bun/bin/bun scripts/cas-sweep-tick.ts');
  expect(tick).toMatch(/^Type=oneshot$/m);
  // A tick that dies starts no sweep, so it has to say so.
  expect(tick).toMatch(/^OnFailure=platinum-cas-gc-alert\.service$/m);

  // Oneshot is half of "overlap stays impossible"; the sweep lease is the other.
  const svc = await read('../../../infra/systemd/platinum-cas-gc.service');
  expect(svc).toMatch(/^Type=oneshot$/m);
  expect(svc).not.toContain('cas-sweep-tick');

  // A timer already running does not notice a changed unit file until systemd
  // re-reads it, so the reload has to sit between the install and the enable.
  const bundle = await read('../../../infra/deploy-bundle.sh');
  const installed = bundle.indexOf('/opt/platinum/infra/systemd/platinum-cas-gc-tick.service');
  const enable = bundle.indexOf('systemctl enable --now platinum-cas-gc.timer');
  const timerFile = bundle.indexOf('/opt/platinum/infra/systemd/platinum-cas-gc.timer \\');
  expect(installed).toBeGreaterThan(-1);
  expect(timerFile).toBeGreaterThan(-1);
  expect(enable).toBeGreaterThan(Math.max(installed, timerFile));
  expect(bundle.slice(Math.max(installed, timerFile), enable)).toContain('systemctl daemon-reload');
});

// Real systemd 249 and 255, a minute standing in for an hour. Deployed over a
// timer-started sweep, the reload alone left the timer in "running" with no next
// elapse: 0 firings after the sweep ended, for good, and nothing said so. With the
// restart: 4 firings, the sweep untouched. That window is 04:00-16:00 on prod.
test('a changed timer is restarted after the reload, and an unchanged one is not', async () => {
  const bundle = await read('../../../infra/deploy-bundle.sh');
  const compare = bundle.indexOf('if cmp -s /opt/platinum/infra/systemd/platinum-cas-gc.timer /etc/systemd/system/platinum-cas-gc.timer');
  const install = bundle.indexOf('/opt/platinum/infra/systemd/platinum-cas-gc.service');
  const reload = bundle.indexOf('systemctl daemon-reload', install);
  const enable = bundle.indexOf('systemctl enable --now platinum-cas-gc.timer');
  const restart = bundle.indexOf('if [ "\\$cas_gc_timer_changed" = 1 ]; then systemctl restart platinum-cas-gc.timer; fi');
  // Compared before the install overwrites what it is compared against.
  expect(compare).toBeGreaterThan(-1);
  expect(compare).toBeLessThan(install);
  expect(reload).toBeLessThan(enable);
  expect(restart).toBeGreaterThan(enable);
  // Not unconditional: on systemd 249 a restart just after a slot opens lost that
  // slot 6 times in 6, so on every deploy it could cost a night's sweep.
  expect(bundle.match(/systemctl restart platinum-cas-gc\.timer/g)).toHaveLength(1);
});

// The deploy block is an UNQUOTED heredoc: an unescaped $ would be expanded by the
// local shell, empty, and the restart would quietly never run.
test('the changed-timer flag is escaped for the heredoc it sits in', async () => {
  const bundle = await read('../../../infra/deploy-bundle.sh');
  expect(bundle).toContain('"\\$cas_gc_timer_changed"');
  expect(bundle).not.toMatch(/[^\\]\$cas_gc_timer_changed/);
});

// Prod 2026-11-05: a knob changed at 19:36 never reached the run started at 18:17.
test('the sweep keeps its config fresh, so a lowered knob reaches a running sweep', async () => {
  const script = await read('../scripts/cas-sweep.ts');
  expect(script).toContain('startConfigRefresh();');
  expect(script.indexOf('await loadConfig();')).toBeLessThan(script.indexOf('startConfigRefresh();'));
  expect(script.indexOf('startConfigRefresh();')).toBeLessThan(script.indexOf('runScheduledCasSweepOnce(state'));
});
