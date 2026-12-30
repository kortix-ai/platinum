// CAN AN ANONYMOUS PULL READ THIS IMAGE? (the operator's image prebuild, api/adminImagePrebuild.ts)
//
// An inline image build pulls its base image on a build host with no registry
// credentials: Platinum holds none for any organization, so a build of a private
// image, or one behind registry auth, fails on the host after a slot, a host
// command and a failed template row. The prebuild an operator starts for an org
// asks the registry first, as an anonymous client would (the OCI distribution
// API): HEAD /v2/<repo>/manifests/<tag or digest>, and when the registry asks
// for a bearer token, the anonymous token its WWW-Authenticate realm hands out
// for `repository:<repo>:pull`. A manifest that answers 200 is public. A 401,
// 403 or 404 after that is not (a registry answers a private repository as it
// answers a missing one). Anything else (a timeout, a 5xx, a malformed answer)
// is unknown, and the prebuild refuses it too: it never starts a build it
// cannot show will pull.
//
// Every request goes through net/publicEgress.ts pinnedFetch: HTTPS only, the
// name resolved and every address checked against the blocked ranges, the
// connection dialed at a vetted address (no rebinding), and a 3xx never
// followed by fetch. A redirect is followed here, at most MAX_HOPS times, each
// hop through the same checks. A registry named by a literal IP or a local name
// is refused before any lookup. HEAD manifest requests do not count against
// Docker Hub's anonymous pull limit.
import { qualifyImageRef } from './api/templates';
import { pinnedFetch } from './net/publicEgress';

export type PullAnswer =
  | { public: true }
  | { public: false; status: number; reason: string }
  | { public: null; reason: string };

type Platform = { os?: string; architecture?: string };

const MANIFEST_ACCEPT = [
  'application/vnd.oci.image.index.v1+json',
  'application/vnd.docker.distribution.manifest.list.v2+json',
  'application/vnd.oci.image.manifest.v1+json',
  'application/vnd.docker.distribution.manifest.v2+json',
].join(', ');

/** Registries whose API answers on another host than the one in the image name. */
const DOCKER_HUB = new Set(['docker.io', 'index.docker.io', 'registry-1.docker.io']);
const MAX_HOPS = 4;
/** The whole probe (name lookups, the token, every redirect) answers within this, or is unknown. */
export const PROBE_DEADLINE_MS = 15_000;

export type ParsedRef = { registry: string; apiHost: string; repo: string; reference: string };

/** A fully qualified image reference split into its registry, repository and tag or digest; null when it has none. */
export function parseImageRef(ref: string): ParsedRef | null {
  const full = qualifyImageRef(ref.trim());
  const slash = full.indexOf('/');
  if (slash <= 0) return null;
  const registry = full.slice(0, slash).toLowerCase();
  let rest = full.slice(slash + 1);
  let reference = 'latest';
  const at = rest.indexOf('@');
  if (at !== -1) {
    // A digest pins the image whatever tag stands before it (name:tag@sha256:...): the tag is not part of the repo.
    reference = rest.slice(at + 1);
    rest = rest.slice(0, at);
    const colon = rest.lastIndexOf(':');
    if (colon > rest.lastIndexOf('/')) rest = rest.slice(0, colon);
  } else {
    const colon = rest.lastIndexOf(':');
    if (colon > rest.lastIndexOf('/')) { reference = rest.slice(colon + 1); rest = rest.slice(0, colon); }
  }
  if (!rest || !reference) return null;
  const hub = DOCKER_HUB.has(registry);
  // Docker Hub serves official images only under library/ (docker.io/ubuntu is docker.io/library/ubuntu).
  if (hub && !rest.includes('/')) rest = `library/${rest}`;
  return { registry, apiHost: hub ? 'registry-1.docker.io' : registry, repo: rest, reference };
}

/** A registry host a control plane is never sent to by an image name: a literal IP, a local or single-label name. */
export function refusedRegistryHost(hostPort: string): boolean {
  let h: string;
  try { h = new URL(`https://${hostPort}/`).hostname.toLowerCase(); } catch { return true; }
  if (h.startsWith('[') || /^\d{1,3}(\.\d{1,3}){3}$/.test(h)) return true;   // the URL parser normalizes 127.1, 0x7f.1, 169.254.43518
  if (h === 'localhost' || /\.(localhost|local|internal|home\.arpa)$/.test(h)) return true;
  return !h.includes('.');
}

/** The Bearer challenge's parameters (realm, service, scope), or null. */
export function bearerChallenge(header: string | null): Record<string, string> | null {
  if (!header || !/^bearer\s/i.test(header)) return null;
  const out: Record<string, string> = {};
  for (const m of header.slice(7).matchAll(/([a-zA-Z]+)="([^"]*)"/g)) out[m[1].toLowerCase()] = m[2];
  return out.realm ? out : null;
}

export type Fetch = (url: string, init: { method: string; headers?: Record<string, string>; timeoutMs?: number }) => Promise<Response>;
const PINNED: Fetch = (url, init) => pinnedFetch(url, init);

/** One request, its redirects followed by hand (each hop vetted by `fetchImpl`), a redirect to plain http refused.
 *  Every hop gets what is left of the probe's one deadline. The token goes only to the origin it was asked for. */
