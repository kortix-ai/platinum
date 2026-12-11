// The claim the whole self-heal rests on: a handover drops NOTHING.
//
// Everything else in this change is a decision about WHEN to hand over. This
// file tests the mechanism the decision leans on — that a second listener can
// take over a port from a first one, under continuous load, without a single
// refused connection.
//
// It is worth testing for real rather than asserting in a comment, because the
// property is a kernel one (SO_REUSEPORT) and it is easy to lose by accident.
// server.ts already had that near-miss: the drain used to flip `shuttingDown`
// BEFORE calling server.stop(), so the dying instance kept being handed a share
// of new connections purely to fail them with 503. The ordering comment there
// is load-bearing and nothing was checking it.
//
// Run this file on its own (CI: xargs -n1 bun test).

import { readFileSync } from 'node:fs';
import net from 'node:net';
import { test, expect } from 'bun:test';

/**
 * A fresh port per test, so one test's listeners cannot satisfy another's.
 *
 * Asked for from the KERNEL (port 0), never guessed. The first cut picked
 * `34_000 + random(20_000)` and hoped: on 2026-08-14 it collided on a CI runner,
 * Bun.serve threw "Failed to start server. Is port 35396 in use?", the test
 * failed in 1.66 ms without exercising anything, and because api-int gates
 * deploy-cp.yml that flake FAILED A PRODUCTION DEPLOY.
 *
 * Binding 0 and reading back .port cannot collide. The listener is closed
 * immediately; the race between closing it and the test rebinding is closed by
 * reusePort:true, which is the very thing under test here.
 */
const freePort = () => {
  const probe = Bun.serve({ port: 0, reusePort: true, fetch: () => new Response('') });
  const port = probe.port;
  probe.stop(true);
  // Bun types .port as number|undefined. If the kernel did not give us one there
  // is no port to test against, and silently returning undefined would surface
  // later as the same opaque "is port in use?" failure this replaces.
  if (typeof port !== 'number') throw new Error('Bun.serve(port:0) returned no port');
  return port;
};

const serve = (port: number, colour: string) =>
  Bun.serve({
    port,
    reusePort: true,
    // A touch of async work, so requests are genuinely in flight across the
    // swap rather than completing synchronously inside accept().
    async fetch() {
      await Bun.sleep(2);
      return new Response(colour);
    },
  });

/**
 * One request on a FRESH connection.
 *
 * `Connection: close` is the point of this test, not an incidental detail. The
 * first cut kept keep-alive on and every single request rode the same
 * established socket to blue — including after blue stopped accepting — so it
 * proved nothing about the swap. That is not an artefact: it is exactly what
 * server.ts means by draining the keep-alive pool "by attrition instead of by
 * rejection". The risk a handover actually carries is that a NEW connection
 * arrives in the instant between the incumbent unbinding and the peer binding,
 * and only fresh connections can observe it.
 */
const getFresh = (port: number) =>
  fetch(`http://127.0.0.1:${port}/`, { headers: { Connection: 'close' } });

test('a blue-green handover under continuous load drops no request', async () => {
  const PORT = freePort();
  const blue = serve(PORT, 'blue');

  // Hammer the port continuously for the whole test, recording every outcome.
  const seen: string[] = [];
  const failures: string[] = [];
  let stop = false;
  const load = (async () => {
    while (!stop) {
      try {
        const r = await getFresh(PORT);
        if (!r.ok) failures.push(`status ${r.status}`);
        else seen.push(await r.text());
      } catch (e: any) {
        // THE failure this test exists to catch: a connection refused because
        // no listener was bound at that instant.
        failures.push(`threw ${e?.code ?? e?.message ?? e}`);
      }
    }
  })();

  await Bun.sleep(60);

  // 1. The peer binds the SAME port alongside the incumbent. This is the step
  //    cp-swap.sh performs before it touches the outgoing colour.
  const green = serve(PORT, 'green');
  await Bun.sleep(120);

  // 2. Only once the peer is up does the incumbent stop accepting. Any request
  //    already in flight on blue still completes — server.ts closes the
  //    listener FIRST and only then flips the drain flag, so from here the
  //    kernel hands every new connection to green.
  blue.stop();
  await Bun.sleep(120);

  stop = true;
  await load;
  await green.stop(true);

  // Not one refused connection or non-200 across the whole swap.
  expect(failures).toEqual([]);
  expect(seen.length).toBeGreaterThan(5);
  // Both colours actually served, so the overlap was real and the test was not
  // trivially satisfied by blue answering everything before green existed.
  expect(seen).toContain('blue');
  expect(seen).toContain('green');
  // And after the incumbent stopped, only the peer answers.
  expect(seen[seen.length - 1]).toBe('green');
});

/**
 * The instant the load test above can only hit by luck (on 2026-11-05 it lost one
 * connection, "threw ConnectionRefused", and failed a deploy's suite): a connection
 * the kernel has finished accepting for blue, that blue has not picked up yet, when
 * blue closes. The child blocks its thread so nothing is accepted, the test connects,
 * then the child closes blue. Unless net.ipv4.tcp_migrate_req is 1 (infra/deploy-bundle.sh
 * sets it on every CP, tests.yml here) the kernel resets blue's share of them.
 */
const SWAP_WITH_A_FULL_QUEUE = `
const serve = (port, colour) => Bun.serve({ port, reusePort: true, fetch: () => new Response(colour) });
const blue = serve(0, 'blue');
const green = serve(blue.port, 'green');
console.log(blue.port);
Bun.sleepSync(400);
blue.stop();
`;

const askOnce = (port: number) =>
  new Promise<string>((resolve) => {
    const s = net.connect(port, '127.0.0.1');
    let reply = '';
    s.on('connect', () => s.write('GET / HTTP/1.0\r\n\r\n'));
    s.on('data', (d) => (reply += d));
    s.on('end', () => resolve(reply.slice(-5)));
    s.on('error', (e: NodeJS.ErrnoException) => resolve(`lost: ${e.code ?? e.message}`));
  });

test.if(process.platform === 'linux')('a connection queued on the outgoing listener moves to the peer', async () => {
  const child = Bun.spawn([process.execPath, '-e', SWAP_WITH_A_FULL_QUEUE], { stdout: 'pipe' });
  try {
    const { value } = await child.stdout.getReader().read();
    const port = Number(new TextDecoder().decode(value).trim());
    const replies = await Promise.all(Array.from({ length: 64 }, () => askOnce(port)));
    expect(replies.filter((r) => r !== 'green')).toEqual([]);
  } finally {
    child.kill();
  }
});

test('stopping the LAST listener is what breaks it — the test can detect a gap', async () => {
  // A negative control. Without this, the test above could pass because the
  // harness is incapable of observing a dropped request, which is exactly the
  // shape of a monitor that reports healthy because it is looking at nothing.
  const PORT = freePort();
  const only = serve(PORT, 'solo');
  await Bun.sleep(30);
  expect(await (await getFresh(PORT)).text()).toBe('solo');

  await only.stop(true);
  await Bun.sleep(30);

  let refused = false;
  try {
    await getFresh(PORT);
  } catch {
    refused = true;
  }
  expect(refused).toBe(true);
});
