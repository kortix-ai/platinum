// Can an anonymous pull read an image (registryProbe.ts)? The OCI distribution flow against a fake registry:
// a public manifest (with Docker Hub's anonymous token dance), a private or missing one, a registry that will not
// answer, and the hosts a control plane is never sent to.
import { describe, expect, mock, test } from 'bun:test';

mock.module('./db/client', () => ({ db: {}, sql: {}, url: '' }));
const { anonymousPull, parseImageRef, refusedRegistryHost, bearerChallenge } = await import('./registryProbe');

type Call = { method: string; url: string; auth: string | null };
function registry(manifest: (auth: string | null, url: string) => Response, token: () => Response = () => Response.json({ token: 'anon-t' })) {
  const calls: Call[] = [];
  const f = async (url: string, init?: RequestInit) => {
    const h = new Headers(init?.headers);
    calls.push({ method: init?.method ?? 'GET', url, auth: h.get('authorization') });
    return url.startsWith('https://auth.example.io/token') ? token() : manifest(h.get('authorization'), url);
  };
  return { calls, f };
}
const challenge = () => new Response(null, { status: 401, headers: { 'www-authenticate': 'Bearer realm="https://auth.example.io/token",service="registry.example.io",scope="repository:x:pull"' } });

describe('parseImageRef', () => {
  test('qualifies Docker Hub names and splits tag or digest', () => {
    expect(parseImageRef('ubuntu:24.04')).toEqual({ registry: 'docker.io', apiHost: 'registry-1.docker.io', repo: 'library/ubuntu', reference: '24.04' });
    expect(parseImageRef('oven/bun:1.1')).toMatchObject({ repo: 'oven/bun', reference: '1.1' });
    expect(parseImageRef('ghcr.io/a/b@sha256:abc')).toEqual({ registry: 'ghcr.io', apiHost: 'ghcr.io', repo: 'a/b', reference: 'sha256:abc' });
    expect(parseImageRef('registry.example.io:5000/team/img:2')).toMatchObject({ apiHost: 'registry.example.io:5000', repo: 'team/img', reference: '2' });
  });
  test('a digest after a tag pins it: the tag is not part of the repository', () => {
    expect(parseImageRef('ubuntu:24.04@sha256:abc')).toMatchObject({ repo: 'library/ubuntu', reference: 'sha256:abc' });
  });
  test('Docker Hub official images are served under library/, however the name is written', () => {
    expect(parseImageRef('docker.io/ubuntu:24.04')).toMatchObject({ apiHost: 'registry-1.docker.io', repo: 'library/ubuntu', reference: '24.04' });
    expect(parseImageRef('index.docker.io/ubuntu:24.04')).toMatchObject({ repo: 'library/ubuntu' });
    expect(parseImageRef('docker.io/oven/bun:1.1')).toMatchObject({ repo: 'oven/bun' });
  });
});

