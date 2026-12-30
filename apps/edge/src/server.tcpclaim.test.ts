// THE REAL EDGE (src/server.ts), spawned, judging raw TCP tunnels.
//
// A host edge's :80 answers the internet, and `x-pt-tcp: 1` is a plain header.
// Measured 2026-10-23: a tunnel-shaped upgrade sent straight to a host edge got
// the edge's own route verdict back from EU prod, US prod and Dev; EU and US
// prod edges read Postgres themselves, so a Host header was all a tunnel
// needed. Such a tunnel skipped the CP's connection caps and its meter, and
// could wake a stopped sandbox. These run the shipped server.ts — not a model
// of it — with a route hint (so no database is needed) for a stopped sandbox,
// and read the edge's verdict header: `tcp-claim-*` is the claim refusing,
// anything later means the request got past it. No guest is dialled: the
// sandbox is stopped, and the wake goes to a fake control plane that says no,
// except in the last two tests, which need a machine with a guest address.
import { test, expect, beforeAll, afterAll } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { networkInterfaces } from 'node:os';
import { acceptFor } from './guestWebSocket';
import { signTcpClaim } from './tcpTunnel';

const HINT_KEY = 'tcpclaim-test-hint-key';
const HMAC_KEY = 'tcpclaim-test-edge-hmac-key-0123456789abcdef';
const SHORT = '01m5cj7thefw06b513q5sejpgq';
const HOST = `25565-${SHORT}.sbx.example.com`;
const CLIENT = '203.0.113.7 51234', DST = '198.51.100.1 20001';
// A guest is dialled only at a guest address (upstreamPin.ts: 10.42.x); a Platinum box has one.
const GUEST_IP = Object.values(networkInterfaces()).flat().find((a) => a && a.family === 'IPv4' && /^10\.42\.(?!0\.1$)\d+\.\d+$/.test(a.address))?.address;

type Edge = { port: number; proc: ReturnType<typeof Bun.spawn>; logs: () => string };
let strict: Edge, lenient: Edge;
let cp: ReturnType<typeof Bun.serve>;
const resumes: string[] = [];
/** A wake is refused, unless a test sets what /resume waits for and the row that is running after it. */
let wake: { resumed: () => Promise<void>; row: object } | undefined;
/** The direct ports of this host. */
let bindings: object[] = [];

/** Free on every address, as the edge wants it: a guest can have the port on its own. */
async function freePort(): Promise<number> {
  const l = Bun.listen({ hostname: '0.0.0.0', port: 0, socket: { data() {} } });
  const p = l.port; l.stop(true); return p;
}

async function spawnEdge(extra: Record<string, string>): Promise<Edge> {
  const port = await freePort();
  const proc = Bun.spawn([process.execPath, join(import.meta.dir, 'server.ts')], {
    env: {
      PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '/tmp',
      EDGE_PORT: String(port),
      DATABASE_URL: `postgres://edge:edge@127.0.0.1:${await freePort()}/none`,
      EDGE_HINT_SECRET: HINT_KEY, EDGE_HMAC_SECRET: HMAC_KEY,
      CONTROL_PLANE_URL: `http://127.0.0.1:${cp.port}`, ADMIN_TOKEN: 'tcpclaim-test-admin',
      PT_DIRECT_TCP: '0', AUTO_RESUME_MS: '1000',
      ...extra,
    },
    stdout: 'pipe', stderr: 'pipe',
  });
  let out = '';
  for (const stream of [proc.stdout, proc.stderr] as ReadableStream<Uint8Array>[]) {
    void (async () => { const d = new TextDecoder(); for await (const c of stream) out += d.decode(c); })();
  }
  for (let i = 0; i < 200 && !out.includes('[edge-proxy] listening on'); i++) await Bun.sleep(25);
  if (!out.includes('[edge-proxy] listening on')) throw new Error(`edge did not start:\n${out}`);
  return { port, proc, logs: () => out };
}

/** The edge logs a line before it answers, but the line comes through a pipe of its own, and can come later. */
async function expectLogged(edge: Edge, line: string): Promise<void> {
  for (let i = 0; i < 200 && !edge.logs().includes(line); i++) await Bun.sleep(25);
  expect(edge.logs()).toContain(line);
}

