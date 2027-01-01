// The host edge's control-plane TLS listener (cpTls.ts): its key and certificate, the port it may
// take, the publish to the control plane, and the WebSocket leg the control plane dials over it
// (guestWebSocket.ts `tls`), which must write nothing to a peer whose certificate is not the pin.
import { test, expect, afterAll } from 'bun:test';
import { X509Certificate, createPrivateKey, createPublicKey } from 'node:crypto';
import { mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CP_TLS_NAME, CP_TLS_VALID_MS, RENEW_BEFORE_MS, cpTlsPort, loadOrMakeIdentity, makeCpTlsPublisher, startCpTlsListener } from './cpTls';
import { spkiSha256 } from './csr';
import { EdgeTlsUnverified, isCertificateFailure, prepareGuestWebSocket } from './guestWebSocket';
import { createWsBudget } from './wsBudget';

const DAY = 86400_000;
const tmp = () => mkdtempSync(join(tmpdir(), 'pt-cptls-'));
const LIMITS = { maxMessageBytes: 1024 * 1024, answerMs: 10_000 };

test('a new key (0600) and a self-signed CA:TRUE certificate for the one name, which openssl verifies', () => {
  const dir = tmp();
  const id = loadOrMakeIdentity(dir);
  expect(id.made).toBe('new');
  expect(statSync(join(dir, 'key.pem')).mode & 0o777).toBe(0o600);
  const x = new X509Certificate(readFileSync(join(dir, 'cert.pem'), 'utf8'));
  expect(x.ca).toBe(true);
  expect(x.subjectAltName).toBe(`DNS:${CP_TLS_NAME}`);
  expect(x.verify(x.publicKey)).toBe(true);
  expect(spkiSha256(x.publicKey)).toBe(spkiSha256(createPublicKey(createPrivateKey(id.keyPem))));
  expect(Date.parse(x.validTo) - Date.now()).toBeGreaterThan(CP_TLS_VALID_MS - 2 * DAY);
  const v = Bun.spawnSync(['openssl', 'verify', '-CAfile', join(dir, 'cert.pem'), join(dir, 'cert.pem')]);
  expect(v.stdout.toString().trim()).toBe(`${join(dir, 'cert.pem')}: OK`);
});

test('kept across restarts; renewed with the same key near expiry (a new pin: the CP is sent it right after the bind)', async () => {
  const dir = tmp();
  const first = loadOrMakeIdentity(dir);
  const again = loadOrMakeIdentity(dir);
  expect(again.made).toBe('kept');
  expect(again.certPem).toBe(first.certPem);
  // At the renewal edge: a new certificate, same key.
  const renewed = loadOrMakeIdentity(dir, first.notAfter - RENEW_BEFORE_MS + DAY);
  expect(renewed.made).toBe('renewed');
  expect(renewed.certPem).not.toBe(first.certPem);
  expect(renewed.spki).toBe(first.spki);
  expect(renewed.keyPem).toBe(first.keyPem);
  expect(new X509Certificate(renewed.certPem).subjectAltName).toBe(`DNS:${CP_TLS_NAME}`);
  // A key file that is not an EC P-256 key is replaced, and its certificate with it.
  writeFileSync(join(dir, 'key.pem'), 'not a key');
  const fresh = loadOrMakeIdentity(dir);
  expect(fresh.made).toBe('new');
  expect(fresh.spki).not.toBe(first.spki);
});

test('the port: unset is off; SSH, vsock-rpc, :80 and the edge\'s own ports are refused', () => {
  expect(cpTlsPort({}, [80])).toEqual({ port: 0 });
  expect(cpTlsPort({ EDGE_CP_TLS_PORT: 'off' }, [80])).toEqual({ port: 0 });
  expect(cpTlsPort({ EDGE_CP_TLS_PORT: '18443' }, [80, 443])).toEqual({ port: 18443 });
  for (const p of ['22', '80', '18048', '443', '8080']) {
    const r = cpTlsPort({ EDGE_CP_TLS_PORT: p }, [8080, 443]);
    expect(r.port).toBe(0);
    expect(r.problem).toContain('refused');
  }
  expect(cpTlsPort({ EDGE_CP_TLS_PORT: 'x1' }, []).problem).toContain('not a port');
  expect(cpTlsPort({ EDGE_CP_TLS_PORT: '70000' }, []).problem).toContain('out of range');
});

