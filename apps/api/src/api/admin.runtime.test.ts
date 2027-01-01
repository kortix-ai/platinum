import { afterEach, expect, test } from 'bun:test';
import { adminRoute, runtimeUnit } from './admin';

// GET /internal/admin/runtime: the process's Bun and the BUN_JSC_* options in its environment, which the systemd unit
// sets (infra/systemd/platinum-control-plane@.service) and a node.env can override. The admin credential is enforced
// where the router is mounted.
const saved = { ...process.env };
afterEach(() => {
  for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
  for (const [k, v] of Object.entries(saved)) if (process.env[k] !== v) process.env[k] = v;
});

test('answers the Bun version and exactly the BUN_JSC_* options of the environment', async () => {
  process.env.BUN_JSC_optimizedCodeAgingQuietSeconds = '86400';
  process.env.BUN_JSC_codeBlockAgingLeaseMultiplier = '17280';
  const res = await adminRoute.request('/runtime');
  expect(res.status).toBe(200);
  const body = await res.json() as { pid: number; bun: string; unit: string | null; jsc: Record<string, string> };
  expect(body.pid).toBe(process.pid);
  expect(body.bun).toBe(Bun.version);
  expect(body.unit).toBe(runtimeUnit());
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (k.startsWith('BUN_JSC_') && v !== undefined) env[k] = v;
  expect(body.jsc).toEqual(env);
  expect(body.jsc.BUN_JSC_optimizedCodeAgingQuietSeconds).toBe('86400');
  expect(body.jsc.BUN_JSC_codeBlockAgingLeaseMultiplier).toBe('17280');
  expect(Object.keys(body.jsc).every((k) => k.startsWith('BUN_JSC_'))).toBe(true);
});

test('runtimeUnit names the systemd unit from the cgroup, and null outside one', () => {
  expect(runtimeUnit('0::/system.slice/system-platinum\\x2dcontrol\\x2dplane.slice/platinum-control-plane@blue.service\n'))
    .toBe('platinum-control-plane@blue.service');
  expect(runtimeUnit('0::/system.slice/platinum-lane-cp.service\n')).toBe('platinum-lane-cp.service');
  expect(runtimeUnit('0::/pt-work\n')).toBeNull();
  expect(runtimeUnit('')).toBeNull();
});

test('without a telemetry store it says off, and nothing more', async () => {
  delete process.env.PT_TELEMETRY_READ_URL;
  expect((await (await adminRoute.request('/runtime')).json() as any).telemetry).toEqual({ on: false });
});