beforeAll(async () => {
  cp = Bun.serve({ port: 0, hostname: '127.0.0.1', async fetch(req) {
    const p = new URL(req.url).pathname;
    if (p.endsWith('/resume')) { resumes.push(p); await wake?.resumed(); }
    if (p.endsWith('/tcp-bindings')) return Response.json({ bindings });
    return wake ? Response.json(wake.row) : new Response('no', { status: 403 });
  } });
  strict = await spawnEdge({ EDGE_TCP_REQUIRE_CLAIM: '1' });
  lenient = await spawnEdge({});
});
afterAll(() => { strict?.proc.kill(); lenient?.proc.kill(); cp?.stop(true); });

const toB64u = (u: Uint8Array) => {
  let s = ''; for (const b of u) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
};
/** A route hint signed as the CP's buildRouteHint signs one: a stopped sandbox, unless told otherwise. */
async function hint(autoResume: boolean, port = 25565, now: object = {}): Promise<Record<string, string>> {
  const payload = btoa(JSON.stringify({
    id: `sbx_${SHORT.toUpperCase()}`, internalIp: '10.42.0.2', ports: [port, 8080], orgId: 'org_t',
    state: 'stopped', deleted: false, autoResume, iat: Math.floor(Date.now() / 1000),
    exposures: { [port]: { public: true, protocol: 'tcp' }, '8080': { public: true } }, ...now,
  }));
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(HINT_KEY), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = toB64u(new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(payload))));
  return { 'x-pt-route': payload, 'x-pt-route-sig': sig };
}

const WS = { connection: 'Upgrade', upgrade: 'websocket', 'sec-websocket-version': '13', 'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==' };
const tunnel = async (autoResume: boolean, claim?: string) => ({
  host: HOST, ...WS, 'x-pt-tcp': '1', 'x-pt-client': CLIENT, 'x-pt-dst': DST, ...(await hint(autoResume)),
  ...(claim ? { 'x-pt-tcp-claim': claim } : {}),
});

/** One raw request; the status and the edge's verdict header. */
function send(port: number, headers: Record<string, string>): Promise<{ status: number; verdict: string | null }> {
  return new Promise((resolve, reject) => {
    let buf = '';
    const timer = setTimeout(() => reject(new Error(`no response in 5 s: ${JSON.stringify(buf)}`)), 5_000);
    Bun.connect({ hostname: '127.0.0.1', port, socket: {
      open(s) { s.write(`GET / HTTP/1.1\r\n${Object.entries(headers).map(([k, v]) => `${k}: ${v}\r\n`).join('')}\r\n`); },
      data(s, b) {
        buf += new TextDecoder().decode(b);
        const end = buf.indexOf('\r\n\r\n');
        if (end < 0) return;
        clearTimeout(timer);
        const head = buf.slice(0, end);
        resolve({ status: Number(head.split(' ')[1]), verdict: head.match(/^x-pt-edge-verdict:\s*(.*)$/im)?.[1]?.trim() ?? null });
        s.end();
      },
      error(_s, e) { clearTimeout(timer); reject(e); },
    } }).catch(reject);
  });
}

test('an unsigned tunnel straight to the edge is refused before the route, and wakes nothing', async () => {
  const before = resumes.length;
  expect(await send(strict.port, await tunnel(true))).toEqual({ status: 404, verdict: 'tcp-claim-missing' });
  // Unfixed, this reached the gate, POSTed /resume for a stopped sandbox and ended `not-running`.
  await Bun.sleep(100);
  expect(resumes.length).toBe(before);
});

test('the CP-signed claim gets a tunnel past the claim — once', async () => {
  const claim = await signTcpClaim(HMAC_KEY, HOST, CLIENT, DST);
  // Past the claim, the gate answers for the stopped sandbox: the claim passed.
  expect(await send(strict.port, await tunnel(false, claim))).toEqual({ status: 404, verdict: 'auto-resume-disabled' });
  // The same headers again, as anyone who read them off the CP → edge leg could send them.
  expect(await send(strict.port, await tunnel(false, claim))).toEqual({ status: 404, verdict: 'tcp-claim-replayed' });
});

test('a stale claim, or one under another key, opens nothing', async () => {
  const stale = await signTcpClaim(HMAC_KEY, HOST, CLIENT, DST, Date.now() - 60_000);
  expect((await send(strict.port, await tunnel(false, stale))).verdict).toBe('tcp-claim-stale');
  const forged = await signTcpClaim('not-the-edge-key', HOST, CLIENT, DST);
  expect((await send(strict.port, await tunnel(false, forged))).verdict).toBe('tcp-claim-bad-sig');
  // Signed for this player but sent for another one.
  const other = await signTcpClaim(HMAC_KEY, HOST, CLIENT, DST);
  expect((await send(strict.port, { ...(await tunnel(false, other)), 'x-pt-client': '198.51.100.9 4444' })).verdict).toBe('tcp-claim-bad-sig');
});

