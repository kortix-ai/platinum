import { afterEach, expect, test } from 'bun:test';
import { X509Certificate } from 'node:crypto';
import { chmodSync, mkdtempSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { connect, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { __setSharedfsFilesForTests, sfsFiles, sharedfsFilesReachable } from './sharedfsFiles';
import { metadStatsUrls } from '../sharedfsHealth';
import { __resetSfsTlsForTests, bunKeepsExactPins, parseSfsPins, sfsPins, sharedfsTlsFor, sharedfsTlsMetricLines, SHAREDFS_TLS_NAME } from './sharedfsTls';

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

/** A leaf for the metad name signed by `ca`'s key: it chains to a pin but is not one. */
function forgedLeaf(ca: { cert: string; key: string; dir: string }): { cert: string; key: string } {
  const d = ca.dir;
  writeFileSync(join(d, 'ext.cnf'), `subjectAltName=DNS:${SHAREDFS_TLS_NAME}\nbasicConstraints=CA:FALSE\n`);
  const steps = [
    ['openssl', 'req', '-new', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes', '-keyout', join(d, 'lk.pem'), '-out', join(d, 'l.csr'), '-subj', '/CN=forged'],
    ['openssl', 'x509', '-req', '-in', join(d, 'l.csr'), '-CA', join(d, 'c.pem'), '-CAkey', join(d, 'k.pem'), '-CAcreateserial', '-out', join(d, 'l.pem'), '-days', '1', '-extfile', join(d, 'ext.cnf')],
  ];
  for (const a of steps) {
    const p = Bun.spawnSync(a);
    if (p.exitCode !== 0) throw new Error(`openssl: ${p.stderr.toString()}`);
  }
  return { cert: readFileSync(join(d, 'l.pem'), 'utf8') + ca.cert, key: readFileSync(join(d, 'lk.pem'), 'utf8') };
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
  expect(() => parseSfsPins(a.cert + b.cert.slice(0, 200))).toThrow('text outside');
  const f = join(a.dir, 'pins.pem');
  writeFileSync(f, a.cert, { mode: 0o644 });
  chmodSync(f, 0o644);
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

test('with pins set, an http:// address in the list is reached over TLS too (never the bearer in clear)', async () => {
  const id = makeCert();
  const marker = 'BODY-MARKER-' + crypto.randomUUID();
  let got = '';
  const srv = Bun.serve({
    port: 0, hostname: '127.0.0.1', tls: { cert: id.cert, key: id.key },
    async fetch(req) {
      got = await req.text();
      return Response.json({ entry: { path: '/b.txt', type: 'file', size: got.length, mtime: 0, mode: 0o644, ino: 5, ver: 1, fp: '5.1' }, stamp: null });
    },
  });
  const t = await tap(srv.port!);
  try {
    process.env.PT_SHAREDFS_TLS_PINS = id.cert;
    __setSharedfsFilesForTests({ url: `http://127.0.0.1:${t.port}`, token: 'test-token-0123456789' });
    await sfsFiles.put('vol_tls', '/b.txt', new TextEncoder().encode(marker));
    expect(got).toBe(marker);
    expect(t.sent().includes(marker) || t.sent().includes('test-token-0123456789')).toBe(false);
    expect(t.firsts().length).toBeGreaterThan(0);
    expect(t.firsts().every((b) => b === 0x16)).toBe(true);
    expect(metadStatsUrls({ PT_ALERT_SHAREDFS_METAD_STATS: 'http://10.0.0.5:7601/stats', PT_SHAREDFS_TLS_PINS: id.cert })).toEqual(['https://10.0.0.5:7601/stats']);
    expect(metadStatsUrls({ PT_ALERT_SHAREDFS_METAD_STATS: 'http://10.0.0.5:7601/stats' })).toEqual(['http://10.0.0.5:7601/stats']);
  } finally {
    t.close();
    srv.stop(true);
  }
});

test('a certificate signed by a pinned key is not a pin: refused, no request', async () => {
  const id = makeCert();
  const forged = forgedLeaf(id);
  let requests = 0;
  const srv = Bun.serve({ port: 0, hostname: '127.0.0.1', tls: { cert: forged.cert, key: forged.key }, fetch() { requests++; return Response.json({ ok: true }); } });
  try {
    const url = `https://127.0.0.1:${srv.port}/healthz`;
    await expect(fetch(url, sharedfsTlsFor(url, { PT_SHAREDFS_TLS_PINS: id.cert }))).rejects.toThrow('not pinned');
    expect(requests).toBe(0);
  } finally {
    srv.stop(true);
  }
});

test('a pins file is read again when it changes; a broken or writable one keeps the last good set', async () => {
  __resetSfsTlsForTests(0);
  const a = makeCert(), b = makeCert();
  const file = join(a.dir, 'pins.pem');
  const put = (text: string, mode = 0o644) => { writeFileSync(file + '.new', text, { mode }); chmodSync(file + '.new', mode); renameSync(file + '.new', file); };
  const env = { PT_SHAREDFS_TLS_PINS: file };
  const fps = () => { const p = sfsPins(env); return 'pins' in p ? [...p.pins.fingerprints] : p.error; };
  const fpA = new X509Certificate(a.cert).fingerprint256, fpB = new X509Certificate(b.cert).fingerprint256;
  put(a.cert);
  expect(fps()).toEqual([fpA]);
  put(a.cert + b.cert);
  expect(fps()).toEqual([fpA, fpB]);
  put('garbage');
  expect(fps()).toEqual([fpA, fpB]);
  put(b.cert, 0o666);
  expect(fps()).toEqual([fpA, fpB]);
  put(b.cert);
  expect(fps()).toEqual([fpB]);
  __resetSfsTlsForTests(0);
  put(b.cert, 0o666);
  expect(String(fps())).toContain('writable');
  chmodSync(file, 0o644); // fixing the mode is enough: no rewrite, no restart
  expect(fps()).toEqual([fpB]);
});

test('the pinned path runs only on a Bun that refuses before sending (1.4 or later)', () => {
  expect(bunKeepsExactPins('1.4.2')).toBe(true);
  expect(bunKeepsExactPins('1.5.0')).toBe(true);
  expect(bunKeepsExactPins('2.0.0')).toBe(true);
  expect(bunKeepsExactPins('1.3.14')).toBe(false);
  expect(bunKeepsExactPins('none')).toBe(false);
});

test('/metrics counts every call to metad by how it went out', () => {
  __resetSfsTlsForTests();
  const id = makeCert();
  sharedfsTlsFor('http://10.0.0.5:7602', {});
  sharedfsTlsFor('https://10.0.0.5:7602', { PT_SHAREDFS_TLS_PINS: id.cert });
  __resetSfsTlsForTests(); // the counters too
  sharedfsTlsFor('https://10.0.0.5:7602', { PT_SHAREDFS_TLS_PINS: id.cert });
  sharedfsTlsFor('https://10.0.0.5:7602', { PT_SHAREDFS_TLS_PINS: id.cert });
  expect(() => sharedfsTlsFor('https://10.0.0.5:7602', {})).toThrow();
  sharedfsTlsFor('http://10.0.0.5:7602', {});
  const lines = sharedfsTlsMetricLines({ PT_SHAREDFS_TLS_PINS: id.cert }).join('\n');
  expect(lines).toContain('platinum_sharedfs_tls_pins 1');
  expect(lines).toContain('platinum_sharedfs_leg_total{scheme="tls"} 2');
  expect(lines).toContain('platinum_sharedfs_leg_total{scheme="plain"} 1');
  expect(lines).toContain('platinum_sharedfs_leg_total{scheme="refused"} 1');
  expect(sharedfsTlsMetricLines({}).join('\n')).toContain('platinum_sharedfs_tls_pins 0');
});
