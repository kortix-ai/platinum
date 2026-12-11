// A host edge's control-plane TLS certificate (edgeTls.ts recordEdgeTls), against a real Postgres
// and a real TLS listener on the host's address:
//   - pinned only after this CP completed a handshake with it there, stored on the host's own row
//     beside every other metadata key, and read back by the real route query as the pin the leg dials;
//   - a certificate the port does not serve, or a port nobody serves, is not pinned (409) and the
//     row keeps what it had; a renewal replaces the pin;
//   - a withdrawal removes it.
import { expect, beforeAll, afterAll } from 'bun:test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type postgres from 'postgres';

process.env.PT_SBX_DOMAIN ??= 'sbx-edgetls-int.example';

const { dbTest, intPg, DB_READY } = await import('./test/integration');
const { makeOrg, makeTemplate, makeHost, makeSandbox, cleanupOrg } = await import('./test/factories');
const { recordEdgeTls } = await import('./edgeTls');
const { resolveSandboxTcpUpstream } = await import('./sandboxProxy');
const { forgetPreviewRoute } = await import('./previewRouteCache');
const config = await import('./config');
const { CP_TLS_NAME, loadOrMakeIdentity } = await import('../../edge/src/cpTls');

const ulidish = () => 'sbx_01K' + Array.from({ length: 23 }, () => '0123456789ABCDEFGHJKMNPQRSTVWXYZ'[Math.floor(Math.random() * 32)]).join('');
const identity = () => loadOrMakeIdentity(mkdtempSync(join(tmpdir(), 'pt-edgetls-int-')));
const served = identity();      // what the host's listener serves
const renewed = identity();     // the next one (another key: a fresh pin either way)
const listener = (id: { certPem: string; keyPem: string }) =>
  Bun.serve({ hostname: '127.0.0.1', port: 0, tls: { cert: id.certPem, key: id.keyPem }, fetch: () => new Response('ok') });

let pg: ReturnType<typeof postgres> | null = null;
let org = '', tpl = '', host = '', sbx = '';
let first: ReturnType<typeof listener>, second: ReturnType<typeof listener>;

beforeAll(async () => {
  first = listener(served); second = listener(renewed);
  if (!DB_READY) return;
  pg = intPg(2);
  org = await makeOrg(pg as any);
  tpl = await makeTemplate(pg as any);
  host = await makeHost(pg as any, { state: 'ready' });
  await pg`UPDATE hosts SET public_ip = '127.0.0.1', metadata = ${pg.json({ edgeOk: true, cordoned: false })} WHERE id = ${host}`;
  sbx = await makeSandbox(pg as any, { orgId: org, templateId: tpl, hostId: host }, { id: ulidish() });
  await pg`UPDATE sandboxes SET metadata = ${pg.json({ exposures: { '25565': { public: true, protocol: 'tcp', public_port: 30777 } } })},
                                exposed_ports = ${pg.json([25565])} WHERE id = ${sbx}`;
});

afterAll(async () => {
  first?.stop(true); second?.stop(true);
  if (!pg) return;
  config.__setConfigValueForTest('flags.edge_tls', undefined);
  await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id = ${sbx}`;
  await pg`DELETE FROM sandboxes WHERE id = ${sbx}`;
  await pg`DELETE FROM hosts WHERE id = ${host}`;
  await cleanupOrg(pg as any, org);
  await pg.end();
});

const pinOf = async () => (await pg!`SELECT metadata FROM hosts WHERE id = ${host}`)[0]!.metadata as Record<string, any>;
const leg = async () => { forgetPreviewRoute(sbx); return resolveSandboxTcpUpstream(sbx, 25565, 30777, '198.51.100.7'); };

dbTest('pinned once this CP completed a handshake on the host\'s address; read back by the route as the pin', async () => {
  const r = await recordEdgeTls(host, { cert: served.certPem, port: first.port! }, 80);
  expect(r.status).toBe(200);
  // What the route audits: the key's hash prefix and the port, never the certificate.
  expect(r.audit).toEqual({ action: 'host.edge_tls.pinned', metadata: {
    spki: served.spki.slice(0, 16), port: first.port, not_after: r.body.not_after, changed: true, prev_spki: null } });
  expect(JSON.stringify(r.audit)).not.toContain('BEGIN CERTIFICATE');
  const md = await pinOf();
  expect(md.edgeOk).toBe(true);
  expect(md.cordoned).toBe(false);
  expect(md.edgeTls).toMatchObject({ port: first.port, cert: served.certPem, spki: served.spki });

  config.__setConfigValueForTest('flags.edge_tls', 'prefer');
  expect(await leg()).toMatchObject({ ok: true, url: `wss://127.0.0.1:${first.port}/`, tls: { ca: served.certPem, serverName: CP_TLS_NAME } });
});