test('published to the CP with the host key only after the listener is bound; withdrawn when the bind fails', async () => {
  const posts: Array<{ auth: string | null; body: any }> = [];
  const cp = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(req) {
    posts.push({ auth: req.headers.get('authorization'), body: await req.json() });
    return Response.json({ ok: true });
  } });
  try {
    const dir = tmp();
    let bound: ReturnType<typeof Bun.serve> | undefined;
    const port = startCpTlsListener({
      env: { EDGE_CP_TLS_PORT: '18443', EDGE_CP_TLS_DIR: dir }, otherPorts: [80],
      // The test binds an ephemeral port in place of 18443.
      serve: (_p, tls) => (bound = Bun.serve({ hostname: '127.0.0.1', port: 0, tls, fetch: () => new Response('ok') })),
      cpBase: `http://127.0.0.1:${cp.port}`, cpToken: 'host-key', cpConfigured: true, log: () => {},
    });
    expect(port).toBe(bound!.port!);
    for (let i = 0; i < 100 && !posts.length; i++) await Bun.sleep(10);
    expect(posts).toHaveLength(1);
    expect(posts[0]!.auth).toBe('Bearer host-key');
    expect(posts[0]!.body).toEqual({ cert: readFileSync(join(dir, 'cert.pem'), 'utf8'), port: bound!.port });
    bound!.stop(true);

    const errors: string[] = [];
    let binds = 0;
    const none = startCpTlsListener({
      env: { EDGE_CP_TLS_PORT: '18443', EDGE_CP_TLS_DIR: tmp() }, otherPorts: [80],
      serve: () => { binds++; throw Object.assign(new Error('address in use'), { code: 'EADDRINUSE' }); },
      cpBase: `http://127.0.0.1:${cp.port}`, cpToken: 'host-key', cpConfigured: true, log: () => {}, error: (l) => errors.push(l),
      bindRetries: 2, bindRetryMs: 10,
    });
    expect(none).toBe(0);
    expect(errors.join('\n')).toContain('could not listen on :18443');
    // Tried again before giving up: the first failure withdraws nothing.
    expect(posts).toHaveLength(1);
    for (let i = 0; i < 100 && posts.length < 2; i++) await Bun.sleep(10);
    expect(binds).toBe(3);
    expect(errors.join('\n')).toContain('the control-plane TLS listener is off');
    expect(posts).toHaveLength(2);
    expect(posts[1]!.body).toEqual({ withdraw: true });

    // Turned off on a host that had a certificate: withdrawn. Never had one: no call at all.
    startCpTlsListener({ env: { EDGE_CP_TLS_DIR: dir }, otherPorts: [80], serve: () => { throw new Error('not called'); },
      cpBase: `http://127.0.0.1:${cp.port}`, cpToken: 'host-key', cpConfigured: true, log: () => {} });
    for (let i = 0; i < 100 && posts.length < 3; i++) await Bun.sleep(10);
    expect(posts).toHaveLength(3);
    expect(posts[2]!.body).toEqual({ withdraw: true });
    startCpTlsListener({ env: { EDGE_CP_TLS_DIR: tmp() }, otherPorts: [80], serve: () => { throw new Error('not called'); },
      cpBase: `http://127.0.0.1:${cp.port}`, cpToken: 'host-key', cpConfigured: true, log: () => {} });
    await Bun.sleep(100);
    expect(posts).toHaveLength(3);
  } finally { cp.stop(true); }
});