describe('anonymousPull', () => {
  test('public behind an anonymous bearer token (Docker Hub): asks the realm for repository:<repo>:pull, then HEADs with it', async () => {
    const r = registry((auth) => (auth === 'Bearer anon-t' ? new Response(null, { status: 200 }) : challenge()));
    expect(await anonymousPull('registry.example.io/team/img:1.0', r.f)).toEqual({ public: true });
    expect(r.calls.map((c) => c.method)).toEqual(['HEAD', 'GET', 'HEAD']);
    expect(r.calls[0].url).toBe('https://registry.example.io/v2/team/img/manifests/1.0');
    const tokenUrl = new URL(r.calls[1].url);
    expect(tokenUrl.searchParams.get('scope')).toBe('repository:team/img:pull');
    expect(tokenUrl.searchParams.get('service')).toBe('registry.example.io');
    expect(r.calls[1].auth).toBeNull();
  });
  test('with an architecture: whether the image runs on it, from the list of its images or, with only one, from its configuration', async () => {
    const image = (manifest: object, config?: object) => registry((auth, url) => (!auth ? challenge() : Response.json(url.includes('/blobs/') ? config : manifest)));
    const ask = async (r: ReturnType<typeof image>) => (await anonymousPull('registry.example.io/team/img:1.0', r.f, undefined, 'amd64')).public;
    const of = (...archs: string[]) => ({ manifests: archs.map((architecture) => ({ platform: { os: 'linux', architecture } })) });
    expect(await ask(image(of('arm64', 'amd64')))).toBe(true);
    expect(await ask(image(of('arm64')))).toBe(false);
    const one = image({ config: { digest: 'sha256:c' } }, { os: 'linux', architecture: 'amd64' });
    expect(await ask(one)).toBe(true);
    expect(one.calls.at(-1)).toEqual({ method: 'GET', url: 'https://registry.example.io/v2/team/img/blobs/sha256:c', auth: 'Bearer anon-t' });
    expect(await ask(image({ config: { digest: 'sha256:c' } }, { os: 'linux', architecture: 'arm64' }))).toBe(false);
  });
  test('public with no auth at all', async () => {
    expect(await anonymousPull('registry.example.io/team/img:1.0', registry(() => new Response(null, { status: 200 })).f)).toEqual({ public: true });
  });
  test('private or missing: the manifest still answers 401 or 404 with the anonymous token', async () => {
    for (const status of [401, 403, 404]) {
      const r = registry((auth) => (auth ? new Response(null, { status }) : challenge()));
      expect(await anonymousPull('registry.example.io/team/private:1.0', r.f)).toMatchObject({ public: false, status });
    }
  });
  test('a registry that wants credentials and offers no bearer challenge is not public', async () => {
    const r = registry(() => new Response(null, { status: 401, headers: { 'www-authenticate': 'Basic realm="x"' } }));
    expect(await anonymousPull('registry.example.io/team/img:1.0', r.f)).toMatchObject({ public: false, status: 401 });
  });
  test('a token endpoint that refuses anonymous callers is not public', async () => {
    const r = registry(() => challenge(), () => new Response(null, { status: 401 }));
    expect(await anonymousPull('registry.example.io/team/img:1.0', r.f)).toMatchObject({ public: false, status: 401 });
  });
  test('a registry that fails, times out or answers 5xx is unknown, never public', async () => {
    expect((await anonymousPull('registry.example.io/a/b:1', registry(() => new Response(null, { status: 502 })).f)).public).toBeNull();
    expect((await anonymousPull('registry.example.io/a/b:1', async () => { throw new Error('connect timeout'); })).public).toBeNull();
  });
  test('never sent to loopback, a literal IP, a single-label host, or an http realm', async () => {
    let called = 0;
    const f = async () => { called++; return new Response(null, { status: 200 }); };
    for (const ref of ['localhost:5000/x:1', '10.0.0.5:5000/x:1', '[::1]:5000/x:1', 'registry.local/x:1', '127.1:8443/x/y:1', '169.254.43518/x/y:1', '0x7f.1/x/y:1']) {
      expect(await anonymousPull(ref, f)).toMatchObject({ public: false, status: 400 });
    }
    expect(called).toBe(0);
    const http = registry(() => new Response(null, { status: 401, headers: { 'www-authenticate': 'Bearer realm="http://auth.example.io/token"' } }));
    expect((await anonymousPull('registry.example.io/a/b:1', http.f)).public).toBeNull();
    expect(http.calls).toHaveLength(1);
  });
  test('a redirect is followed by hand, never to plain http or an internal host', async () => {
    const hops = registry((_a, url) => (url.startsWith('https://registry.example.io/')
      ? new Response(null, { status: 307, headers: { location: 'https://mirror.example.io/v2/team/img/manifests/1.0' } })
      : new Response(null, { status: 200 })));
    expect(await anonymousPull('registry.example.io/team/img:1.0', hops.f)).toEqual({ public: true });
    expect(hops.calls.map((c) => c.url)).toEqual(['https://registry.example.io/v2/team/img/manifests/1.0', 'https://mirror.example.io/v2/team/img/manifests/1.0']);
    for (const location of ['http://mirror.example.io/v2/x', 'https://127.0.0.1/v2/x', 'https://metadata.internal/v2/x']) {
      const bad = registry(() => new Response(null, { status: 302, headers: { location } }));
      expect((await anonymousPull('registry.example.io/team/img:1.0', bad.f)).public).toBeNull();
      expect(bad.calls).toHaveLength(1);
    }
  });
  test('the token never follows a redirect to another origin', async () => {
    const r = registry((auth, url) => {
      if (url.startsWith('https://registry.example.io/')) return auth ? new Response(null, { status: 307, headers: { location: 'https://blobs.example.io/m' } }) : challenge();
      return auth ? new Response(null, { status: 400 }) : new Response(null, { status: 200 });
    });
    expect(await anonymousPull('registry.example.io/team/img:1.0', r.f)).toEqual({ public: true });
    expect(r.calls.at(-1)).toMatchObject({ url: 'https://blobs.example.io/m', auth: null });
  });
  test('one deadline for the whole probe: a registry that never answers is unknown within it', async () => {
    const t0 = Date.now();
    const answer = await anonymousPull('registry.example.io/team/img:1.0', () => new Promise<Response>(() => {}), 200);
    expect(answer.public).toBeNull();
    expect(Date.now() - t0).toBeLessThan(2_000);
  });
  test('refusedRegistryHost and bearerChallenge', () => {
    expect(refusedRegistryHost('registry-1.docker.io')).toBe(false);
    expect(refusedRegistryHost('ghcr.io')).toBe(false);
    expect(refusedRegistryHost('127.0.0.1')).toBe(true);
    expect(refusedRegistryHost('metadata.internal')).toBe(true);
    expect(bearerChallenge('Bearer realm="https://a.io/t",service="s"')).toEqual({ realm: 'https://a.io/t', service: 's' });
    expect(bearerChallenge('Basic realm="x"')).toBeNull();
  });
});
