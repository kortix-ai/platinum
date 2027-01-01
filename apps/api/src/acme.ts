// A MINIMAL ACME CLIENT (RFC 8555), for one thing: a DNS-01 wildcard order finalized with a CSR the
// requester made (directCert.ts; the host keeps its key, apps/edge/src/csr.ts).
//
// Every request is a JWS (RFC 7515, flattened JSON) signed ES256 with the account key: `jwk` in the
// protected header for newAccount, `kid` (the account URL) after. Each carries a fresh nonce (the
// last response's Replay-Nonce, else HEAD newNonce) and its own URL; a badNonce answer is retried
// once with the nonce it brought. POST-as-GET (empty payload) reads an order, an authorization or
// the certificate. node:crypto signs; nothing here depends on a library.

import { createHash, createPrivateKey, createPublicKey, sign, type KeyObject } from 'node:crypto';

export const LETS_ENCRYPT = 'https://acme-v02.api.letsencrypt.org/directory';
export const LETS_ENCRYPT_STAGING = 'https://acme-staging-v02.api.letsencrypt.org/directory';

const b64u = (b: Buffer | Uint8Array | string) => Buffer.from(b as any).toString('base64url');

export class AcmeError extends Error {
  constructor(message: string, readonly status: number, readonly type?: string) { super(message); this.name = 'AcmeError'; }
}

/** The account's public JWK, members in the RFC 7638 order. */
export function publicJwk(key: KeyObject): { crv: string; kty: string; x: string; y: string } {
  const pub = key.type === 'public' ? key : createPublicKey(key);
  const j = pub.export({ format: 'jwk' }) as { crv: string; kty: string; x: string; y: string };
  if (j.kty !== 'EC' || j.crv !== 'P-256') throw new Error('the ACME account key must be EC P-256');
  return { crv: j.crv, kty: j.kty, x: j.x, y: j.y };
}

/** RFC 7638 thumbprint of the account key, for key authorizations. */
export function jwkThumbprint(key: KeyObject): string {
  const j = publicJwk(key);
  return b64u(createHash('sha256').update(JSON.stringify({ crv: j.crv, kty: j.kty, x: j.x, y: j.y })).digest());
}

/** The TXT value a DNS-01 challenge wants at `_acme-challenge.<domain>` (RFC 8555 8.4). */
export function dns01Value(token: string, key: KeyObject): string {
  return b64u(createHash('sha256').update(`${token}.${jwkThumbprint(key)}`).digest());
}

export type AcmeDeps = {
  directoryUrl: string;
  accountKey: KeyObject;
  contact?: string[];
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  log?: (l: string) => void;
};

export type Dns01 = { domain: string; txtName: string; value: string };

