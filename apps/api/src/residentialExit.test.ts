// The control plane's exit check of a sandbox's targeted residential proxy (residentialExit.ts):
// the lookup through a provider URL over real sockets (a CONNECT proxy on 127.0.0.1 that checks the
// credential the host would send, tunnelling to a TLS server that answers as ipinfo.io does), and
// the verdict for each kind of target.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import net from 'node:net';
import tls from 'node:tls';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkResidentialExit, lookupThroughProxy, type ExitCheckDeps } from './residentialExit';

const dir = mkdtempSync(join(tmpdir(), 'pt-resi-exit-'));
execFileSync('openssl', [
  'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes',
  '-keyout', join(dir, 'k.pem'), '-out', join(dir, 'c.pem'), '-days', '2',
  '-subj', '/CN=ipinfo.io', '-addext', 'subjectAltName=DNS:ipinfo.io', '-addext', 'basicConstraints=critical,CA:TRUE',
], { stdio: 'ignore' });
const cert = readFileSync(join(dir, 'c.pem'));
const key = readFileSync(join(dir, 'k.pem'));

const IPINFO = { ip: '73.12.1.9', city: 'Austin', region: 'Texas', country: 'US', org: 'AS7922 Comcast Cable Communications, LLC', timezone: 'America/Chicago' };
let lookup: tls.Server, proxy: net.Server, proxyPort = 0;
const seen: { auth: string[]; target: string[]; path: string[] } = { auth: [], target: [], path: [] };

beforeAll(async () => {
  lookup = tls.createServer({ cert, key }, (s) => {
    let req = '';
    s.on('data', (d) => {
      req += d.toString();
      if (!req.includes('\r\n\r\n')) return;
      seen.path.push(req.split('\r\n')[0]!);
      const body = JSON.stringify(IPINFO);
      s.end(`HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: ${body.length}\r\n\r\n${body}`);
    });
  });
  await new Promise<void>((r) => lookup.listen(0, '127.0.0.1', () => r()));
  const lookupPort = (lookup.address() as net.AddressInfo).port;
  proxy = net.createServer((c) => {
    let head = '';
    const onData = (d: Buffer) => {
      head += d.toString('latin1');
      if (!head.includes('\r\n\r\n')) return;
      c.off('data', onData);
      seen.target.push(head.split(' ')[1]!);
      const auth = /Proxy-Authorization: Basic (\S+)/i.exec(head)?.[1] ?? '';
      seen.auth.push(Buffer.from(auth, 'base64').toString());
      if (!seen.auth.at(-1)!.startsWith('user-city-New York:')) { c.end('HTTP/1.1 407 Proxy Authentication Required\r\n\r\n'); return; }
      const up = net.connect(lookupPort, '127.0.0.1', () => {
        c.write('HTTP/1.1 200 Connection established\r\n\r\n');
        up.pipe(c); c.pipe(up);
      });
      up.on('error', () => c.destroy());
    };
    c.on('data', onData);
  });
  await new Promise<void>((r) => proxy.listen(0, '127.0.0.1', () => r()));
  proxyPort = (proxy.address() as net.AddressInfo).port;
});

