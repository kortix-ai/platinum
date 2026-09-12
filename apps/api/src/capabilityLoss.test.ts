// The 2026-08-08 failure mode, encoded so it cannot come back.
//
// A boot guard clamped the DB pool 8 -> 2, printed one line to stdout, and the
// control plane served traffic on two connections for hours. The damage arrived
// later as four unrelated-looking incidents, none of which pointed at the cause.
// The information existed; nothing carried it anywhere a human would look.
//
// The rule this file enforces: anything that REDUCES what the control plane can
// do must report through observability, not console alone.
import { describe, test, expect } from 'bun:test';

const SRC = {
  helper: await Bun.file('src/capabilityLoss.ts').text(),
  server: await Bun.file('src/server.ts').text(),
  casGC: await Bun.file('src/casGC.ts').text(),
  db: await Bun.file('src/db/client.ts').text(),
};

describe('a lost capability is never silent', () => {
  test('the helper reaches observability, and survives a broken reporter', () => {
    expect(SRC.helper).toContain('captureMessage');
    // console is the FLOOR, not the whole signal.
    expect(SRC.helper).toContain('console.error');
    // A reporter that throws must not take down the thing it reports on.
    expect(SRC.helper).toMatch(/catch\s*\{/);
  });

  test('it does NOT throw — a degraded CP beats no CP', () => {
    // S3 GC being off is survivable; refusing to boot over it is not. Where a
    // loss really is fatal, the call site throws instead.
    const body = SRC.helper.slice(SRC.helper.indexOf('export function capabilityLost'));
    expect(body).not.toMatch(/\bthrow\b/);
  });

  test('a host that can never be scheduled announces itself', () => {
    // Such a host installs, registers and heartbeats — indistinguishable from a
    // healthy idle one on every dashboard we have.
    const i = SRC.server.indexOf('PT_VSOCK_PROXY_TOKEN is set but');
    expect(i, 'the unschedulable-host path must still be reported').toBeGreaterThan(-1);
    expect(SRC.server.slice(Math.max(0, i - 400), i)).toContain('capabilityLost');
  });

  test('disabled chunk GC announces itself', () => {
    // Nothing reclaims → disks fill → ENOSPC in a build or boot, days later,
    // looking like a host fault rather than missing configuration.
    const i = SRC.casGC.indexOf('periodic CAS chunk GC will not run');
    expect(i, 'the disabled-GC path must still be reported').toBeGreaterThan(-1);
    expect(SRC.casGC.slice(Math.max(0, i - 400), i)).toContain('capabilityLost');
  });

  test('a chunk GC that ABORTS every run announces itself too', () => {
    // The harder half of the same failure, and the one that was live: S3 fully
    // configured, so every "is S3 configured?" check says yes, while the key
    // cannot read a single manifest and every sweep fail-closes. Found on
    // 2026-08-08 on two of four namespaces — aborting on Access Denied since
    // the sweep shipped, with a console.warn as its only trace.
    const i = SRC.casGC.indexOf('the S3 chunk sweep fail-closed');
    expect(i, 'the aborted-sweep path must be reported').toBeGreaterThan(-1);
    expect(SRC.casGC.slice(Math.max(0, i - 400), i)).toContain('capabilityLost');
  });

  test('credentials that cannot read the bucket announce themselves at boot', () => {
    // Presence of six env vars is not proof of access. Without a probe the CP
    // logs "armed", claims the capability, and only contradicts itself 15
    // minutes later in a line nobody is reading.
    const i = SRC.casGC.indexOf('PT_S3_* is fully configured but');
    expect(i, 'the unreadable-bucket path must be reported').toBeGreaterThan(-1);
    expect(SRC.casGC.slice(Math.max(0, i - 400), i)).toContain('capabilityLost');
  });

  test('the DB pool floor still alerts — the case that started this', () => {
    expect(SRC.db).toContain('POOL_FLOOR');
    expect(SRC.db).toContain('STARVED POOL');
    expect(SRC.db).toContain('captureMessage');
  });
});

describe('no NEW silent degradation can be added', () => {
  // The generalisation. A grep is crude, but it is the thing that would have
  // caught the pool clamp on the day it was written.
  const FILES = ['src/server.ts', 'src/casGC.ts', 'src/db/client.ts'];
  const LOSS = /console\.(log|warn)\(\s*[`'"][^`'"]*(disabled|unschedulable|clamp|CLAMPING|starv)/i;

  test('the audited files report losses through the helper, not console alone', async () => {
    for (const f of FILES) {
      const src = await Bun.file(f).text();
      const offenders = src.split('\n')
        .map((l, n) => [n + 1, l] as const)
        .filter(([, l]) => LOSS.test(l));
      expect(offenders.map(([n, l]) => `${f}:${n} ${l.trim().slice(0, 90)}`),
        `${f} announces a lost capability with console only — use capabilityLost() so it reaches ` +
        `the same channel as every other production error`).toEqual([]);
    }
  });
});
