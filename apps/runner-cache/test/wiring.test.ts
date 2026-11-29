// How the cache is wired to the rest of the host: VM bindings from the
// control plane (as this host, with its own key), and the results calls that
// are not the cache's, passed through to GitHub's results service.
import { afterEach, describe, expect, test } from 'bun:test';
import { rmSync } from 'node:fs';
import { ControlPlaneBindings, hs256Verifier, type VmBinding } from '../src/auth.ts';
import { createRunnerCache, HEALTHY } from '../src/server.ts';
import { acPush, binding, bytes, mintToken, restore, save, TEST_JWT_SECRET, tmp, URL_KEY } from './helpers.ts';

const stops: Array<() => void> = [];
afterEach(() => { while (stops.length) stops.pop()!(); });

/** A control plane answering the binding route from a map of guest address → binding. */
function fakeCp(bindings: Map<string, VmBinding>, o: { delayFirstMs?: number } = {}) {
  const seen: Array<{ path: string; auth: string | null; ip: string }> = [];
  let calls = 0;
  const srv = Bun.serve({
    port: 0, hostname: '127.0.0.1',
    async fetch(req) {
      calls++;
      if (calls === 1 && o.delayFirstMs) await Bun.sleep(o.delayFirstMs);
      const url = new URL(req.url);
      const { ip } = (await req.json()) as { ip: string };
      seen.push({ path: url.pathname, auth: req.headers.get('authorization'), ip });
      if (req.headers.get('authorization') !== 'Bearer host-key') return Response.json({ error: 'unauthorized' }, { status: 401 });
      const b = bindings.get(ip);
      return b ? Response.json({ binding: b }) : Response.json({ error: 'not a runner vm' }, { status: 404 });
    },
  });
  stops.push(() => srv.stop(true));
  return { url: `http://127.0.0.1:${srv.port}`, seen, stop: () => srv.stop(true), calls: () => calls };
}

describe('VM bindings from the control plane', () => {
  test('asks as this host for the address, with the host key; a 404 is "not a runner VM"', async () => {
    const b = binding();
    const cp = fakeCp(new Map([['10.42.0.10', b]]));
    const r = new ControlPlaneBindings({ url: cp.url, hostKey: 'host-key', ttlMs: 0 });
    expect(await r.resolve('10.42.0.10')).toEqual(b);
    expect(await r.resolve('10.42.0.11')).toBeNull();
    expect(cp.seen[0]).toEqual({ path: '/internal/hosts/self/runner-cache/binding', auth: 'Bearer host-key', ip: '10.42.0.10' });
  });

  test('a wrong key is never mistaken for an answer', async () => {
    const cp = fakeCp(new Map([['10.42.0.10', binding()]]));
    expect(await new ControlPlaneBindings({ url: cp.url, hostKey: 'stolen', ttlMs: 0 }).resolve('10.42.0.10')).toBeNull();
  });

  test('answers are cached for the TTL; fresh bypasses it', async () => {
    const cp = fakeCp(new Map([['10.42.0.10', binding()]]));
    const r = new ControlPlaneBindings({ url: cp.url, hostKey: 'host-key', ttlMs: 60_000 });
    await r.resolve('10.42.0.10');
    await r.resolve('10.42.0.10');
    expect(cp.calls()).toBe(1);
    await r.resolve('10.42.0.10', { fresh: true });
    expect(cp.calls()).toBe(2);
  });

  test('a lookup that misses its deadline once is retried, not reported unknown', async () => {
    const b = binding();
    const cp = fakeCp(new Map([['10.42.0.10', b]]), { delayFirstMs: 300 });
    const r = new ControlPlaneBindings({ url: cp.url, hostKey: 'host-key', ttlMs: 0, timeoutMs: 100 });
    expect(await r.resolve('10.42.0.10')).toEqual(b);
  });

  test('control plane down: the cached answer serves until the TTL, then the VM is unknown', async () => {
    const b = binding();
    const cp = fakeCp(new Map([['10.42.0.10', b]]));
    const r = new ControlPlaneBindings({ url: cp.url, hostKey: 'host-key', ttlMs: 300, timeoutMs: 200 });
    expect(await r.resolve('10.42.0.10')).toEqual(b);
    cp.stop();
    expect(await r.resolve('10.42.0.10', { fresh: true })).toEqual(b);
    await Bun.sleep(350);
    expect(await r.resolve('10.42.0.10')).toBeNull();
  });

  test('end to end: a save and restore whose VM is resolved by the control plane', async () => {
    const cp = fakeCp(new Map([['10.42.0.10', binding()]]));
    const dir = tmp();
    const rc = createRunnerCache({
      store: { dir }, urlKey: URL_KEY, verifier: hs256Verifier(TEST_JWT_SECRET),
      bindings: new ControlPlaneBindings({ url: cp.url, hostKey: 'host-key', ttlMs: 0 }),
      clientAddress: (req) => req.headers.get('x-test-vm'), resultsUpstream: '', bindingWaitMs: 100,
    });
    const srv = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: rc.fetch });
    stops.push(() => { srv.stop(true); rc.close(); rmSync(dir, { recursive: true, force: true }); });
    const url = `http://127.0.0.1:${srv.port}`;
    const tok = await mintToken({ ac: acPush('main') });
    expect((await save(url, { token: tok, vm: '10.42.0.10', key: 'k', data: bytes('hello') })).ok).toBe(true);
    expect((await restore(url, { token: tok, vm: '10.42.0.10', key: 'k' }))?.data).toEqual(bytes('hello'));
    // A guest the control plane does not know as a runner VM.
    expect(await restore(url, { token: tok, vm: '10.42.0.77', key: 'k' })).toBeNull();
  });
});

