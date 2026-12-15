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
// Only HTTPS, never to a loopback or literal-IP registry or token realm (the
// call runs on a control plane with the operator's request). HEAD manifest
// requests do not count against Docker Hub's anonymous pull limit.
import { qualifyImageRef } from './api/templates';

export type PullAnswer =
  | { public: true }
  | { public: false; status: number; reason: string }
  | { public: null; reason: string };

const MANIFEST_ACCEPT = [
  'application/vnd.oci.image.index.v1+json',
  'application/vnd.docker.distribution.manifest.list.v2+json',
  'application/vnd.oci.image.manifest.v1+json',
  'application/vnd.docker.distribution.manifest.v2+json',
].join(', ');

/** Registries whose API answers on another host than the one in the image name. */
const API_HOST: Record<string, string> = { 'docker.io': 'registry-1.docker.io', 'index.docker.io': 'registry-1.docker.io' };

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
  if (at !== -1) { reference = rest.slice(at + 1); rest = rest.slice(0, at); }
  else {
    const colon = rest.lastIndexOf(':');
    if (colon > rest.lastIndexOf('/')) { reference = rest.slice(colon + 1); rest = rest.slice(0, colon); }
  }
  if (!rest || !reference) return null;
  return { registry, apiHost: API_HOST[registry] ?? registry, repo: rest, reference };
}

/** A host a control plane must not be sent to by an image name: loopback, a literal IP, a single label. */
export function refusedRegistryHost(host: string): boolean {
  const h = host.toLowerCase().replace(/:\d+$/, '');
  if (h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.internal') || h.endsWith('.local')) return true;
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(h) || h.startsWith('[') || h.includes('::')) return true;
  return !h.includes('.');
}

/** The Bearer challenge's parameters (realm, service, scope), or null. */
export function bearerChallenge(header: string | null): Record<string, string> | null {
  if (!header || !/^bearer\s/i.test(header)) return null;
  const out: Record<string, string> = {};
  for (const m of header.slice(7).matchAll(/([a-zA-Z]+)="([^"]*)"/g)) out[m[1].toLowerCase()] = m[2];
  return out.realm ? out : null;
}

type Fetch = (url: string, init?: RequestInit) => Promise<Response>;

/** Whether an anonymous client can pull `ref`'s manifest. Never throws. */
export async function anonymousPull(ref: string, fetchImpl: Fetch = fetch, timeoutMs = 10_000): Promise<PullAnswer> {
  const p = parseImageRef(ref);
  if (!p) return { public: false, status: 400, reason: `not an image reference: ${ref}` };
  if (refusedRegistryHost(p.apiHost)) return { public: false, status: 400, reason: `registry ${p.registry} is not a public registry host` };
  const manifest = `https://${p.apiHost}/v2/${p.repo}/manifests/${p.reference}`;
  const head = (token?: string) => fetchImpl(manifest, {
    method: 'HEAD', redirect: 'follow', signal: AbortSignal.timeout(timeoutMs),
    headers: { accept: MANIFEST_ACCEPT, ...(token ? { authorization: `Bearer ${token}` } : {}) },
  });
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
      const t = await fetchImpl(realm.toString(), { method: 'GET', redirect: 'follow', signal: AbortSignal.timeout(timeoutMs) });
      if (t.status === 401 || t.status === 403) return { public: false, status: t.status, reason: `${p.registry} gives no anonymous token for ${p.repo}` };
      if (!t.ok) return { public: null, reason: `${p.registry} token endpoint answered ${t.status}` };
      const body = await t.json().catch(() => null) as { token?: unknown; access_token?: unknown } | null;
      const token = typeof body?.token === 'string' ? body.token : typeof body?.access_token === 'string' ? body.access_token : null;
      if (!token) return { public: null, reason: `${p.registry} token endpoint answered no token` };
      r = await head(token);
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
