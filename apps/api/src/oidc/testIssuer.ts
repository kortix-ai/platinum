// Test-only: a CI identity provider in memory. Generates signing keys, serves
// its discovery document and JWKS through __setOidcFetchForTests, and signs
// GitHub-, GitLab- and Buildkite-shaped tokens. Nothing here touches the network.

export type TestKey = { kid: string; alg: 'RS256' | 'ES256' | 'EdDSA'; priv: CryptoKey; jwk: Record<string, unknown> };

const enc = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');

export async function makeKey(kid: string, alg: TestKey['alg'] = 'RS256'): Promise<TestKey> {
  const params: any = alg === 'RS256'
    ? { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }
    : alg === 'ES256' ? { name: 'ECDSA', namedCurve: 'P-256' } : { name: 'Ed25519' };
  const pair = await crypto.subtle.generateKey(params, true, ['sign', 'verify']) as CryptoKeyPair;
  const jwk = await crypto.subtle.exportKey('jwk', pair.publicKey) as Record<string, unknown>;
  delete jwk.key_ops; delete jwk.ext;
  return { kid, alg, priv: pair.privateKey, jwk: { ...jwk, kid, use: 'sig', alg } };
}

export async function sign(key: TestKey, claims: Record<string, unknown>, header: Record<string, unknown> = {}): Promise<string> {
  const h = enc({ alg: key.alg, typ: 'JWT', kid: key.kid, ...header });
  const p = enc(claims);
  const algo: any = key.alg === 'RS256' ? { name: 'RSASSA-PKCS1-v1_5' }
    : key.alg === 'ES256' ? { name: 'ECDSA', hash: 'SHA-256' } : { name: 'Ed25519' };
  const sig = await crypto.subtle.sign(algo, key.priv, new TextEncoder().encode(`${h}.${p}`));
  return `${h}.${p}.${Buffer.from(sig).toString('base64url')}`;
}

/** Issuers keyed by their issuer URL; `fetches` counts every GET so caching can be asserted. */
export class FakeIssuers {
  keys = new Map<string, TestKey[]>();
  fetches: string[] = [];
  down = new Set<string>();

  add(issuer: string, keys: TestKey[]) { this.keys.set(issuer, keys); }

  fetch = async (url: string): Promise<unknown> => {
    this.fetches.push(url);
    for (const [iss, keys] of this.keys) {
      if (this.down.has(iss)) continue;
      if (url === `${iss}/.well-known/openid-configuration`) return { issuer: iss, jwks_uri: `${iss}/.well-known/jwks` };
      if (url === `${iss}/.well-known/jwks`) return { keys: keys.map((k) => k.jwk) };
    }
    throw new Error('HTTP 404');
  };
}

export const now = () => Math.floor(Date.now() / 1000);

export function githubClaims(over: Record<string, unknown> = {}) {
  return {
    iss: 'https://token.actions.githubusercontent.com', aud: 'https://github.com/acme',
    sub: 'repo:acme/app:ref:refs/heads/main', repository: 'acme/app', repository_owner: 'acme',
    repository_owner_id: '1001', repository_id: '2002', ref: 'refs/heads/main', workflow: 'ci',
    run_id: '777', jti: 'jti-gh-1', iat: now() - 5, nbf: now() - 5, exp: now() + 300, ...over,
  };
}

export function gitlabClaims(over: Record<string, unknown> = {}) {
  return {
    iss: 'https://gitlab.com', aud: 'https://api.platinum.test',
    sub: 'project_path:acme/app:ref_type:branch:ref:main', namespace_id: '42', namespace_path: 'acme',
    project_id: '43', project_path: 'acme/app', ref: 'main', ref_type: 'branch', pipeline_id: '9', job_id: '10',
    iat: now() - 5, nbf: now() - 5, exp: now() + 300, ...over,
  };
}

export function buildkiteClaims(over: Record<string, unknown> = {}) {
  return {
    iss: 'https://agent.buildkite.com', aud: 'platinum',
    sub: 'organization:acme:pipeline:app:ref:refs/heads/main:commit:abc123:step:build',
    organization_slug: 'acme', pipeline_slug: 'app', build_number: 12, build_branch: 'main', job_id: 'job-1',
    iat: now() - 5, nbf: now() - 5, exp: now() + 300, ...over,
  };
}
