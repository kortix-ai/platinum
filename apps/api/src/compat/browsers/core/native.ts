// The production BrowserBackend: every call is a /v1/browsers request sent through the control
// plane's own app, in-process (internalRequest.ts, as the volume S3 API does for /v1/volumes). So
// a vendor call meets every rule a native call meets: the API key's scopes, suspension, the
// soft-delete, spend and credit gates, quotas and limits, cross-region routing, idempotency and
// the audit log, with the native handler's own answers. Nothing here touches the database.
//
// The caller's identity rides on the Request (authMiddleware takes it, no second verification).
// The caller's own key also goes along as `Authorization`: a browser another region holds is
// forwarded there by the native router (crossRegionProxy.ts), and that region authenticates the
// caller's credential exactly as it would a direct call. Nothing else ever sees that header.

import { internalRequest } from '../../../internalRequest';
import { cdpPages } from './cdpPages';
import { BrowserCompatError, NativeFieldUnsupported } from './errors';
import {
  OPTIONAL_NATIVE_FIELDS, type AuthCtx, type BrowserBackend, type CdpPage, type ListQuery, type LiveMode,
  type NativeBrowser, type NativeCreate, type NativeLiveUrl, type NativeProfile, type OptionalNativeField,
} from './types';

export type Dispatch = (req: Request) => Response | Promise<Response>;

/** Who the caller is to the native audit log and rate limits: the vendor request's own client. */
export const FORWARDED_HEADERS = ['x-pt-peer-ip', 'x-forwarded-for', 'x-real-ip', 'cf-connecting-ip', 'user-agent'];

const BASE = '/v1/browsers';

/**
 * Optional create fields this process's own native route refused, until when. Such a refusal
 * holds until a deploy, so later creates skip the refused attempt (and its audit row). Only a
 * refusal this process answered itself counts: a create forwarded to another region
 * (crossRegionProxy.ts, x-pt-served-by on the answer) may meet an older build there, and that must
 * not stop this process from sending the field to its own route. Entries expire, so even a
 * wrong one costs at most UNSERVED_TTL_MS.
 */
export const UNSERVED_TTL_MS = 10 * 60_000;
const unserved = new Map<OptionalNativeField, number>();
export const __resetUnservedForTests = () => unserved.clear();
const isUnserved = (f: OptionalNativeField, now = Date.now()) => (unserved.get(f) ?? 0) > now;
const seg = (id: string) => encodeURIComponent(id);

/** The keys a strict native body refused (zod: `body: Unrecognized key(s): "a", "b"`). */
export function unrecognizedKeys(message: string): string[] {
  const keys: string[] = [];
  for (const part of message.split('; ')) {
    const m = /^body: Unrecognized keys?: (.+)$/.exec(part);
    if (m) for (const q of m[1].matchAll(/"([^"]+)"/g)) keys.push(q[1]);
  }
  return keys;
}

/** A native refusal as a BrowserCompatError: the native status, code and message, unchanged. */
export function fromNative(status: number, body: any, retryAfter?: string | null): BrowserCompatError {
  const message = typeof body?.error === 'string' ? body.error : typeof body === 'string' && body ? body : `request failed (${status})`;
  const ra = retryAfter ? Number(retryAfter) : NaN;
  return new BrowserCompatError(status, message, {
    code: typeof body?.code === 'string' ? body.code : undefined,
    retryAfterS: Number.isFinite(ra) && ra > 0 ? ra : undefined,
  });
}

/** One page read per browser at a time (a second caller shares the first's answer), and at most
 *  PAGES_PER_ORG at once per organization on this process: each holds a CDP connection and up to
 *  cdpPages' byte cap. Past it, the read is refused (the vendor answers without pages). */
export const PAGES_PER_ORG = 2;
const pagesInflight = new Map<string, Promise<CdpPage[]>>();
const pagesPerOrg = new Map<string, number>();

export function boundedPages(orgId: string, browserId: string, read: () => Promise<CdpPage[]>): Promise<CdpPage[]> {
  const same = pagesInflight.get(browserId);
  if (same) return same;
  const n = pagesPerOrg.get(orgId) ?? 0;
  if (n >= PAGES_PER_ORG) {
    return Promise.reject(new BrowserCompatError(503, 'the browser\'s pages could not be read: other page reads of this organization are running', { code: 'busy', retryAfterS: 1 }));
  }
  pagesPerOrg.set(orgId, n + 1);
  const p = read().finally(() => {
    pagesInflight.delete(browserId);
    const left = (pagesPerOrg.get(orgId) ?? 1) - 1;
    if (left > 0) pagesPerOrg.set(orgId, left); else pagesPerOrg.delete(orgId);
  });
  pagesInflight.set(browserId, p);
  return p;
}

/** An instant release's `deleting` (its sandbox still going) is, to every vendor, a session that ended. */
export function ended(b: NativeBrowser): NativeBrowser {
  return (b?.status as string) === 'deleting' ? { ...b, status: 'deleted' } : b;
}

