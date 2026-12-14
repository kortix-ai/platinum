// THE REAL EDGE (src/server.ts), spawned with its control-plane TLS listener (cpTls.ts): the
// control plane's preview leg, encrypted. The listener serves the proxy's own handlers, so a
// request over it meets the same peer gate, route lookup and verdicts as one on :80; the edge
// publishes the certificate it serves to the control plane, with its host key, once bound.
// A fake Postgres (fakePostgres.fixture.ts) answers the edge's real queries; no guest is dialled.
import { test, expect, beforeAll, afterAll } from 'bun:test';
import { mkdtempSync, readFileSync } from 'node:fs';
import { networkInterfaces, tmpdir } from 'node:os';
import { join } from 'node:path';
import { startFakePostgres, TEXT } from './fakePostgres.fixture';
import { CP_TLS_NAME, loadOrMakeIdentity } from './cpTls';

const LAN = Object.values(networkInterfaces()).flat().find((a) => a && a.family === 'IPv4' && !a.internal)?.address;
let pg: ReturnType<typeof startFakePostgres>;
let cp: ReturnType<typeof Bun.serve>;
const published: Array<{ path: string; auth: string | null; body: any }> = [];
type Edge = { port: number; tlsPort: number; dir: string; proc: ReturnType<typeof Bun.spawn>; logs: () => string };
const edges: Edge[] = [];

async function freePort(): Promise<number> {
  const l = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data() {} } });
  const p = l.port; l.stop(true); return p;
}

async function spawnEdge(extra: Record<string, string>, tls: boolean): Promise<Edge> {
  const [port, tlsPort] = [await freePort(), await freePort()];
  const dir = mkdtempSync(join(tmpdir(), 'pt-edge-cptls-'));
  const proc = Bun.spawn([process.execPath, join(import.meta.dir, 'server.ts')], {
    env: {
      PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '/tmp',
      EDGE_PORT: String(port),
      DATABASE_URL: `postgres://edge:edge@127.0.0.1:${pg.port}/platinum`,
      EDGE_HINT_SECRET: 'cptls-hint', EDGE_HMAC_SECRET: 'cptls-test-edge-hmac-key-0123456789abcdef',
      CONTROL_PLANE_URL: `http://127.0.0.1:${cp.port}`, ADMIN_TOKEN: 'per-host-key',
      PT_DIRECT_TCP: '0',
      ...(tls ? { EDGE_CP_TLS_PORT: String(tlsPort), EDGE_CP_TLS_DIR: dir } : {}),
      ...extra,
    },
    stdout: 'pipe', stderr: 'pipe',
  });
  let out = '';
  for (const stream of [proc.stdout, proc.stderr] as ReadableStream<Uint8Array>[]) {
    void (async () => { const d = new TextDecoder(); for await (const c of stream) out += d.decode(c); })();
  }
  const ready = tls ? '[edge-cp-tls] listening on' : '[edge-cp-tls] control-plane TLS listener off';
  for (let i = 0; i < 300 && !out.includes(ready); i++) await Bun.sleep(25);
  if (!out.includes(ready)) throw new Error(`edge did not start:\n${out}`);
  const e = { port, tlsPort, dir, proc, logs: () => out };
  edges.push(e);
  return e;
}

/** One raw request; over TLS pinned to `ca` when given. Status and verdict, or the TLS failure. */
function send(opts: { port: number; host: string; from?: string; ca?: string; serverName?: string }): Promise<{ status: number; verdict: string | null } | { tls: string }> {
  return new Promise((resolve, reject) => {
    let buf = '';
    const timer = setTimeout(() => reject(new Error(`no response in 5 s: ${JSON.stringify(buf)}`)), 5_000);
    const req = `GET / HTTP/1.1\r\nhost: ${opts.host}\r\nconnection: close\r\n\r\n`;
    Bun.connect({
      hostname: opts.from ?? '127.0.0.1', port: opts.port,
      ...(opts.ca ? { tls: { ca: opts.ca, serverName: opts.serverName ?? CP_TLS_NAME, rejectUnauthorized: true } } : {}),
      socket: {
        open(s) { if (!opts.ca) s.write(req); },
        handshake(s, ok, err) {
          if (!ok) { clearTimeout(timer); resolve({ tls: String((err as any)?.code ?? err) }); s.end(); return; }
          s.write(req);
        },
        data(s, b) {
          buf += new TextDecoder().decode(b);
          const end = buf.indexOf('\r\n\r\n');
          if (end < 0) return;
          clearTimeout(timer);
          const head = buf.slice(0, end).split('\r\n');
          const verdict = head.find((l) => l.toLowerCase().startsWith('x-pt-edge-verdict:'))?.split(':')[1]?.trim() ?? null;
          resolve({ status: Number(head[0]!.split(' ')[1]), verdict });
          s.end();
        },
        error(_s, e) { clearTimeout(timer); reject(e); },
      },
    }).catch(reject);
  });
}