describe('the rest of the results URL', () => {
  function stack(upstream: string) {
    const dir = tmp();
    const rc = createRunnerCache({
      store: { dir }, urlKey: URL_KEY, verifier: hs256Verifier(TEST_JWT_SECRET),
      bindings: { resolve: async () => null }, clientAddress: () => '10.42.0.10', resultsUpstream: upstream,
    });
    const srv = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: rc.fetch });
    stops.push(() => { srv.stop(true); rc.close(); rmSync(dir, { recursive: true, force: true }); });
    return `http://127.0.0.1:${srv.port}`;
  }

  test('a non-cache call (artifacts) goes to the results service unchanged, and back', async () => {
    const got: Array<{ method: string; path: string; auth: string | null; body: string }> = [];
    const gh = Bun.serve({
      port: 0, hostname: '127.0.0.1',
      async fetch(req) {
        const u = new URL(req.url);
        got.push({ method: req.method, path: u.pathname + u.search, auth: req.headers.get('authorization'), body: await req.text() });
        return Response.json({ ok: true, signed_upload_url: 'https://blob.example/x' }, { status: 200, headers: { 'x-gh': '1' } });
      },
    });
    stops.push(() => gh.stop(true));
    const url = stack(`http://127.0.0.1:${gh.port}`);
    const path = '/twirp/github.actions.results.api.v1.ArtifactService/CreateArtifact';
    const r = await fetch(`${url}${path}?q=1`, { method: 'POST', headers: { authorization: 'Bearer rt', 'content-type': 'application/json' }, body: '{"name":"a"}' });
    expect(r.status).toBe(200);
    expect(r.headers.get('x-gh')).toBe('1');
    expect(await r.json()).toEqual({ ok: true, signed_upload_url: 'https://blob.example/x' });
    expect(got).toEqual([{ method: 'POST', path: `${path}?q=1`, auth: 'Bearer rt', body: '{"name":"a"}' }]);
  });

  test('results service unreachable: 502, and /healthz says so, so jobs bypass the cache', async () => {
    const url = stack('http://127.0.0.1:9');
    expect((await fetch(`${url}/twirp/github.actions.results.api.v1.ArtifactService/CreateArtifact`, { method: 'POST', body: '{}' })).status).toBe(502);
    expect((await fetch(`${url}/healthz`)).status).toBe(503);
  });

  test('/healthz: ok only while the rest of the results URL reaches the results service', async () => {
    const gh = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => new Response('404 page not found\n', { status: 404 }) });
    stops.push(() => gh.stop(true));
    const ok = await fetch(`${stack(`http://127.0.0.1:${gh.port}`)}/healthz`);
    expect([ok.status, await ok.text()]).toEqual([200, HEALTHY]);
    // No upstream: an artifact call would be this cache's own 404, never GitHub's answer.
    const off = stack('');
    expect((await fetch(`${off}/healthz`)).status).toBe(503);
    expect((await fetch(`${off}/twirp/github.actions.results.api.v1.ArtifactService/CreateArtifact`, { method: 'POST', body: '{}' })).status).toBe(404);
  });

  test('metrics are for operators on the host, not guests', async () => {
    const url = stack('');
    expect((await fetch(`${url}/metrics`)).status).toBe(404);
  });
});