test('ROLLOUT: without EDGE_TCP_REQUIRE_CLAIM an unsigned tunnel is served as before, and logged', async () => {
  expect(await send(lenient.port, await tunnel(false))).toEqual({ status: 404, verdict: 'auto-resume-disabled' });
  await expectLogged(lenient, `[edge-tcp] ${HOST} claim missing (served: EDGE_TCP_REQUIRE_CLAIM is off)`);
  await expectLogged(lenient, '[edge-tcp] tunnel claim logged, not required');
  await expectLogged(strict, '[edge-tcp] tunnel claim REQUIRED, window 30000 ms');
});

test('previews are not tunnels: a WebSocket or HTTP request with no claim is judged as before', async () => {
  const preview = { host: `8080-${SHORT}.sbx.example.com`, ...(await hint(false)) };
  expect((await send(strict.port, { ...preview, ...WS })).verdict).toBe('auto-resume-disabled');
  expect((await send(strict.port, preview)).verdict).toBe('auto-resume-disabled');
});

test.skipIf(!GUEST_IP)('the control plane goes away before the tunnel opens: the guest sees a reset, not a client that finished', async () => {
  let saw: string | undefined;
  const guest = Bun.listen({ hostname: GUEST_IP!, port: 0, socket: { data() {}, close(_s, e: any) { saw = e ? e.code : 'normal end'; } } });
  try {
    const host = `${guest.port}-${SHORT}.sbx.example.com`;
    const client = await Bun.connect({ hostname: '127.0.0.1', port: strict.port, socket: { data() {} } });
    // It leaves while the sandbox wakes: the guest is dialled after that, and the upgrade finds nobody.
    wake = {
      resumed: async () => { client.terminate(); await Bun.sleep(100); },
      row: { id: `sbx_${SHORT.toUpperCase()}`, state: 'running', internal_ip: GUEST_IP, exposed_ports: [guest.port], org_id: 'org_t', metadata: { exposures: { [guest.port]: { public: true, protocol: 'tcp' } } } },
    };
    const headers = { ...(await tunnel(true, await signTcpClaim(HMAC_KEY, host, CLIENT, DST))), host, ...(await hint(true, guest.port)) };
    client.write(`GET / HTTP/1.1\r\n${Object.entries(headers).map(([k, v]) => `${k}: ${v}\r\n`).join('')}\r\n`);
    for (let i = 0; i < 200 && !saw; i++) await Bun.sleep(25);
    expect(saw).toBe('ECONNRESET');
    expect(strict.logs()).not.toContain(`${host} → ${GUEST_IP}:${guest.port} open`);
  } finally { wake = undefined; guest.stop(true); }
});

