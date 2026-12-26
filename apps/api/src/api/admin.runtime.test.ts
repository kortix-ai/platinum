import { afterEach, expect, test } from 'bun:test';
import { adminRoute } from './admin';

// GET /internal/admin/runtime: the process's Bun and the BUN_JSC_* options in its environment, which the systemd unit
// sets (infra/systemd/platinum-control-plane@.service) and a node.env can override. The admin credential is enforced
// where the router is mounted.
const saved = { ...process.env };
afterEach(() => { for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k]; });

test('answers the Bun version and exactly the BUN_JSC_* options of the environment', async () => {
  process.env.BUN_JSC_optimizedCodeAgingQuietSeconds = '86400';
  process.env.BUN_JSC_useExecutionCountForCodeBlockAging = 'false';
  const res = await adminRoute.request('/runtime');
  expect(res.status).toBe(200);
  const body = await res.json() as { pid: number; bun: string; jsc: Record<string, string> };
  expect(body.pid).toBe(process.pid);
  expect(body.bun).toBe(Bun.version);
  expect(body.jsc).toEqual(Object.fromEntries(Object.entries(process.env).filter(([k]) => k.startsWith('BUN_JSC_')).sort()));
  expect(body.jsc.BUN_JSC_optimizedCodeAgingQuietSeconds).toBe('86400');
  expect(body.jsc.BUN_JSC_useExecutionCountForCodeBlockAging).toBe('false');
  expect(Object.keys(body.jsc).every((k) => k.startsWith('BUN_JSC_'))).toBe(true);
});