afterAll(() => {
  lookup?.close();
  proxy?.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('the lookup through a provider URL', () => {
  test('CONNECTs to ipinfo.io:443 with the decoded credential, checks the certificate, and reads the JSON', async () => {
    const url = `http://${encodeURIComponent('user-city-New York')}:${encodeURIComponent('p@ss')}@127.0.0.1:${proxyPort}`;
    const body = await lookupThroughProxy(url, 5_000, { ca: cert });
    expect(body).toEqual(IPINFO);
    expect(seen.target.at(-1)).toBe('ipinfo.io:443');
    expect(seen.auth.at(-1)).toBe('user-city-New York:p@ss');
    expect(seen.path.at(-1)).toBe('GET /json HTTP/1.0');
  });

  test('a certificate it cannot verify, a refused CONNECT, a dead proxy or a bad URL is null, never a throw', async () => {
    const good = `http://${encodeURIComponent('user-city-New York')}:x@127.0.0.1:${proxyPort}`;
    expect(await lookupThroughProxy(good, 5_000)).toBeNull(); // the test CA is not trusted by default
    expect(await lookupThroughProxy(`http://other:x@127.0.0.1:${proxyPort}`, 5_000, { ca: cert })).toBeNull();
    const dead = net.createServer();
    await new Promise<void>((r) => dead.listen(0, '127.0.0.1', () => r()));
    const deadPort = (dead.address() as net.AddressInfo).port;
    dead.close();
    expect(await lookupThroughProxy(`http://u:p@127.0.0.1:${deadPort}`, 2_000)).toBeNull();
    expect(await lookupThroughProxy('not a url')).toBeNull();
    expect(await lookupThroughProxy('socks5://u:p@127.0.0.1:1080')).toBeNull();
  });
});

describe('the verdict', () => {
  const r = { id: 'sbx_01KZ00000000000000000EXIT1', orgId: 'org_exit', metadata: null };
  const deps = (body: unknown, asked: string[] = []): ExitCheckDeps => ({
    grant: (row, target) => { asked.push(`${row.id}:${JSON.stringify(target)}`); return { provider: 'brightdata', moved: false, url: 'http://u:p@proxy.invalid:1' }; },
    lookup: async () => body,
  });

  test('no targeting is not looked up at all', async () => {
    const asked: string[] = [];
    expect(await checkResidentialExit(r, { country: 'us', bypass: [] }, deps(IPINFO, asked))).toBeNull();
    expect(await checkResidentialExit(r, undefined, deps(IPINFO, asked))).toBeNull();
    expect(asked).toEqual([]);
  });

  test('an ASN: matched is in target; another AS is refused; one the lookup does not name passes', async () => {
    const asked: string[] = [];
    const ok = await checkResidentialExit(r, { country: 'us', asn: 7922, bypass: [] }, deps(IPINFO, asked));
    expect(ok).toEqual({ exit: { ip: '73.12.1.9', country: 'US', city: 'Austin', region: 'Texas', asn: 7922, in_target: true }, refusal: null });
    // The sandbox's own session is asked for: its id and its target.
    expect(asked).toEqual([`${r.id}:${JSON.stringify({ country: 'us', asn: 7922 })}`]);
    const other = await checkResidentialExit(r, { country: 'us', asn: 7018, bypass: [] }, deps(IPINFO));
    expect(other?.exit.in_target).toBe(false);
    expect(other?.refusal?.code).toBe('proxy_exit_asn_mismatch');
    expect(other?.refusal?.message).toContain('AS7922, not AS7018');
    const unnamed = await checkResidentialExit(r, { country: 'us', asn: 7018, bypass: [] }, deps({ ...IPINFO, org: undefined }));
    expect(unnamed).toMatchObject({ exit: { asn: null, in_target: null }, refusal: null });
    const silent = await checkResidentialExit(r, { country: 'us', asn: 7018, bypass: [] }, deps(null));
    expect(silent).toMatchObject({ exit: { ip: null, in_target: null }, refusal: null });
  });

  test('a city outside is reported, and refused only with strict_target', async () => {
    const loose = await checkResidentialExit(r, { country: 'us', city: 'Dallas', bypass: [] }, deps(IPINFO));
    expect(loose).toMatchObject({ exit: { city: 'Austin', in_target: false }, refusal: null });
    const strict = await checkResidentialExit(r, { country: 'us', city: 'Dallas', strict_target: true, bypass: [] }, deps(IPINFO));
    expect(strict?.refusal?.code).toBe('proxy_exit_outside_target');
    const inside = await checkResidentialExit(r, { country: 'us', state: 'US-TX', city: 'Austin', strict_target: true, bypass: [] }, deps(IPINFO));
    expect(inside).toMatchObject({ exit: { in_target: true }, refusal: null });
  });

  test('no provider grants the session now: nothing to check (the grant path refuses it)', async () => {
    const refused: ExitCheckDeps = { grant: () => ({ refused: 'residential_targeting_unsupported', provider: 'iproyal' }), lookup: async () => IPINFO };
    expect(await checkResidentialExit(r, { country: 'us', asn: 7922, bypass: [] }, refused)).toBeNull();
    const throws: ExitCheckDeps = { grant: () => { throw new Error('no provider'); }, lookup: async () => IPINFO };
    expect(await checkResidentialExit(r, { country: 'us', asn: 7922, bypass: [] }, throws)).toBeNull();
  });
});