test('a refused publish is said once and answered as such', async () => {
  const lines: string[] = [];
  const pub = makeCpTlsPublisher({
    cpBase: 'http://cp.invalid', cpToken: 't', port: 18443, certPem: 'x', log: (l) => lines.push(l),
    fetchImpl: (async () => new Response('`self` needs a per-host key', { status: 400 })) as any,
  });
  expect(await pub.publish()).toBe('refused');
  expect(await pub.publish()).toBe('refused');
  expect(lines).toHaveLength(1);
  expect(lines[0]).toContain('refused the certificate: 400');
});

// ── The WebSocket leg over the pinned listener ──────────────────────────────
const hostDir = tmp(), otherDir = tmp();
const host = loadOrMakeIdentity(hostDir), other = loadOrMakeIdentity(otherDir);
let upgrades = 0;
const wsEdge = Bun.serve<{ bye: boolean }>({
  hostname: '127.0.0.1', port: 0, tls: { cert: host.certPem, key: host.keyPem },
  fetch(req, srv) { upgrades++; return srv.upgrade(req, { data: { bye: req.url.endsWith('/bye') } }) ? undefined : new Response('no', { status: 400 }); },
  websocket: { open(ws) { if (ws.data.bye) { ws.send('last words'); ws.close(1000, 'bye'); } }, message(ws, m) { if (m === 'flood') for (let i = 0; i < 40; i++) ws.send(new Uint8Array(100_000)); else ws.send(`echo:${m}`); } },
});
afterAll(() => wsEdge.stop(true));

function client() {
  const got: string[] = [];
  return { got, c: { data: {} as any, send(d: any) { got.push(typeof d === 'string' ? d : `bytes:${d.byteLength}`); return 1; }, close() {}, getBufferedAmount: () => 0 } };
}

test('the control plane\'s WebSocket leg: wss to the pinned certificate opens and relays', async () => {
  const prepared = await prepareGuestWebSocket(
    { hostname: '127.0.0.1', port: wsEdge.port!, pathAndQs: '/ws', headers: {}, host: '8080-x.sbx.example', tls: { ca: host.certPem, serverName: CP_TLS_NAME } },
    LIMITS, { budget: createWsBudget({ maxBytes: 64 * 1024 * 1024, maxPerSandboxBytes: 16 * 1024 * 1024 }), sandboxKey: 's', log: () => {} },
  );
  const { got, c } = client();
  prepared.attach(c as any);
  (c.data.upstream as WebSocket).send('hello');
  for (let i = 0; i < 200 && !got.length; i++) await Bun.sleep(10);
  expect(got).toEqual(['echo:hello']);
  prepared.close(1000, 'done');
});

test('a client that is backed up and leaves: the TLS leg behind it closes and gives its memory back', async () => {
  const budget = createWsBudget({ maxBytes: 64 * 1024 * 1024, maxPerSandboxBytes: 16 * 1024 * 1024 });
  let gone = false;
  const connect = ((o: Bun.TCPSocketConnectOptions<unknown>) => Bun.connect<unknown>({
    ...o, socket: { ...o.socket, close(s, e) { gone = true; o.socket.close!(s, e); } },
  })) as typeof Bun.connect;
  const prepared = await prepareGuestWebSocket(
    { hostname: '127.0.0.1', port: wsEdge.port!, pathAndQs: '/ws', headers: {}, tls: { ca: host.certPem, serverName: CP_TLS_NAME } },
    LIMITS, { budget, sandboxKey: 's', connect, log: () => {} },
  );
  const { got, c } = client();
  const send = c.send;
  c.send = (d: any) => { send(d); return -1; };   // queued under backpressure: the leg stops reading the edge
  prepared.attach(c as any);
  (c.data.upstream as WebSocket).send('flood');
  for (let i = 0; i < 200 && !got.length; i++) await Bun.sleep(10);
  expect(got).toEqual(['bytes:100000']);
  expect(budget.diagnostics().heldBytes).toBeGreaterThan(0);
  prepared.close(1001, 'client left');
  for (let i = 0; i < 200 && !gone; i++) await Bun.sleep(10);
  expect({ gone, held: budget.diagnostics().heldBytes }).toEqual({ gone: true, held: 0 });
});