// A deploy replaces the edge, and what it still holds goes with it. Its sockets are closed then, which looks like a normal end.
test.skipIf(!GUEST_IP)('the edge is replaced: a program or a client whose stream is not complete sees an error. A silent program that has only not read all of it yet gets the rest', async () => {
  const MiB = 1 << 20, stops: Array<() => void> = [];
  type Raw = import('bun').Socket<unknown>;
  /** One end of a TCP connection: it says something and counts what it gets. */
  const side = (says = 'abc') => {
    const saw = { got: 0, end: '' }, me = { saw, socket: undefined as unknown as Raw };
    return Object.assign(me, { on: { open(s: Raw) { me.socket = s; if (says) s.write(says); }, data(_s: Raw, b: Buffer) { saw.got += b.byteLength; }, close(_s: Raw, e?: any) { saw.end = e ? e.code : 'normal end'; } } });
  };
  /** A program in the sandbox that reads nothing until the edge is gone. For a preview it answers the handshake first. */
  const program = ({ preview = false, says = 'abc' } = {}) => {
    const me = side(says), start = (s: Raw) => { me.on.open(s); s.pause(); };
    let head = '';
    const l = Bun.listen({ hostname: GUEST_IP!, port: 0, socket: { ...me.on, open(s) { if (!preview) start(s); }, data(s, b) {
      if (!preview || head.endsWith('\r\n\r\n')) return me.on.data(s, b);
      head += b.toString('latin1');
      if (!head.endsWith('\r\n\r\n')) return;
      s.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${acceptFor(/sec-websocket-key: (\S+)/i.exec(head)![1]!)}\r\n\r\n`);
      s.write(new Uint8Array([0x81, 3]));   // a message of three bytes
      start(s);
    } } });
    stops.push(() => l.stop(true));
    return Object.assign(me, { port: l.port });
  };
  const long = program(), preview = program({ preview: true }), short = [program({ says: '' }), program({ preview: true, says: '' })] as const, open = program();
  const direct = program(), player = side(), publicPort = await freePort();
  bindings = [{ sbx_id: `sbx_${SHORT.toUpperCase()}`, port: direct.port, public_port: publicPort, internal_ip: GUEST_IP, state: 'running', auto_resume: false, proxy_protocol: false }];
  const edge = await spawnEdge({ PT_DIRECT_TCP: '1' });
  stops.push(() => edge.proc.kill(9));
  try {
    const dial = async (port: number, tcp: boolean) => {
      const ws = new WebSocket(`ws://127.0.0.1:${edge.port}/`, { headers: {
        host: `${port}-${SHORT}.sbx.example.com`, ...(tcp && { 'x-pt-tcp': '1' }),
        ...(await hint(false, port, { state: 'running', internalIp: GUEST_IP, ports: [port], exposures: { [port]: { public: true, ...(tcp && { protocol: 'tcp' }) } } })),
      } } as any);
      const saw = { said: '', code: 0 }, closed = new Promise<void>((resolve) => { ws.onclose = (e) => { saw.code = e.code; resolve(); }; });
      ws.binaryType = 'arraybuffer';
      ws.onmessage = (m) => { saw.said += typeof m.data === 'string' ? m.data : new TextDecoder().decode(m.data); };
      await new Promise<void>((resolve, reject) => { ws.onopen = () => resolve(); void closed.then(() => reject(new Error(`not opened: ${edge.logs()}`))); });
      return { ws, saw, closed };
    };
    /** Four messages. The client is told that it has closed before the edge has read them. */
    const upload = async (port: number, size: number, tcp: boolean) => {
      const { ws } = await dial(port, tcp);
      for (let i = 0; i < 4; i++) { ws.send(new Uint8Array(size / 4)); await Bun.sleep(5); }
      ws.close(1000);
    };
    /** Only the client that stays is left (1: open, 8: it has finished), and the end for the short ones is with the kernel, behind bytes that they have no room for (4). */
    const ready = () => {
      const rows = ['tcp', 'tcp6'].flatMap((t) => readFileSync(`/proc/net/${t}`, 'latin1').split('\n')).map((row) => /:(\w+) \w+:(\w+) 0([148]) /.exec(row)?.slice(1).map((x) => parseInt(x, 16)) ?? []);
      return rows.filter(([own, , state]) => own === edge.port && state !== 4).length === 1 && short.every(({ port }) => rows.some(([, other, state]) => other === port && state === 4));
    };
    const stays = await dial(open.port, true);
    stays.ws.send('abc');
    for (let i = 0; i < 200 && !edge.logs().includes(`listening :${publicPort}`); i++) await Bun.sleep(25);
    await Promise.all([
      upload(long.port, 12 * MiB, true), upload(preview.port, 12 * MiB, false), upload(short[0].port, 256 * 1024, true), upload(short[1].port, 256 * 1024, false),
      Bun.connect({ hostname: '127.0.0.1', port: publicPort, socket: player.on }),
    ]);
    for (let i = 0; i < 200 && !(player.saw.got && stays.saw.said && ready()); i++) await Bun.sleep(25);
    edge.proc.kill('SIGTERM');
    expect(await edge.proc.exited).toBe(0);
    const all = [long, preview, ...short, open, direct];
    for (const { socket } of all) socket.resume();
    for (let i = 0; i < 400 && ![player, ...all].every((x) => x.saw.end); i++) await Bun.sleep(25);
    await stays.closed;
    const cut = ({ saw: { got, end } }: typeof long) => ({ got: got > 0 && got < 12 * MiB, end });
    expect({ long: cut(long), preview: cut(preview), short: short.map((x) => x.saw), open: open.saw, stays: stays.saw, direct: direct.saw, player: player.saw }).toEqual({
      long: { got: true, end: 'ECONNRESET' }, preview: { got: true, end: 'ECONNRESET' },
      short: [0, 4 * 14 + 8].map((frames) => ({ got: 256 * 1024 + frames, end: 'normal end' })),
      open: { got: 3, end: 'ECONNRESET' }, stays: { said: 'abc', code: 1012 }, direct: { got: 3, end: 'ECONNRESET' }, player: { got: 3, end: 'ECONNRESET' },
    });
  } finally { bindings = []; for (const stop of stops) stop(); }
}, 30_000);