export function makeAcme(deps: AcmeDeps) {
  const doFetch = deps.fetchImpl ?? fetch;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const key = deps.accountKey;
  let dir: Record<string, string> | null = null;
  let nonce: string | null = null;
  let kid: string | null = null;

  async function directory(): Promise<Record<string, string>> {
    if (dir) return dir;
    const r = await doFetch(deps.directoryUrl, { signal: AbortSignal.timeout(15_000) });
    if (!r.ok) throw new AcmeError(`ACME directory ${r.status}`, r.status);
    dir = await r.json() as Record<string, string>;
    for (const k of ['newNonce', 'newAccount', 'newOrder']) if (typeof dir[k] !== 'string') throw new AcmeError(`ACME directory has no ${k}`, 0);
    return dir;
  }

  async function freshNonce(): Promise<string> {
    if (nonce) { const n = nonce; nonce = null; return n; }
    const r = await doFetch((await directory()).newNonce, { method: 'HEAD', signal: AbortSignal.timeout(15_000) });
    const n = r.headers.get('replay-nonce');
    if (!n) throw new AcmeError('ACME newNonce gave no Replay-Nonce', r.status);
    return n;
  }

  function jws(url: string, payload: unknown | undefined, n: string, useJwk: boolean): string {
    const protectedHeader = b64u(JSON.stringify({ alg: 'ES256', nonce: n, url, ...(useJwk ? { jwk: publicJwk(key) } : { kid }) }));
    const body = payload === undefined ? '' : b64u(JSON.stringify(payload));
    const signature = sign('sha256', Buffer.from(`${protectedHeader}.${body}`), { key, dsaEncoding: 'ieee-p1363' });
    return JSON.stringify({ protected: protectedHeader, payload: body, signature: b64u(signature) });
  }

  /** One signed POST (payload undefined: POST-as-GET). Retries a badNonce once. */
  async function post(url: string, payload: unknown | undefined, opts: { useJwk?: boolean; accept?: string } = {}): Promise<Response> {
    for (let attempt = 0; ; attempt++) {
      const r = await doFetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/jose+json', ...(opts.accept ? { accept: opts.accept } : {}) },
        body: jws(url, payload, await freshNonce(), !!opts.useJwk),
        signal: AbortSignal.timeout(30_000),
      });
      nonce = r.headers.get('replay-nonce') ?? null;
      if (r.ok) return r;
      const problem = await r.json().catch(() => ({})) as { type?: string; detail?: string };
      if (attempt === 0 && problem.type === 'urn:ietf:params:acme:error:badNonce') continue;
      throw new AcmeError(`ACME ${new URL(url).pathname}: ${r.status} ${problem.type ?? ''} ${problem.detail ?? ''}`.trim(), r.status, problem.type);
    }
  }

  async function account(): Promise<string> {
    if (kid) return kid;
    const r = await post((await directory()).newAccount, {
      termsOfServiceAgreed: true, ...(deps.contact?.length ? { contact: deps.contact } : {}),
    }, { useJwk: true });
    const loc = r.headers.get('location');
    if (!loc) throw new AcmeError('ACME newAccount gave no account URL', r.status);
    kid = loc;
    return kid;
  }

  async function poll<T extends { status: string }>(url: string, done: (o: T) => boolean, what: string, maxMs: number): Promise<T> {
    const end = Date.now() + maxMs;
    for (let wait = 1000; ; wait = Math.min(wait * 2, 8000)) {
      const o = await (await post(url, undefined)).json() as T;
      if (o.status === 'invalid') throw new AcmeError(`ACME ${what} is invalid: ${JSON.stringify(o).slice(0, 400)}`, 0);
      if (done(o)) return o;
      if (Date.now() > end) throw new AcmeError(`ACME ${what} still ${o.status} after ${maxMs} ms`, 0);
      await sleep(wait);
    }
  }

  /**
   * Order `name` (a wildcard allowed), prove it with DNS-01 (`present` puts the TXT record up and
   * resolves once it can be seen; `cleanup` takes it down, whatever happened), finalize with
   * `csrDer` and return the PEM chain.
   */
  async function issue(name: string, csrDer: Uint8Array, hooks: { present: (c: Dns01) => Promise<void>; cleanup: (c: Dns01) => Promise<void> }): Promise<string> {
    await account();
    const orderRes = await post((await directory()).newOrder, { identifiers: [{ type: 'dns', value: name }] });
    const orderUrl = orderRes.headers.get('location');
    const order = await orderRes.json() as { status: string; authorizations: string[]; finalize: string; certificate?: string };
    if (!orderUrl || !Array.isArray(order.authorizations) || typeof order.finalize !== 'string') throw new AcmeError('ACME newOrder answered no order', 0);
    for (const authzUrl of order.authorizations) {
      const authz = await (await post(authzUrl, undefined)).json() as { status: string; identifier: { value: string }; challenges: { type: string; url: string; token: string }[] };
      if (authz.status === 'valid') continue;
      const ch = authz.challenges?.find((c) => c.type === 'dns-01');
      if (!ch) throw new AcmeError(`ACME offers no dns-01 for ${authz.identifier?.value}`, 0);
      const c: Dns01 = { domain: authz.identifier.value, txtName: `_acme-challenge.${authz.identifier.value}`, value: dns01Value(ch.token, key) };
      // present() inside the try: a record it put up before failing (its own wait gave up) still
      // comes down. The first Dev order (2026-12-07) left one behind when present was outside.
      try {
        await hooks.present(c);
        await post(ch.url, {});
        await poll(authzUrl, (a) => a.status === 'valid', `authorization for ${c.domain}`, 180_000);
      } finally {
        await hooks.cleanup(c).catch((e) => deps.log?.(`[acme] TXT cleanup for ${c.txtName} failed: ${(e as Error).message}`));
      }
    }
    await post(order.finalize, { csr: b64u(csrDer) });
    const done = await poll<{ status: string; certificate?: string }>(orderUrl, (o) => o.status === 'valid' && !!o.certificate, `order for ${name}`, 180_000);
    const pem = await (await post(done.certificate!, undefined, { accept: 'application/pem-certificate-chain' })).text();
    if (!pem.includes('BEGIN CERTIFICATE')) throw new AcmeError('ACME certificate download is not PEM', 0);
    return pem;
  }

  return { issue, account };
}

/** An account key from PEM (PT_ACME_ACCOUNT_KEY). */
export function accountKeyFromPem(pem: string): KeyObject {
  const k = createPrivateKey(pem);
  publicJwk(k);
  return k;
}
