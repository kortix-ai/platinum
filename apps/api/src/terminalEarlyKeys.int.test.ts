// KEYSTROKES TYPED THE INSTANT A TERMINAL OPENS.
//
// On bench (2026-10-16) a client on the control-plane box sent `echo …` right
// after the 101 and the line never reached the shell: 0 of 9. From 36 ms away it
// always arrived. The control plane queued early keystrokes while it dialled the
// host, then flushed them the moment `await Bun.connect({ tls })` resolved — which
// is before the TLS handshake, where Bun's write() returns 0 and discards the
// bytes. terminalUpstream.ts holds them until the PTY is attached instead.
//
// A real WebSocket against the real server, with a fake host-agent on the tunnel
// (see test/terminalEarlyKeysProbe.ts). Hono's app.request() cannot reach this
// path, which is why it went unseen.
import { expect, beforeAll } from 'bun:test';
import { dbTest, DB_READY } from './test/integration';

type Probe = {
  label: string; tunnel: boolean; request: string;
  firstLineDelivered: boolean; lateDelivered: boolean; inOrder: boolean;
  pasteDelivered: boolean | null; sentBeforeReady: number; prompt: boolean;
};
let probes: Probe[] = [];
let stderrTail = '';

beforeAll(async () => {
  if (!DB_READY) return;
  const proc = Bun.spawn({
    cmd: [process.execPath, `${import.meta.dir}/test/terminalEarlyKeysProbe.ts`],
    env: { ...process.env, ADMIN_TOKEN: process.env.ADMIN_TOKEN || 'term-early-test-admin-token' },
    stdout: 'pipe', stderr: 'pipe',
  });
  const [out, err] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  await proc.exited;
  stderrTail = err.slice(-1500);
  probes = out.split('\n').filter((l) => l.startsWith('PROBE ')).map((l) => JSON.parse(l.slice(6)));
}, 90_000);

const probeFor = (label: string) => {
  const p = probes.find((x) => x.label === label);
  if (!p) throw new Error(`no ${label} probe — child output was empty. stderr tail:\n${stderrTail}`);
  return p;
};

dbTest('a line sent in the same tick as the WebSocket open reaches the shell', () => {
  for (const label of ['same-tick', 'same-tick-2']) {
    const p = probeFor(label);
    expect(p.tunnel, `${label}: the CP never dialled the host`).toBe(true);
    expect(p.request).toStartWith('GET /v1/vsock-rpc-pty/');
    expect(p.prompt, `${label}: the shell prompt should reach the client`).toBe(true);
    expect(p.firstLineDelivered, `${label}: the first line was dropped`).toBe(true);
    expect(p.inOrder, `${label}: keystrokes must arrive in the order typed`).toBe(true);
  }
});

dbTest('nothing is sent down the tunnel before the host has upgraded it', () => {
  // Bytes behind the request, ahead of the 101, would be read by the host as part
  // of an HTTP exchange that has not finished. They wait for the PTY instead.
  for (const label of ['same-tick', 'same-tick-2', 'late-client', 'paste']) {
    expect(probeFor(label).sentBeforeReady, label).toBe(0);
  }
});

dbTest('a client that types after the tunnel is up still works', () => {
  const p = probeFor('late-client');
  expect(p.firstLineDelivered).toBe(true);
  expect(p.lateDelivered).toBe(true);
});

dbTest('a 1 MiB paste arrives whole', () => {
  const p = probeFor('paste');
  expect(p.pasteDelivered, 'the tail of a paste larger than one socket write was dropped').toBe(true);
  expect(p.lateDelivered).toBe(true);
});

dbTest('a client that goes while the guest is being connected leaves no shell in it', () => {
  const left = (label: string) => { const { held, timers, connects, guestsLeft, heldAfter, timersAfter } = probeFor(label) as any; return { held, timers, connects, guestsLeft, heldAfter, timersAfter }; };
  // Gone before there is a connection: none is made. Gone while it is made: it is ended.
  expect(left('gone-before')).toEqual({ held: 1, timers: 1, connects: 0, guestsLeft: 0, heldAfter: 0, timersAfter: 0 });
  expect(left('gone-during')).toEqual({ held: 1, timers: 1, connects: 1, guestsLeft: 0, heldAfter: 0, timersAfter: 0 });
});
