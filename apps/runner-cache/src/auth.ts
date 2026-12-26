// Who is calling: the GitHub runtime token (what GitHub says the job may do)
// and the VM binding (which org, repository and job the control plane booted
// this VM for). Trust comes from those two, never from anything the VM asserts.
//
// The VM is identified by the address its packets come from on the sandbox
// bridge. The host's anti-spoof sets bind each TAP to its allocated address
// (hosts/host-agent/internal/l2iso), and the control plane resolves
// (this host, that address) to the one live sandbox placed there. The runtime
// token is checked on top: its repository must be the binding's, so even a
// spoofed address gains nothing without that repository's live job token.
import { createRemoteJWKSet, decodeJwt, decodeProtectedHeader, jwtVerify, type JWTPayload } from 'jose';
import { parseAc, type AcScope } from './scope.ts';

// ─── runtime token ─────────────────────────────────────────────────────────

export type Claims = { ac: AcScope[]; repositoryId: number | null; ownerId: number | null; payload: JWTPayload };

export interface TokenVerifier { verify(token: string): Promise<Claims | null> }

const num = (v: unknown): number | null => {
  const n = typeof v === 'string' ? Number(v) : typeof v === 'number' ? v : NaN;
  return Number.isSafeInteger(n) && n > 0 ? n : null;
};

export function claimsOf(payload: JWTPayload): Claims {
  return {
    ac: parseAc(payload.ac),
    repositoryId: num(payload.repository_id ?? payload.repositoryId),
    ownerId: num(payload.repository_owner_id ?? payload.repositoryOwnerId),
    payload,
  };
}

const bearer = (h: string | null) => (h && /^bearer\s+/i.test(h) ? h.replace(/^bearer\s+/i, '').trim() : null);
export const tokenFrom = (req: Request) => bearer(req.headers.get('authorization'));

/**
 * Production: RS256 against the issuer's JWKS. Pin the issuer and audience
 * observed on a real runtime token (docs/internal/runner-cache.md).
 */
export function jwksVerifier(o: {
  jwksUrl: string; issuer?: string | string[]; audience?: string | string[]; skewS?: number;
  /** Told why a token was refused, with only its unverified iss/aud/kid/alg (never the token or its scopes). */
  onReject?: (f: { reason: string; iss?: string; aud?: unknown; kid?: string; alg?: string }) => void;
}): TokenVerifier {
  const jwks = createRemoteJWKSet(new URL(o.jwksUrl), { cooldownDuration: 30_000, cacheMaxAge: 10 * 60_000 });
  return {
    async verify(token) {
      try {
        const { payload } = await jwtVerify(token, jwks, {
          issuer: o.issuer, audience: o.audience, clockTolerance: o.skewS ?? 60, algorithms: ['RS256'], requiredClaims: ['exp'],
        });
        return claimsOf(payload);
      } catch (e) {
        if (o.onReject) {
          let shape: { iss?: string; aud?: unknown; kid?: string; alg?: string } = {};
          try {
            const h = decodeProtectedHeader(token), p = decodeJwt(token);
            shape = { iss: p.iss, aud: p.aud, kid: h.kid, alg: h.alg };
          } catch { /* not a JWT at all */ }
          o.onReject({ reason: (e as { code?: string }).code ?? String(e).slice(0, 120), ...shape });
        }
        return null;
      }
    },
  };
}

/** Test mode only: HS256 with a shared secret, so local tests can mint tokens. */
export function hs256Verifier(secret: string): TokenVerifier {
  const key = new TextEncoder().encode(secret);
  return {
    async verify(token) {
      try {
        const { payload } = await jwtVerify(token, key, { algorithms: ['HS256'], clockTolerance: 60, requiredClaims: ['exp'] });
        return claimsOf(payload);
      } catch {
        return null;
      }
    },
  };
}

// ─── VM binding ────────────────────────────────────────────────────────────

