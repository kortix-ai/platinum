// THE BLOCK SWEEP MUST NOT DEPEND ON THE CONTROL PLANE STAYING UP.
//
// Prod 2026-10-30: ~12 deploys a day, and a 9,841-volume org's walk outlasted
// the gap between them, so the in-process sweep never completed. It runs as
// platinum-vol-sweep.service; these fail if the unit stops shipping or the
// control plane schedules the sweep where the unit is installed.
import { expect, test } from 'bun:test';

const read = (p: string) => Bun.file(`${import.meta.dir}/${p}`).text();

test('the control plane gates its sweep tick on the unit before scheduling it', async () => {
  const src = await read('gc.ts');
  const fn = src.slice(src.indexOf('export function startVolumeLoops'));
  const gate = fn.indexOf('if (blockSweepOutOfProcess())');
  expect(gate).toBeGreaterThan(-1);
  expect(gate).toBeLessThan(fn.indexOf("every(2 * 60_000, 'block-sweep'"));
  expect(src).toContain("VOL_SWEEP_UNIT = '/etc/systemd/system/platinum-vol-sweep.timer'");
});

test('the unit runs the script with the control plane\'s env, and deploy-bundle installs and enables it', async () => {
  const svc = await read('../../../../infra/systemd/platinum-vol-sweep.service');
  expect(svc).toContain('ExecStart=/root/.bun/bin/bun scripts/vol-sweep.ts');
  expect([...svc.matchAll(/^EnvironmentFile=(.+)$/gm)].map((m) => m[1])).toEqual(['-/etc/platinum.env', '-/etc/platinum/node.env']);
  expect(svc).toMatch(/^Type=oneshot$/m);
  expect(svc).toMatch(/^OnFailure=platinum-vol-sweep-alert\.service$/m);
  expect(svc).toMatch(/^KillSignal=SIGTERM$/m);
  const timer = await read('../../../../infra/systemd/platinum-vol-sweep.timer');
  expect(timer).toMatch(/^OnUnitInactiveSec=/m);
  const bundle = await read('../../../../infra/deploy-bundle.sh');
  for (const f of ['platinum-vol-sweep.service', 'platinum-vol-sweep.timer', 'platinum-vol-sweep-alert.service']) expect(bundle).toContain(`/opt/platinum/infra/systemd/${f}`);
  expect(bundle).toContain('systemctl enable --now platinum-vol-sweep.timer');
  // Installed before the swap, so the new colour sees the timer when it boots.
  expect(bundle.indexOf('systemctl enable --now platinum-vol-sweep.timer')).toBeLessThan(bundle.indexOf('bash /opt/platinum/infra/cp-swap.sh'));
});
