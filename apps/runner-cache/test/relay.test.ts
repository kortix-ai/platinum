// The vsock relay socket (src/relay.ts): the guest address comes from the
// relay's header on the relay socket only, never from a header on the bridge.
import { afterEach, describe, expect, test } from 'bun:test';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { StaticBindings, hs256Verifier } from '../src/auth.ts';
import { clientAddressFor, GUEST_IP_HEADER, relayGuestIp } from '../src/relay.ts';
import { createRunnerCache } from '../src/server.ts';
import { TWIRP_PREFIX, contentTypeOf, decodeResponse, encodeRequest } from '../src/twirp.ts';
import { acPush, binding, mintToken, rand, sha, TEST_JWT_SECRET, tmp, URL_KEY, VM_MAIN } from './helpers.ts';

const stops: Array<() => void> = [];
afterEach(() => { while (stops.length) stops.pop()!(); });

function stack() {
  const dir = tmp();
  const bindings = new StaticBindings();
  bindings.set(VM_MAIN, binding());
  let relay: ReturnType<typeof Bun.serve> | undefined;
  const rc = createRunnerCache({
    store: { dir }, urlKey: URL_KEY, verifier: hs256Verifier(TEST_JWT_SECRET), bindings,
    clientAddress: clientAddressFor(() => relay), resultsUpstream: '', bindingWaitMs: 100,
  });
  const tcp = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: rc.fetch, maxRequestBodySize: 1024 ** 3 });
  const sock = join(dir, 'relay.sock');
  relay = Bun.serve({ unix: sock, fetch: rc.fetch, maxRequestBodySize: 1024 ** 3 });
  stops.push(() => { tcp.stop(true); relay!.stop(true); rc.close(); rmSync(dir, { recursive: true, force: true }); });
  return { tcp: `http://127.0.0.1:${tcp.port}`, sock };
}

/** A request as the host agent relays it: over the unix socket, Host as the guest dialled it, the guest address in the header. */
function viaRelay(sock: string, guestIp: string | null) {
  return (url: string, init: RequestInit = {}) => {
    const headers = new Headers(init.headers);
    if (guestIp) headers.set(GUEST_IP_HEADER, guestIp);
    return fetch(url, { ...init, headers, unix: sock } as RequestInit);
  };
}

async function call(f: typeof fetch | ReturnType<typeof viaRelay>, base: string, method: 'CreateCacheEntry' | 'FinalizeCacheEntryUpload' | 'GetCacheEntryDownloadURL', req: Record<string, unknown>, token: string, extra: Record<string, string> = {}) {
  const r = await f(`${base}${TWIRP_PREFIX}${method}`, {
    method: 'POST', headers: { 'content-type': contentTypeOf('json'), authorization: `Bearer ${token}`, ...extra },
    body: encodeRequest(method, req as never, 'json') as BodyInit,
  });
  expect(r.status).toBe(200);
  return decodeResponse(method, new Uint8Array(await r.arrayBuffer()), 'json') as Record<string, unknown>;
}

describe('relay socket', () => {
  test('save and restore through the relay: the header names the VM, blob URLs go back to the address the guest dialled', async () => {
    const s = stack();
    const f = viaRelay(s.sock, VM_MAIN);
    const guestBase = 'http://127.0.0.1:7470';
    const token = await mintToken({ ac: acPush('main') });
    const data = rand(3 * 1024 * 1024 + 17);

    const c = await call(f, guestBase, 'CreateCacheEntry', { key: 'deps-1', version: 'v1' }, token);
    expect(c.ok).toBe(true);
    const up = String(c.signedUploadUrl);
    expect(up.startsWith(`${guestBase}/blob/u/`)).toBe(true);
    expect((await f(up, { method: 'PUT', headers: { 'x-ms-blob-type': 'BlockBlob' }, body: data as BodyInit })).status).toBe(201);
    expect((await call(f, guestBase, 'FinalizeCacheEntryUpload', { key: 'deps-1', version: 'v1', sizeBytes: data.length }, token)).ok).toBe(true);

    const g = await call(f, guestBase, 'GetCacheEntryDownloadURL', { key: 'deps-1', restoreKeys: [], version: 'v1' }, token);
    expect(g.ok).toBe(true);
    const down = String(g.signedDownloadUrl);
    expect(down.startsWith(`${guestBase}/blob/d/`)).toBe(true);
    const r = await f(down);
    expect(r.status).toBe(200);
    expect(sha(new Uint8Array(await r.arrayBuffer()))).toBe(sha(data));
    // A range, as the toolkit's parallel download asks.
    const part = await f(down, { headers: { range: 'bytes=1048576-2097151' } });
    expect(part.status).toBe(206);
    expect((await part.arrayBuffer()).byteLength).toBe(1048576);
  });

  test('a relayed request without the header, or with something that is not an address, is an unknown VM', async () => {
    const s = stack();
    const token = await mintToken({ ac: acPush('main') });
    for (const ip of [null, 'not-an-ip', '10.42.0.10, 10.42.0.11', '999.1.1.1']) {
      const c = await call(viaRelay(s.sock, ip), 'http://127.0.0.1:7470', 'CreateCacheEntry', { key: `k-${ip}`, version: 'v1' }, token);
      expect(c.ok).toBe(false);
    }
  });

  test('on the bridge listener the header is ignored: the TCP peer is the VM', async () => {
    const s = stack();
    const token = await mintToken({ ac: acPush('main') });
    // 127.0.0.1 is no runner VM; naming a bound VM in the header must not make it one.
    const c = await call(fetch, s.tcp, 'CreateCacheEntry', { key: 'forged', version: 'v1' }, token, { [GUEST_IP_HEADER]: VM_MAIN });
    expect(c.ok).toBe(false);
  });

  test('relayGuestIp takes one IPv4 or IPv6 address only', () => {
    const r = (v?: string) => relayGuestIp(new Request('http://x/', { headers: v === undefined ? {} : { [GUEST_IP_HEADER]: v } }));
    expect(r('10.42.3.4')).toBe('10.42.3.4');
    expect(r(' 10.42.3.4 ')).toBe('10.42.3.4');
    expect(r('fd11:17ec:184c::5')).toBe('fd11:17ec:184c::5');
    expect(r()).toBeNull();
    expect(r('')).toBeNull();
    expect(r('10.42.3')).toBeNull();
    expect(r('256.1.1.1')).toBeNull();
    expect(r('10.42.3.4,10.42.3.5')).toBeNull();
    expect(r('abc')).toBeNull();
  });
});
