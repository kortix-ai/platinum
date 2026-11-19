import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { InternalReqStats, QUIET_SLOW_MS, internalRoute, quietInternalRequest } from './internalReqStats';

describe('which access-log lines fold into the per-minute summary', () => {
  test('only a fast success on a host or cache-node route', () => {
    expect(quietInternalRequest('/internal/hosts/host_ABCDEF123456/vol/chunks/claim', 200, 12)).toBe(true);
    expect(quietInternalRequest('/internal/cache-nodes/cache_ABCDEF123456/heartbeat', 204, 3)).toBe(true);
    // A failure or a slow call keeps its own line: that is what an incident reads.
    expect(quietInternalRequest('/internal/hosts/host_ABCDEF123456/vol/commits', 503, 12)).toBe(false);
    expect(quietInternalRequest('/internal/hosts/host_ABCDEF123456/vol/commits', 401, 1)).toBe(false);
    expect(quietInternalRequest('/internal/hosts/host_ABCDEF123456/vol/commits', 200, QUIET_SLOW_MS)).toBe(false);
    // Customer and admin calls always keep theirs (tick-scan reads them).
    expect(quietInternalRequest('/v1/sandboxes/sbx_ABCDEF123456', 200, 5)).toBe(false);
    expect(quietInternalRequest('/internal/admin/config', 200, 5)).toBe(false);
    expect(quietInternalRequest('/internal/hostsX/foo', 200, 5)).toBe(false);
  });

  test('a route names its shape, not its ids', () => {
    expect(internalRoute('/internal/hosts/host_SW2ZMSRPPY00DAK4AEHCAM2989/vol/commits/vc_01M7FMGTG0RPF3WWGD9WYCC3D2/meta-flushed'))
      .toBe('/internal/hosts/:id/vol/commits/:id/meta-flushed');
    expect(internalRoute('/internal/hosts/self/tcp-bindings')).toBe('/internal/hosts/self/tcp-bindings');
  });
});

describe('the summary', () => {
  test('one line per route, busiest first, with count and percentiles; empty after a flush', () => {
    const s = new InternalReqStats();
    for (let i = 1; i <= 100; i++) s.note('POST', `/internal/hosts/host_ABCDEF12345${i % 3}/vol/chunks/claim`, i);
    s.note('GET', '/internal/hosts/host_ABCDEF123456/vol/mounts/vm_ABCDEF123456/head', 7);
    const lines = s.flush(60);
    expect(lines).toEqual([
      '[req-internal] 60s POST /internal/hosts/:id/vol/chunks/claim n=100 p50=51ms p99=100ms max=100ms',
      '[req-internal] 60s GET /internal/hosts/:id/vol/mounts/:id/head n=1 p50=7ms p99=7ms max=7ms',
    ]);
    for (const l of lines) expect(l).not.toContain('\n');
    expect(s.flush(60)).toEqual([]);
  });

  test('memory stays bounded however busy a route is', () => {
    const s = new InternalReqStats();
    for (let i = 0; i < 20_000; i++) s.note('POST', '/internal/hosts/self/tcp-bindings', 1);
    expect(s.flush(60)[0]).toContain('n=20000');
  });
});

// The wiring, read from the source: a test of the module alone would stay green
// if server.ts stopped calling it (accessLogInjection.test.ts has the history).
test('server.ts folds quiet internal calls and still logs every other one', () => {
  const src = readFileSync(join(import.meta.dir, 'server.ts'), 'utf8');
  expect(src).toMatch(/if \(quietInternalRequest\(clean, c\.res\?\.status \?\? 0, ms\)\) internalReq\.note\(method, clean, ms\);\s*else console\.log\(`\[req\] /);
  expect(src).toMatch(/internalReq\.flush\(INTERNAL_REQ_FLUSH_S\)/);
});
