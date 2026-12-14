// A second control-plane process for live.crossproc.int.test.ts: the preview gateway's relay
// (liveRelay.ts) in front of one guest's CDP proxy, learning of handoffs only as every process
// but the one that starts them does, from its poll of region_state (DATABASE_URL). It holds the
// agent's connection, and with ?as=control a control link with no handoff of its own.
//
//   GUEST_PORT     the guest's CDP proxy on 127.0.0.1
//   GET /slow?ms=  from now on the answer to each of the poll's statements lands `ms` late (a
//                  slow database, or a slow way to it); 0 turns it off
//
// Prints `ACKKEY <key>` (its ack row in region_state) and `READY <port>` once it serves, then
// `GATE <sandbox> <handoff> <epoch ms>` the moment its relay first holds a handoff, `UNGATE
// <sandbox> <epoch ms>` when it lets go, and `FENCED <epoch ms>` / `UNFENCED <epoch ms>` as it
// starts and stops holding every agent (no read has landed for 8 s, or none yet). On SIGTERM it
// retires its relay as server.ts gracefulShutdown does, prints `RETIRED <true|false> <epoch ms>`
// and exits.

import { forwardSandboxProxyMessage } from '../sandboxProxy';
import { prepareGuestWebSocket } from '../../../edge/src/guestWebSocket';
import { _test, cdpMessage, retireLiveRelay, tagCdpSocket } from './liveRelay';

const guestPort = Number(process.env.GUEST_PORT);
// How long an agent's commands wait for this process's first read (a test shortens it).
if (process.env.AGENT_WAIT_MS) _test.setAgentWaitMs(Number(process.env.AGENT_WAIT_MS));
const out = (line: string) => process.stdout.write(`${line}\n`);
// The poll's statements go to the database at once; their answers land `slow` ms late.
let slow = 0;
const real = _test.makePollDb();
_test.setPollDb({
  async execute(q) {
    const r = await real.execute(q);
    if (slow) await Bun.sleep(slow);
    return r;
  },
});

const cp = Bun.serve<any>({
  port: 0, hostname: '127.0.0.1',
  async fetch(req, srv) {
    const u = new URL(req.url);
    const q = u.searchParams;
    if (u.pathname === '/slow') { slow = Number(q.get('ms') ?? 0); out(`SLOW ${slow} ${Date.now()}`); return new Response('ok'); }
    const sbx = q.get('sbx')!;
    const data: any = { kind: 'sandbox-proxy', sbxId: sbx, previewPort: 3000, pendingFromClient: [], pendingBytes: 0 };
    // ?as=control: a control link with no handoff of its own (the dashboard's viewer); else the agent's.
    await tagCdpSocket(data, q.get('as') === 'control'
      ? { s: sbx, b: 'brw_XP', o: 'org_xp', m: 'control', k: 'lvl_XPDASH', g: 0, x: Math.floor(Date.now() / 1000) + 600 } : undefined);
    try {
      data.prepared = await prepareGuestWebSocket({ hostname: '127.0.0.1', port: guestPort, pathAndQs: '/', headers: {} },
        { maxMessageBytes: 64 << 20, pendingBufferBytes: 16 << 20 }, { log: () => {} });
    } catch (e: any) {
      return new Response('edge refused the upgrade', { status: e?.status ?? 502 });
    }
    return srv.upgrade(req, { data }) ? undefined : new Response('no upgrade', { status: 400 });
  },
  websocket: {
    open(ws) { ws.data.prepared.attach(ws.data.wrapClient?.(ws) ?? ws); },
    message(ws, m) { if (!cdpMessage(ws as any, m as string)) forwardSandboxProxyMessage(ws as any, m as string); },
    drain(ws) { ws.data.prepared?.drain(); },
    close(ws) { try { ws.data.prepared?.close(1000, 'client closed'); } catch { /* gone */ } },
  },
});

// What this process's relay holds, as it changes (its poll is the only way it learns).
const known = new Map<string, string>();
let wasFenced: boolean | null = null;
setInterval(() => {
  const f = _test.fenced();
  if (f !== wasFenced) { wasFenced = f; out(`${f ? 'FENCED' : 'UNFENCED'} ${Date.now()}`); }
  for (const [sbx, r] of _test.gates) if (known.get(sbx) !== r.id) { known.set(sbx, r.id); out(`GATE ${sbx} ${r.id} ${Date.now()}`); }
  for (const sbx of [...known.keys()]) if (!_test.gates.has(sbx)) { known.delete(sbx); out(`UNGATE ${sbx} ${Date.now()}`); }
}, 1);

// As server.ts gracefulShutdown: the relay retires (its ack row says idle, 1 s at most), then the process goes.
process.on('SIGTERM', () => { void retireLiveRelay(1000).then((ok) => { out(`RETIRED ${ok} ${Date.now()}`); process.exit(0); }); });

out(`ACKKEY ${_test.ackKey}`);
out(`READY ${cp.port}`);
