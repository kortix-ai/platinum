import { expect, test } from 'bun:test';
import { adminRoute, summarizeCpuProfile } from './admin';

// GET /internal/admin/cpu-profile samples the WHOLE JS thread while the request
// sleeps, so work that runs beside it (requests, sweeps, timers) is what it
// reports. The admin credential is enforced where the router is mounted.

function busyNeighbourWork() { let x = 0; for (let i = 0; i < 3e5; i++) x = (x * 31 + i) % 1000003; return x; }

test('samples work that runs beside the request, and refuses a second profile while one runs', async () => {
  const timer = setInterval(busyNeighbourWork, 2);
  try {
    const first = adminRoute.request('/cpu-profile?ms=1000&interval_us=500');
    await Bun.sleep(50);
    const second = await adminRoute.request('/cpu-profile?ms=1000');
    expect(second.status).toBe(409);
    const res = await first;
    expect(res.status).toBe(200);
    const body = await res.json() as { ms: number; interval_us: number; samples: number; self: Array<{ samples: number; frame: string }>; ours: Array<{ samples: number; frame: string }> };
    expect(body.ms).toBe(1000);
    expect(body.interval_us).toBe(500);
    expect(body.samples).toBeGreaterThan(100);
    // Named with its file and line, the way an operator reads it.
    const hot = body.self.find((r) => r.frame.startsWith('busyNeighbourWork src/api/admin.cpuProfile.test.ts:'));
    expect(hot?.samples).toBeGreaterThan(body.samples / 10);
    expect(body.ours.some((r) => r.frame.startsWith('busyNeighbourWork src/api/admin.cpuProfile.test.ts:'))).toBe(true);
  } finally {
    clearInterval(timer);
  }
  // Released after the first one finished.
  expect((await adminRoute.request('/cpu-profile?ms=1')).status).toBe(200);
});

test('summarizeCpuProfile ranks leaf frames and attributes library frames to our caller', () => {
  const ours = { name: 'sweep', sourceURL: '/opt/platinum/apps/api/src/vol/sweep.ts', line: 10 };
  const lib = { name: 'build', sourceURL: '/opt/platinum/node_modules/drizzle-orm/sql.js', line: 3 };
  const native = { name: 'compare', line: 4294967295 };
  const s = summarizeCpuProfile({ traces: [{ frames: [native, ours] }, { frames: [native, ours] }, { frames: [lib, ours] }, { frames: [] }] });
  expect(s.samples).toBe(4);
  expect(s.self[0]).toEqual({ samples: 2, frame: 'compare native' });
  expect(s.ours[0]).toEqual({ samples: 3, frame: 'sweep src/vol/sweep.ts:10' });
  expect(s.self.some((r) => r.frame === '(idle)')).toBe(true);
});

test('the window is clamped to 1-30 s', async () => {
  const body = await (await adminRoute.request('/cpu-profile?ms=5')).json() as { ms: number };
  expect(body.ms).toBe(1000);
});