dbTest('a certificate the port does not serve, or a port nobody serves, is not pinned: the row keeps the last pin', async () => {
  // The renewed certificate published for the port that still serves the old one.
  const wrong = await recordEdgeTls(host, { cert: renewed.certPem, port: first.port! }, 80);
  expect(wrong.status).toBe(409);
  // The host is told no more than that: the handshake's detail stays in the CP's log.
  expect(String(wrong.body.error)).not.toContain('DEPTH_ZERO');
  const closed = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data() {} } });
  const nobody = closed.port; closed.stop(true);
  const none = await recordEdgeTls(host, { cert: renewed.certPem, port: nobody }, 80);
  expect(none.status).toBe(409);
  expect((await pinOf()).edgeTls).toMatchObject({ port: first.port, spki: served.spki });
  expect((await recordEdgeTls(host, { cert: served.certPem, port: 80 }, 80)).status).toBe(400);
  expect((await recordEdgeTls('host_does_not_exist', { cert: served.certPem, port: first.port! }, 80)).status).toBe(404);

  // Served where it is published: replaces the pin.
  expect((await recordEdgeTls(host, { cert: renewed.certPem, port: second.port! }, 80)).status).toBe(200);
  expect(await leg()).toMatchObject({ ok: true, url: `wss://127.0.0.1:${second.port}/`, tls: { ca: renewed.certPem } });
});

dbTest('a peer that accepts TCP and never answers the handshake: refused within the bound, the dial-back socket closed', async () => {
  // Counts the connections that sent a TLS ClientHello (0x16): anything else on this machine that
  // probes a listening port (a port scanner's `HEAD /`) is not the CP's dial-back.
  let open = 0;
  const tarpit = Bun.listen<{ tls?: boolean }>({ hostname: '127.0.0.1', port: 0, socket: {
    data(sock, d) { if (!sock.data?.tls && d[0] === 0x16) { sock.data = { tls: true }; open++; } },
    close(sock) { if (sock.data?.tls) open--; },
  } });
  try {
    const t0 = Date.now();
    const r = await recordEdgeTls(host, { cert: served.certPem, port: tarpit.port }, 80);
    expect(r.status).toBe(409);
    expect(Date.now() - t0).toBeLessThan(7_000);
    for (let i = 0; i < 100 && open > 0; i++) await new Promise((res) => setTimeout(res, 20));
    expect(open).toBe(0);
  } finally { tarpit.stop(true); }
}, 15_000);

dbTest('a withdrawal removes the pin and nothing else; under require the host then gets no leg', async () => {
  const w = await recordEdgeTls(host, { withdraw: true }, 80);
  expect(w).toEqual({ status: 200, body: { ok: true, withdrawn: true },
    audit: { action: 'host.edge_tls.withdrawn', metadata: { withdrawn: true, prev_spki: renewed.spki.slice(0, 16) } } });
  const md = await pinOf();
  expect(md.edgeTls).toBeUndefined();
  expect(md.edgeOk).toBe(true);
  expect((await recordEdgeTls(host, { withdraw: true }, 80)).body.withdrawn).toBe(false);
  config.__setConfigValueForTest('flags.edge_tls', 'require');
  expect(await leg()).toEqual({ ok: false, reason: 'edge-tls-unavailable' });
  config.__setConfigValueForTest('flags.edge_tls', 'prefer');
  expect(await leg()).toMatchObject({ ok: true, url: 'ws://127.0.0.1:80/' });
});
