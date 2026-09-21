// An operator must be able to set a host's state through the API.
//
// POST /internal/hosts/:id/state already declares the intent one line above the
// bug -- `if (auth.role !== 'admin' && auth.role !== 'host') return 403` -- but
// it then called hostSelfGuard for BOTH roles. That guard compares auth.hostId
// to :id, and an admin token has no hostId, so every operator call answered
// "host credential not authorized for this host id". The admin branch was dead
// code and the only way to drain, quarantine or retire a host was an UPDATE
// against the database by hand.
//
// Found on 2026-09-21 retiring prod host 51.158.248.119 (cordoned, zero running
// sandboxes). status.ts counts the fleet as `state <> 'gone'`, so a host nobody
// could mark 'gone' was counted as fleet forever and held the public Compute
// component at 'degraded'.
//
// These are source assertions on purpose. The behaviour lives inside a route
// handler that needs the app and a database to exercise, and the property worth
// protecting is narrow and structural: WHICH ROLES the guard applies to. A
// regression here is silent -- an operator gets a 403 they will read as a
// permissions problem -- so it is worth pinning even cheaply.
import { test, expect, describe } from 'bun:test';
import { readFileSync } from 'node:fs';

const SRC = readFileSync(`${import.meta.dir}/api/hosts.ts`, 'utf8');

/** The body of POST /:id/state, from its route line to the next route. */
function stateHandler(): string {
  const start = SRC.indexOf(".post('/:id/state'");
  expect(start).toBeGreaterThan(-1);
  const rest = SRC.slice(start + 10);
  const end = rest.indexOf("\n  .post('");
  return end === -1 ? rest : rest.slice(0, end);
}

describe('POST /internal/hosts/:id/state is usable by an operator', () => {
  test('hostSelfGuard is applied only to host credentials, not to admins', () => {
    const h = stateHandler();
    // The guard must still run for hosts...
    expect(/auth\.role === 'host'[^\n]*hostSelfGuard/.test(h)).toBe(true);
    // ...and must NOT run unconditionally, which is what made admins dead code.
    expect(/^\s*const guard = hostSelfGuard\(c, id\); if \(guard\) return guard;\s*$/m.test(h)).toBe(false);
  });

  test('admins are still an accepted role on this route', () => {
    expect(/auth\.role !== 'admin' && auth\.role !== 'host'/.test(stateHandler())).toBe(true);
  });

  test("a host still cannot promote itself out of an operator-set state", () => {
    // The self-promotion guard is the reason this route is role-aware at all:
    // host-agent posts {"state":"ready"} on EVERY process start, so without it a
    // reboot silently un-quarantines a box a human pulled out of service.
    const h = stateHandler();
    expect(/auth\.role === 'host' && body\.state === 'ready'/.test(h)).toBe(true);
    expect(/NOT IN \('draining', 'quarantined'\)/.test(h)).toBe(true);
  });

  test('the guard is NOT weakened for the other host-agent routes', () => {
    // hostSelfGuard is the authentication boundary for the host-agent surface --
    // vsock certs, command poll/ack/complete, shared-volume RW, build logs.
    // Widening it globally would let one credential act as any host across all
    // of them, so the fix had to be scoped to this single route.
    const unconditional = SRC.match(/const guard = hostSelfGuard\(/g) ?? [];
    expect(unconditional.length).toBeGreaterThan(5);
  });
});