async function follow(fetchImpl: Fetch, url: string, init: { method: string; headers?: Record<string, string> }, deadline: number): Promise<Response> {
  let current = url;
  let headers = init.headers;
  for (let hop = 0; hop <= MAX_HOPS; hop++) {
    const left = deadline - Date.now();
    if (left <= 0) throw new Error('timed out');
    const r = await fetchImpl(current, { method: init.method, headers, timeoutMs: left });
    if (r.status < 300 || r.status >= 400) return r;
    const loc = r.headers.get('location');
    if (!loc) return r;
    const next = new URL(loc, current);
    if (next.protocol !== 'https:') throw new Error(`redirected to a non-https URL (${next.protocol})`);
    if (refusedRegistryHost(next.host)) throw new Error(`redirected to a host this control plane does not call (${next.hostname})`);
    if (next.origin !== new URL(current).origin && headers?.authorization) {
      const { authorization: _drop, ...rest } = headers;
      headers = rest;
    }
    current = next.toString();
  }
  throw new Error(`more than ${MAX_HOPS} redirects`);
}

/** Whether an anonymous client can pull `ref`'s manifest, within `deadlineMs` in all (a name lookup has no timeout of
 *  its own, so the whole probe races the deadline). With `arch`, also whether it runs on linux/<arch>: that reads the
 *  manifest, which counts against Docker Hub's limit. Never throws. */
export async function anonymousPull(ref: string, fetchImpl: Fetch = PINNED, deadlineMs = PROBE_DEADLINE_MS, arch?: string): Promise<PullAnswer> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<PullAnswer>((resolve) => {
    timer = setTimeout(() => resolve({ public: null, reason: `the registry did not answer within ${deadlineMs} ms` }), deadlineMs);
  });
  try { return await Promise.race([probe(ref, fetchImpl, Date.now() + deadlineMs, arch), late]); }
  finally { clearTimeout(timer); }
}

async function probe(ref: string, fetchImpl: Fetch, deadline: number, arch?: string): Promise<PullAnswer> {
  const p = parseImageRef(ref);
  if (!p) return { public: false, status: 400, reason: `not an image reference: ${ref}` };
  if (refusedRegistryHost(p.apiHost)) return { public: false, status: 400, reason: `registry ${p.registry} is not a public registry host` };
  let token: string | null = null;
  const ask = (method: 'HEAD' | 'GET', path: string) => follow(fetchImpl, `https://${p.apiHost}/v2/${p.repo}/${path}`, {
    method, headers: { accept: MANIFEST_ACCEPT, ...(token ? { authorization: `Bearer ${token}` } : {}) },
  }, deadline);
  const head = () => ask('HEAD', `manifests/${p.reference}`);
  try {
    let r = await head();
    if (r.status === 401) {
      const ch = bearerChallenge(r.headers.get('www-authenticate'));
      if (!ch) return { public: false, status: 401, reason: `${p.registry} asks for credentials to read ${p.repo}` };
      let realm: URL;
      try { realm = new URL(ch.realm); } catch { return { public: null, reason: `${p.registry} named a malformed token realm` }; }
      if (realm.protocol !== 'https:' || refusedRegistryHost(realm.host)) return { public: null, reason: `${p.registry} named a token realm this control plane does not call: ${realm.host}` };
      if (ch.service) realm.searchParams.set('service', ch.service);
      realm.searchParams.set('scope', `repository:${p.repo}:pull`);
      const t = await follow(fetchImpl, realm.toString(), { method: 'GET' }, deadline);
      if (t.status === 401 || t.status === 403) return { public: false, status: t.status, reason: `${p.registry} gives no anonymous token for ${p.repo}` };
      if (!t.ok) return { public: null, reason: `${p.registry} token endpoint answered ${t.status}` };
      const body = await t.json().catch(() => null) as { token?: unknown; access_token?: unknown } | null;
      token = typeof body?.token === 'string' ? body.token : typeof body?.access_token === 'string' ? body.access_token : null;
      if (!token) return { public: null, reason: `${p.registry} token endpoint answered no token` };
      r = await head();
    }
    if (r.ok && arch) {
      const m = await (await ask('GET', `manifests/${p.reference}`)).json() as { manifests?: { platform?: Platform }[]; config?: { digest: string } };
      const runs: (Platform | undefined)[] = m.manifests?.map((x) => x.platform) ?? [await (await ask('GET', `blobs/${m.config!.digest}`)).json() as Platform];
      if (!runs.some((x) => x?.os === 'linux' && x.architecture === arch)) return { public: false, status: 404, reason: `${p.registry}/${p.repo}:${p.reference} has no linux/${arch} image` };
    }
    if (r.ok) return { public: true };
    if (r.status === 401 || r.status === 403 || r.status === 404) {
      return { public: false, status: r.status, reason: `an anonymous pull cannot read ${p.registry}/${p.repo}:${p.reference} (${r.status}): private, behind registry auth, or missing` };
    }
    return { public: null, reason: `${p.registry} answered ${r.status} for ${p.repo}:${p.reference}` };
  } catch (e) {
    return { public: null, reason: `${p.registry} did not answer: ${(e as Error).message}` };
  }
}