let gated: Edge, plain: Edge;
beforeAll(async () => {
  if (!LAN) throw new Error('this test needs a non-loopback IPv4 address on this machine to stand in for an outside peer');
  pg = startFakePostgres((sql) => {
    if (/FROM sandboxes/.test(sql)) return { columns: [{ name: 'id', type: TEXT }], rows: [] };
    if (/token_revocations/.test(sql)) return { columns: [{ name: 'token', type: TEXT }], rows: [] };
    return { columns: [], rows: [] };
  });
  cp = Bun.serve({ port: 0, hostname: '127.0.0.1', async fetch(req) {
    const path = new URL(req.url).pathname;
    if (path.endsWith('/edge-tls')) published.push({ path, auth: req.headers.get('authorization'), body: await req.json() });
    return Response.json({ ok: true });
  } });
  [gated, plain] = await Promise.all([
    // Only loopback (this host) and the CP's address may use the edge, on either listener.
    spawnEdge({ EDGE_PEER_GATE: 'enforce', EDGE_TRUSTED_PEERS: '192.0.2.10' }, true),
    spawnEdge({}, false),
  ]);
  for (let i = 0; i < 200 && !published.length; i++) await Bun.sleep(10);
});
afterAll(() => { for (const e of edges) e.proc.kill(); cp?.stop(true); pg?.stop(); });

const SBX = '8080-01k7aaaaaaaaaaaaaaaaaaaaaa.eu-west.sbx.example';

test('the edge publishes the certificate it serves, on its TLS port, with its host key', () => {
  expect(published).toHaveLength(1);
  expect(published[0]!.path).toBe('/internal/hosts/self/edge-tls');
  expect(published[0]!.auth).toBe('Bearer per-host-key');
  expect(published[0]!.body).toEqual({ cert: readFileSync(join(gated.dir, 'cert.pem'), 'utf8'), port: gated.tlsPort });
  expect(gated.logs()).toContain(`[edge-cp-tls] listening on :${gated.tlsPort}`);
});

test('a request over the pinned TLS leg is the proxy\'s own: same route lookup, same verdict as :80', async () => {
  const ca = published[0]!.body.cert as string;
  expect(await send({ port: gated.tlsPort, host: SBX, ca })).toEqual({ status: 404, verdict: 'no-such-sandbox' });
  expect(await send({ port: gated.port, host: SBX })).toEqual({ status: 404, verdict: 'no-such-sandbox' });
  expect(await send({ port: gated.tlsPort, host: 'not-a-sandbox', ca })).toEqual({ status: 404, verdict: 'host-format' });
});

test('the peer gate holds on the TLS listener too', async () => {
  const ca = published[0]!.body.cert as string;
  expect(await send({ port: gated.tlsPort, host: SBX, from: LAN, ca })).toEqual({ status: 404, verdict: 'peer-not-trusted' });
});

test('a client pinning another certificate, or another name, gets no HTTP at all', async () => {
  const other = loadOrMakeIdentity(mkdtempSync(join(tmpdir(), 'pt-edge-cptls-other-')));
  expect(await send({ port: gated.tlsPort, host: SBX, ca: other.certPem })).toEqual({ tls: 'DEPTH_ZERO_SELF_SIGNED_CERT' });
  expect(await send({ port: gated.tlsPort, host: SBX, ca: published[0]!.body.cert, serverName: 'evil.example' })).toEqual({ tls: 'ERR_TLS_CERT_ALTNAME_INVALID' });
});

test('without EDGE_CP_TLS_PORT nothing listens and nothing is published; :80 is unchanged', async () => {
  expect(plain.logs()).toContain('control-plane TLS listener off');
  expect(published).toHaveLength(1);
  expect(await send({ port: plain.port, host: SBX })).toEqual({ status: 404, verdict: 'no-such-sandbox' });
  await expect(send({ port: plain.tlsPort, host: SBX, ca: published[0]!.body.cert })).rejects.toBeDefined();
});
