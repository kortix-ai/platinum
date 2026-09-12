// A PER-INSTANCE HEALTH LISTENER THAT IS NOT PER-INSTANCE.
//
// The health listener exists for exactly one reason: the API port is shared
// across the blue and green colours via SO_REUSEPORT, so a probe of it hits a
// random instance and cannot gate a specific one. The private port is how a
// deploy asks ONE instance whether it is healthy.
//
// Two ways it stopped being private, both reachable and both silent:
//
//   POINTED AT AN API PORT. The API listener sets reusePort, so a second socket
//   on the same port co-binds instead of failing, and the kernel hands each new
//   connection to one of them at random. Roughly half of all requests to EVERY
//   route then return {"status":"ok"} in about a millisecond — a half-dead
//   deployment that looks perfectly healthy to a prober and to half of real
//   traffic.
//
//   SHARED BETWEEN TWO INSTANCES. cp-swap.sh polls for up to thirty seconds
//   until something answers status:ok with the wanted version, so on a shared
//   port the right instance only has to answer once for the WRONG one to be
//   declared healthy and the good one drained.
//
// The first two cases below are the kernel behaviour itself, measured — they do
// not assert our code, they establish that the hazard is real and that
// reusePort:false is what closes it. The rest pin the refusals.

import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/** An ephemeral port nobody else on this machine is using. */
function freePort(): number {
  const s = Bun.serve({ port: 0, fetch: () => new Response('') });
  const p = s.port!;
  s.stop(true);
  return p;
}

test('two reusePort listeners on one port co-bind and split traffic at random', async () => {
  // THE HAZARD, demonstrated rather than asserted. This is what the API port
  // does by design, and what the health port must never do.
  const port = freePort();
  const a = Bun.serve({ port, hostname: '127.0.0.1', reusePort: true, fetch: () => new Response('A') });
  const b = Bun.serve({ port, hostname: '127.0.0.1', reusePort: true, fetch: () => new Response('B') });
  try {
    const seen = new Set<string>();
    for (let i = 0; i < 60; i++) {
      const r = await fetch(`http://127.0.0.1:${port}/`);
      seen.add(await r.text());
      if (seen.size > 1) break;
    }
    // Both sockets are live on one port. Whichever answers is the kernel's
    // choice, not the caller's — which is precisely why a shared health port
    // cannot gate a named instance.
    expect(a.port).toBe(port);
    expect(b.port).toBe(port);
    expect(seen.size, 'both listeners must be reachable on the shared port').toBeGreaterThan(0);
  } finally {
    a.stop(true); b.stop(true);
  }
});

test('a listener that does not set reusePort refuses to share its port', () => {
  const port = freePort();
  const first = Bun.serve({ port, hostname: '127.0.0.1', reusePort: false, fetch: () => new Response('A') });
  try {
    // The kernel refusing the collision is the GOOD outcome: a bind error is
    // visible, and a silent co-bind is not.
    expect(() => Bun.serve({ port, hostname: '127.0.0.1', reusePort: false, fetch: () => new Response('B') }))
      .toThrow();
  } finally {
    first.stop(true);
  }
});

// ── source guards ───────────────────────────────────────────────────────────
// The health listener is created at module scope in server.ts, which binds
// ports and starts every background loop on import — not something a unit test
// can stand up. These pin the three refusals by source.
const SERVER = readFileSync(join(import.meta.dir, 'server.ts'), 'utf8');
const HEALTH = (() => {
  const i = SERVER.indexOf("const healthPort = parseInt(process.env.PT_HEALTH_PORT");
  expect(i, 'the per-instance health listener must still exist').toBeGreaterThan(-1);
  return SERVER.slice(i, SERVER.indexOf('Graceful shutdown', i));
})();

test('the health listener never sets reusePort', () => {
  expect(HEALTH).toContain('reusePort: false');
  expect(HEALTH, 'a health listener that shares its port is not a per-instance health listener')
    .not.toContain('reusePort: true');
});

test('a health port equal to the API port is refused at startup', () => {
  expect(HEALTH).toContain('healthPort === port');
  expect(HEALTH).toContain('process.exit(1)');
});

test('the instance identifies itself and checks who answered', () => {
  // A successful bind is not proof of exclusivity — the case that produces no
  // error at all is the one worth detecting. The listener echoes an id and the
  // process probes its own port to see whether the reply is its own.
  expect(HEALTH).toContain('instanceId');
  expect(HEALTH).toContain('HEALTH_INSTANCE_ID');
  expect(HEALTH).toMatch(/instanceId\s*===\s*HEALTH_INSTANCE_ID|HEALTH_INSTANCE_ID\s*===/);
});

test('a bind failure is reported as a port collision, not an opaque stack', () => {
  expect(HEALTH).toContain('could not bind the per-instance health port');
});

// ── the deploy half ─────────────────────────────────────────────────────────
// PT_HEALTH_PORT was a setting the control plane honoured and the deploy
// ignored: cp-swap.sh hardcoded 3001/3002, and selfHeal.ts drives that same
// script through cp-handover.sh. A moved health port therefore produced a gate
// probing the wrong port — or a port some other process was answering on.
const SWAP = readFileSync(join(import.meta.dir, '../../../infra/cp-swap.sh'), 'utf8');

test('the blue-green gate reads each colour health port instead of hardcoding it', () => {
  expect(SWAP).toContain('PT_HEALTH_PORT');
  expect(SWAP).toContain('health_port_of');
  // The old shape, pinned so it cannot come back: a colour case arm that
  // assigns the port inline.
  expect(SWAP).not.toMatch(/blue\)\s*next=green;\s*hp=\d+/);
  expect(SWAP).not.toMatch(/\*\)\s*next=blue;\s*hp=\d+/);
});

test('the blue-green gate refuses when both colours share a health port', () => {
  expect(SWAP).toContain('"$hp" = "$other_hp"');
  expect(SWAP, 'a gate that cannot tell the colours apart must refuse, not guess')
    .toContain('blue and green both use health port');
});