export function nativeBackend(opts: { auth: AuthCtx; token: string; dispatch: Dispatch; from: Request }): BrowserBackend {
  const { auth, token, dispatch, from } = opts;

  async function call<T>(method: string, path: string, body?: unknown, extra?: Record<string, string>): Promise<{ status: number; body: T; headers: Headers }> {
    const headers = new Headers();
    for (const h of FORWARDED_HEADERS) { const v = from.headers.get(h); if (v !== null) headers.set(h, v); }
    headers.set('authorization', `Bearer ${token}`);
    for (const [k, v] of Object.entries(extra ?? {})) headers.set(k, v);
    const init: RequestInit = { method, headers };
    if (body !== undefined) { init.body = JSON.stringify(body); headers.set('content-type', 'application/json'); }
    const res = await dispatch(internalRequest(BASE + path, init, auth));
    const text = await res.text();
    let parsed: any = null;
    try { parsed = text ? JSON.parse(text) : null; } catch { parsed = text; }
    if (res.status >= 400) {
      throw Object.assign(fromNative(res.status, parsed, res.headers.get('retry-after')), { servedBy: res.headers.get('x-pt-served-by') });
    }
    return { status: res.status, body: parsed as T, headers: res.headers };
  }

  const backend: BrowserBackend = {
    orgId: auth.orgId,

    async create(body: NativeCreate, o?: { idempotencyKey?: string }) {
      const known = OPTIONAL_NATIVE_FIELDS.filter((f) => body[f] !== undefined && isUnserved(f));
      if (known.length) throw new NativeFieldUnsupported(known, 'refused earlier by this process');
      try {
        const res = await call<NativeBrowser & { cdp_url: string }>('POST', '', body, o?.idempotencyKey ? { 'idempotency-key': o.idempotencyKey } : undefined);
        return res.body;
      } catch (e) {
        if (e instanceof BrowserCompatError && e.status === 400) {
          const keys = unrecognizedKeys(e.message);
          if (keys.length && keys.every((k) => (OPTIONAL_NATIVE_FIELDS as readonly string[]).includes(k))) {
            if (!(e as { servedBy?: string | null }).servedBy) {
              for (const k of keys) unserved.set(k as OptionalNativeField, Date.now() + UNSERVED_TTL_MS);
            }
            throw new NativeFieldUnsupported(keys as OptionalNativeField[], e.message);
          }
        }
        throw e;
      }
    },

    async get(id) {
      return ended((await call<NativeBrowser>('GET', `/${seg(id)}`)).body);
    },

    async list(q: ListQuery) {
      const qs = new URLSearchParams({ limit: String(q.limit), offset: String(q.offset) });
      for (const [k, v] of Object.entries(q.metadata ?? {})) qs.append(`metadata[${k}]`, v);
      const r = (await call<{ rows: NativeBrowser[]; total: number; has_more: boolean; regions?: { asked?: string[] } }>('GET', `?${qs}`)).body;
      return { rows: (r.rows ?? []).map(ended), total: r.total ?? 0, has_more: !!r.has_more, fanout: (r.regions?.asked?.length ?? 0) > 0 };
    },

    async delete(id) {
      // DESTROY(compat-delete-browser): the caller's own release or delete, forwarded to the browser route.
      await call('DELETE', `/${seg(id)}`);
    },

    async cdpUrl(id, ttlSeconds) {
      return (await call<{ cdp_url: string; expires_at: string }>('POST', `/${seg(id)}/cdp-url`, ttlSeconds ? { ttl_seconds: ttlSeconds } : {})).body;
    },

    async liveUrl(id, mode: LiveMode, ttlSeconds) {
      return (await call<NativeLiveUrl>('POST', `/${seg(id)}/live-url`, { mode, ...(ttlSeconds ? { ttl_seconds: ttlSeconds } : {}) })).body;
    },

    async pages(id) {
      return boundedPages(auth.orgId, id, async () => cdpPages((await backend.cdpUrl(id, 60)).cdp_url));
    },

    async saveProfile(browserId, profileId) {
      await call('POST', `/${seg(browserId)}/save-profile`, { profile_id: profileId });
    },

    async createProfile(input) {
      return (await call<NativeProfile>('POST', '/profiles', input)).body;
    },

    async listProfiles(q) {
      const qs = new URLSearchParams({ limit: String(q.limit) });
      if (q.offset) qs.set('offset', String(q.offset));
      for (const [k, v] of Object.entries(q.metadata ?? {})) qs.append(`metadata[${k}]`, v);
      return (await call<{ rows: NativeProfile[] }>('GET', `/profiles?${qs}`)).body.rows ?? [];
    },

    async getProfile(id) {
      return (await call<NativeProfile>('GET', `/profiles/${seg(id)}`)).body;
    },

    async deleteProfile(id) {
      await call('DELETE', `/profiles/${seg(id)}`);
    },

    async updateProfile(id, patch) {
      return (await call<NativeProfile>('PATCH', `/profiles/${seg(id)}`, patch)).body;
    },
  };
  return backend;
}
