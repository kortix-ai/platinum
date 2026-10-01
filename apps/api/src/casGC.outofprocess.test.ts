// THE NIGHTLY SWEEP MUST NOT RUN ON THE API'S EVENT LOOP.
//
// 2026-09-29: run in-process at prod size, the sweep's manifest fill (~80 k
// manifests, ~73 GB of JSON) pinned the control plane's single event loop and
// API p50 went from 38 ms to 3 s, p95 to 9.8 s, until the colour was swapped.
// It now runs as platinum-cas-gc.service in its own cgroup. These fail if the
// in-process scheduler becomes the default again or the timer stops shipping.
import { test, expect } from 'bun:test';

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
  const timer = await read('../../../infra/systemd/platinum-cas-gc.timer');
  expect(timer).toMatch(/^OnCalendar=.*04:00:00 UTC/m);
  const bundle = await read('../../../infra/deploy-bundle.sh');
  expect(bundle).toContain('systemctl enable --now platinum-cas-gc.timer');
  expect(bundle).toContain('infra/systemd/platinum-cas-gc-alert.service');
  const script = await read('../scripts/cas-sweep.ts');
  expect(script).toContain('runScheduledCasSweepOnce(');
  expect(script).toContain("PT_CAS_GC_ENABLED");
  expect(script).toContain('initObservability(');
});