/**
 * What the control plane knows about the runner VM at an address
 * (apps/api/src/runners/cacheBinding.ts, the same shape). `orgId` and
 * `repoId` are the tenancy: every entry is stored and found under both.
 */
export type VmBinding = {
  sandboxId: string;
  /** The Platinum org the VM runs for. */
  orgId: string;
  /** GitHub's repository id and owner id of the job's repository. */
  repoId: number;
  ownerId: number;
  repo: string;
  runnerName: string;
  /** True once the control plane has the VM's job and its run (the event). */
  enriched: boolean;
  jobId?: number | null;
  runId?: number | null;
  event?: string | null;
  headRepoId?: number | null;
  sha?: string | null;
  /** Informational: scopes come from the token's `ac`. */
  ref?: string | null;
  defaultBranch?: string | null;
  /**
   * The runner takes one repository's jobs alone (repository scope). False:
   * an organization's runner, whose job may be of any of its repositories.
   * Informational: the git warm cache serves either only once its job is
   * known, during that job's checkout (server.ts).
   */
  repoOnly?: boolean;
  /** The ESLint result cache mode the control plane opted the repository into (eslint.ts); absent or null: refused. */
  eslintCache?: 'safe' | 'local' | 'all' | null;
};

export interface BindingResolver {
  /** `fresh` bypasses any cache (used while waiting for enrichment). */
  resolve(guestIp: string, o?: { fresh?: boolean }): Promise<VmBinding | null>;
}

/** Fixed bindings: tests and single-box development. */
export class StaticBindings implements BindingResolver {
  map = new Map<string, VmBinding>();
  constructor(init: Record<string, VmBinding> = {}) { for (const [k, v] of Object.entries(init)) this.map.set(k, v); }
  set(ip: string, b: VmBinding) { this.map.set(ip, b); }
  delete(ip: string) { this.map.delete(ip); }
  async resolve(ip: string) { return this.map.get(ip) ?? null; }
}

/**
 * The control plane's `POST /internal/hosts/self/runner-cache/binding`, with
 * this host's own key (the key names the host, so the answer is only ever
 * about a sandbox placed here). Answers are cached for ttlMs. If the control
 * plane is unreachable a cached answer is used until it is ttlMs old; after
 * that the VM is unknown and every call misses.
 */
export class ControlPlaneBindings implements BindingResolver {
  private cache = new Map<string, { at: number; b: VmBinding | null }>();
  constructor(private o: { url: string; hostKey: string; hostId?: string; ttlMs?: number; timeoutMs?: number }) {}

  async resolve(ip: string, opt: { fresh?: boolean } = {}): Promise<VmBinding | null> {
    const ttl = this.o.ttlMs ?? 10_000;
    const hit = this.cache.get(ip);
    if (hit && !opt.fresh && Date.now() - hit.at < ttl) return hit.b;
    const url = new URL(`/internal/hosts/${encodeURIComponent(this.o.hostId || 'self')}/runner-cache/binding`, this.o.url);
    // One retry: a control plane under a burst can miss a single deadline, and
    // a miss here is "unknown vm", which costs the job its cache.
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const r = await fetch(url, {
          method: 'POST',
          headers: { authorization: `Bearer ${this.o.hostKey}`, 'content-type': 'application/json' },
          body: JSON.stringify({ ip }),
          signal: AbortSignal.timeout(this.o.timeoutMs ?? 5000),
        });
        const b = r.status === 404 ? null : r.ok ? ((await r.json()) as { binding: VmBinding }).binding : undefined;
        if (b === undefined) throw new Error(`control plane ${r.status}`);
        this.cache.set(ip, { at: Date.now(), b });
        if (this.cache.size > 10_000) this.cache.delete(this.cache.keys().next().value!);
        return b;
      } catch { /* retried once, then the cached answer or unknown */ }
    }
    return hit && Date.now() - hit.at < ttl ? hit.b : null;
  }
}