test('a message and a close sent with the 101 arrive over TLS too, however late the client is attached', async () => {
  for (const late of [0, 50]) {
    const prepared = await prepareGuestWebSocket(
      { hostname: '127.0.0.1', port: wsEdge.port!, pathAndQs: '/bye', headers: {}, tls: { ca: host.certPem, serverName: CP_TLS_NAME } },
      LIMITS, { log: () => {} },
    );
    if (late) await Bun.sleep(late);
    const { got, c } = client();
    prepared.attach({ ...c, close(code: number, reason: string) { got.push(`${code} ${reason}`); } } as any);
    for (let i = 0; i < 200 && got.length < 2; i++) await Bun.sleep(10);
    expect(got).toEqual(['last words', '1000 bye']);
  }
});

test('a certificate that is not the pin: refused before the WebSocket handshake is written', async () => {
  const before = upgrades;
  const err = await prepareGuestWebSocket(
    { hostname: '127.0.0.1', port: wsEdge.port!, pathAndQs: '/ws', headers: { authorization: 'Bearer secret' }, tls: { ca: other.certPem, serverName: CP_TLS_NAME } },
    LIMITS, { log: () => {} },
  ).then(() => null, (e) => e);
  expect(err).toBeInstanceOf(EdgeTlsUnverified);
  expect((err as EdgeTlsUnverified).code).toBe('DEPTH_ZERO_SELF_SIGNED_CERT');
  await Bun.sleep(50);
  expect(upgrades).toBe(before);
  // The right certificate under another name is refused too.
  const named = await prepareGuestWebSocket(
    { hostname: '127.0.0.1', port: wsEdge.port!, pathAndQs: '/ws', headers: {}, tls: { ca: host.certPem, serverName: 'api.platinum.dev' } },
    LIMITS, { log: () => {} },
  ).then(() => null, (e) => e);
  expect(named).toBeInstanceOf(EdgeTlsUnverified);
  expect(upgrades).toBe(before);
});

test('a connection that ends mid-handshake is a failed leg, not an unverified certificate', async () => {
  // Accepts TCP and closes at once: what an edge restarting during a roll looks like.
  const resetter = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { open(s) { s.end(); }, data() {} } });
  try {
    const err = await prepareGuestWebSocket(
      { hostname: '127.0.0.1', port: resetter.port, pathAndQs: '/ws', headers: {}, tls: { ca: host.certPem, serverName: CP_TLS_NAME } },
      LIMITS, { log: () => {} },
    ).then(() => null, (e) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(EdgeTlsUnverified);
  } finally { resetter.stop(true); }
  for (const c of ['DEPTH_ZERO_SELF_SIGNED_CERT', 'ERR_TLS_CERT_ALTNAME_INVALID', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'CERT_HAS_EXPIRED']) expect(isCertificateFailure(c)).toBe(true);
  for (const c of ['ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'closed']) expect(isCertificateFailure(c)).toBe(false);
});

test('a withdrawal the control plane cannot take yet is sent again until it answers', async () => {
  let calls = 0;
  const pub = makeCpTlsPublisher({
    cpBase: 'http://cp.invalid', cpToken: 't', withdraw: true, log: () => {},
    fetchImpl: (async () => (++calls < 3 ? new Response('down', { status: 503 }) : Response.json({ ok: true, withdrawn: true }))) as any,
  });
  expect(await pub.publish()).toBe('unavailable');
  expect(await pub.publish()).toBe('unavailable');
  expect(await pub.publish()).toBe('published');
});
