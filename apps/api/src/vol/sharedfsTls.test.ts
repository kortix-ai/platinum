import { afterEach, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { connect, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { __setSharedfsFilesForTests, sfsFiles, sharedfsFilesReachable } from './sharedfsFiles';
import { __resetSfsTlsForTests, parseSfsPins, sharedfsTlsFor, SHAREDFS_TLS_NAME } from './sharedfsTls';

// The control plane's legs to metad (file API :7602, /stats :7601) over TLS pinned to the lane's
// metad certificates (sharedfsTls.ts). Certificates are made by openssl, as `pt-sharedfs tls-cert`
// makes them: P-256, self-signed, CA:TRUE, one name.

function makeCert(o: { name?: string; ca?: boolean } = {}): { cert: string; key: string; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), 'sfs-tls-'));
  const p = Bun.spawnSync(['openssl', 'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes',
    '-keyout', join(dir, 'k.pem'), '-out', join(dir, 'c.pem'), '-days', '2', '-subj', '/CN=sharedfs metad test',
    '-addext', `subjectAltName=DNS:${o.name ?? SHAREDFS_TLS_NAME}`, '-addext', `basicConstraints=critical,CA:${o.ca === false ? 'FALSE' : 'TRUE'}`]);
  if (p.exitCode !== 0) throw new Error(`openssl: ${p.stderr.toString()}`);
  return { cert: readFileSync(join(dir, 'c.pem'), 'utf8'), key: readFileSync(join(dir, 'k.pem'), 'utf8'), dir };
}

/** A TCP relay in front of `port` that keeps every byte the client sends and counts connections. */
async function tap(port: number) {
  const up: Buffer[] = [];
  const firsts: number[] = [];
  let conns = 0;
  const srv = createServer((c) => {
    conns++;
    let first = true;
    const s = connect(port, '127.0.0.1');
    c.on('data', (d: Buffer) => { if (first) { firsts.push(d[0]!); first = false; } up.push(Buffer.from(d)); s.write(d); });
    s.on('data', (d: Buffer) => c.write(d));
    c.on('close', () => s.destroy()); s.on('close', () => c.destroy());
    c.on('error', () => {}); s.on('error', () => {});
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
  return {
    port: (srv.address() as { port: number }).port,
    sent: () => Buffer.concat(up).toString('latin1'),
    firsts: () => firsts, conns: () => conns,
    close: () => srv.close(),
  };
}

const savedPins = process.env.PT_SHAREDFS_TLS_PINS;
afterEach(() => {
  if (savedPins === undefined) delete process.env.PT_SHAREDFS_TLS_PINS; else process.env.PT_SHAREDFS_TLS_PINS = savedPins;
  __resetSfsTlsForTests();
  __setSharedfsFilesForTests(null);
});

test('pins: certificates for the metad name and CA:TRUE only, inline or as a file', () => {
  const a = makeCert(), b = makeCert();
  expect(parseSfsPins(a.cert + b.cert).fingerprints.size).toBe(2);
  expect(() => parseSfsPins(a.cert + a.key)).toThrow('certificates only');
  expect(() => parseSfsPins(makeCert({ name: 'other.invalid' }).cert)).toThrow(`not for ${SHAREDFS_TLS_NAME}`);
  expect(() => parseSfsPins(makeCert({ ca: false }).cert)).toThrow('CA:TRUE');
  expect(() => parseSfsPins('')).toThrow('no certificate');
  const f = join(a.dir, 'pins.pem');
  writeFileSync(f, a.cert);
  expect(sharedfsTlsFor('https://10.0.0.5:7602', { PT_SHAREDFS_TLS_PINS: f }).tls?.serverName).toBe(SHAREDFS_TLS_NAME);
  expect(sharedfsTlsFor('http://10.0.0.5:7602', {})).toEqual({});
  expect(() => sharedfsTlsFor('https://10.0.0.5:7602', {})).toThrow('needs pins');
});

test('an https:// file API address is TLS pinned: the file body reaches metad and never crosses in clear', async () => {
  const id = makeCert();
  const marker = 'BODY-MARKER-' + crypto.randomUUID();
  let got = '';
  const srv = Bun.serve({
    port: 0, hostname: '127.0.0.1', tls: { cert: id.cert, key: id.key },
    async fetch(req) {
      got = await req.text();
      return Response.json({ entry: { path: '/a.txt', type: 'file', size: got.length, mtime: 0, mode: 0o644, ino: 9, ver: 1, fp: '9.1' }, stamp: null });
    },
  });
  const t = await tap(srv.port!);
  try {
    process.env.PT_SHAREDFS_TLS_PINS = id.cert;
    __setSharedfsFilesForTests({ url: `https://127.0.0.1:${t.port}`, token: 'test-token-0123456789' });
    const r = await sfsFiles.put('vol_tls', '/a.txt', new TextEncoder().encode(marker));
    expect(r.entry.ino).toBe(9);
    expect(got).toBe(marker);
    expect(t.sent().includes(marker)).toBe(false);
    expect(t.sent().includes('test-token-0123456789')).toBe(false);
    expect(t.firsts().every((b) => b === 0x16)).toBe(true);
    expect(t.firsts().length).toBeGreaterThan(0);
  } finally {
    t.close();
    srv.stop(true);
  }
});

test('a metad whose certificate is not pinned, or an https:// address with no pins, gets no request', async () => {
  const id = makeCert(), other = makeCert();
  let requests = 0;
  const srv = Bun.serve({ port: 0, hostname: '127.0.0.1', tls: { cert: id.cert, key: id.key }, fetch() { requests++; return Response.json({ ok: true }); } });
  const t = await tap(srv.port!);
  try {
    const marker = 'BODY-MARKER-' + crypto.randomUUID();
    process.env.PT_SHAREDFS_TLS_PINS = other.cert;
    __setSharedfsFilesForTests({ url: `https://127.0.0.1:${t.port}`, token: 'test-token-0123456789' });
    await expect(sfsFiles.put('vol_tls', '/a.txt', new TextEncoder().encode(marker))).rejects.toBeDefined();
    expect(await sharedfsFilesReachable(5_000)).toBe(false);
    expect(requests).toBe(0);
    expect(t.sent().includes(marker)).toBe(false);

    delete process.env.PT_SHAREDFS_TLS_PINS;
    __resetSfsTlsForTests();
    const before = t.conns();
    expect(await sharedfsFilesReachable(5_000)).toBe(false);
    expect(t.conns()).toBe(before); // refused before connecting: nothing unverified goes out
    expect(requests).toBe(0);
  } finally {
    t.close();
    srv.stop(true);
  }
});

test('the /stats poller reaches an https:// metad with the pins and refuses another one', async () => {
  const id = makeCert(), other = makeCert();
  const srv = Bun.serve({ port: 0, hostname: '127.0.0.1', tls: { cert: id.cert, key: id.key }, fetch: () => Response.json({ chunks: { s3_pending: 0 } }) });
  try {
    const url = `https://127.0.0.1:${srv.port}/stats`;
    const ok = await fetch(url, sharedfsTlsFor(url, { PT_SHAREDFS_TLS_PINS: id.cert }));
    expect(((await ok.json()) as { chunks: { s3_pending: number } }).chunks.s3_pending).toBe(0);
    __resetSfsTlsForTests();
    await expect(fetch(url, sharedfsTlsFor(url, { PT_SHAREDFS_TLS_PINS: other.cert }))).rejects.toBeDefined();
  } finally {
    srv.stop(true);
  }
});
