// A volume's S3 bucket configuration (volumes.s3_config): what the volume S3
// API (api/volumeS3.ts) applies to the volume as a bucket.
//
//   cors       S3 CORS rules: a browser on an allowed origin may call the
//              bucket (a presigned PUT straight from the page). Answered on
//              OPTIONS before any credential, as S3 does.
//   lifecycle  S3 lifecycle rules, prefix + Expiration.Days, and
//              AbortIncompleteMultipartUpload.DaysAfterInitiation: the region
//              leader deletes what has expired (volumeS3.ts sweepS3Lifecycle).
//   upload     limits on every object written through S3: its largest size,
//              and the Content-Types it may have.
//   public_read true: anyone may GET or HEAD an object by URL, unsigned, at
//              /<volume id>/<key> (volumeS3.ts anonymousRead). Never a listing,
//              never a write. Absent: every request is signed.
//
// Set as JSON (PUT /v1/volumes/:v/s3-config) or as S3 XML (PutBucketCors,
// PutBucketLifecycleConfiguration). Both go through parseS3Config: one
// validator, one stored shape. What S3 has and this does not (a lifecycle
// Date, transitions, noncurrent versions, tag filters) is refused, never
// stored and ignored.

import { mappable, MAX_MAPPED_KEYS } from './s3MappedKeys';

export type CorsRule = { id?: string; allowed_origins: string[]; allowed_methods: string[]; allowed_headers?: string[]; expose_headers?: string[]; max_age_seconds?: number };
export type LifecycleRule = { id?: string; enabled: boolean; prefix: string; expiration_days?: number; abort_incomplete_multipart_upload_days?: number };
export type UploadLimits = { max_object_bytes?: number; content_types?: string[] };
export type S3Config = { mapped_keys?: string[]; cors?: CorsRule[]; lifecycle?: LifecycleRule[]; upload?: UploadLimits; public_read?: true };

/** A configuration that cannot be stored, and why. */
export class S3ConfigError extends Error {
  constructor(readonly code: 'InvalidArgument' | 'MalformedXML' | 'NotImplemented', message: string) { super(message); this.name = 'S3ConfigError'; }
}

export const CORS_RULES_MAX = 100;
export const LIFECYCLE_RULES_MAX = 100;
const METHODS = new Set(['GET', 'PUT', 'POST', 'DELETE', 'HEAD']);
const DAYS_MAX = 36_500;
const TEXT_MAX = 1024;

const bad = (m: string) => new S3ConfigError('InvalidArgument', m);
const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

function only(o: Record<string, unknown>, keys: string[], what: string): void {
  for (const k of Object.keys(o)) if (!keys.includes(k)) throw bad(`${what}: unknown field ${JSON.stringify(k)}`);
}

function strings(v: unknown, what: string, opts: { min?: number; max?: number } = {}): string[] {
  if (!Array.isArray(v) || v.some((s) => typeof s !== 'string' || !s || s.length > TEXT_MAX)) throw bad(`${what} must be a list of non-empty strings`);
  if (v.length < (opts.min ?? 0) || v.length > (opts.max ?? 100)) throw bad(`${what} holds ${opts.min ?? 0} to ${opts.max ?? 100} entries`);
  return v as string[];
}

function days(v: unknown, what: string): number {
  if (!Number.isInteger(v) || (v as number) < 1 || (v as number) > DAYS_MAX) throw bad(`${what} must be a whole number of days, 1 to ${DAYS_MAX}`);
  return v as number;
}

function optId(v: unknown, what: string): string | undefined {
  if (v === undefined) return undefined;
  if (typeof v !== 'string' || v.length > 255) throw bad(`${what}.id is a string of at most 255 characters`);
  return v;
}

function corsRule(r: unknown, i: number): CorsRule {
  const what = `cors[${i}]`;
  if (!isObj(r)) throw bad(`${what} must be an object`);
  only(r, ['id', 'allowed_origins', 'allowed_methods', 'allowed_headers', 'expose_headers', 'max_age_seconds'], what);
  const origins = strings(r.allowed_origins, `${what}.allowed_origins`, { min: 1 });
  for (const o of origins) if ((o.match(/\*/g) ?? []).length > 1) throw bad(`${what}.allowed_origins: an origin holds at most one "*"`);
  const methods = strings(r.allowed_methods, `${what}.allowed_methods`, { min: 1, max: 5 }).map((m) => m.toUpperCase());
  for (const m of methods) if (!METHODS.has(m)) throw bad(`${what}.allowed_methods: ${m} is not one of GET, PUT, POST, DELETE, HEAD`);
  const out: CorsRule = { allowed_origins: origins, allowed_methods: [...new Set(methods)] };
  const id = optId(r.id, what);
  if (id !== undefined) out.id = id;
  if (r.allowed_headers !== undefined) {
    const h = strings(r.allowed_headers, `${what}.allowed_headers`);
    for (const x of h) if ((x.match(/\*/g) ?? []).length > 1) throw bad(`${what}.allowed_headers: a header holds at most one "*"`);
    out.allowed_headers = h.map((x) => x.toLowerCase());
  }
  if (r.expose_headers !== undefined) out.expose_headers = strings(r.expose_headers, `${what}.expose_headers`);
  if (r.max_age_seconds !== undefined) {
    if (!Number.isInteger(r.max_age_seconds) || (r.max_age_seconds as number) < 0 || (r.max_age_seconds as number) > 86_400 * 7) throw bad(`${what}.max_age_seconds must be 0 to 604800`);
    out.max_age_seconds = r.max_age_seconds as number;
  }
  return out;
}

function lifecycleRule(r: unknown, i: number): LifecycleRule {
  const what = `lifecycle[${i}]`;
  if (!isObj(r)) throw bad(`${what} must be an object`);
  only(r, ['id', 'enabled', 'prefix', 'expiration_days', 'abort_incomplete_multipart_upload_days'], what);
  if (r.enabled !== undefined && typeof r.enabled !== 'boolean') throw bad(`${what}.enabled must be true or false`);
  const prefix = r.prefix ?? '';
  if (typeof prefix !== 'string' || Buffer.byteLength(prefix) > TEXT_MAX) throw bad(`${what}.prefix must be a string of at most ${TEXT_MAX} bytes`);
  const out: LifecycleRule = { enabled: r.enabled !== false, prefix };
  const id = optId(r.id, what);
  if (id !== undefined) out.id = id;
  if (r.expiration_days !== undefined) out.expiration_days = days(r.expiration_days, `${what}.expiration_days`);
  if (r.abort_incomplete_multipart_upload_days !== undefined) out.abort_incomplete_multipart_upload_days = days(r.abort_incomplete_multipart_upload_days, `${what}.abort_incomplete_multipart_upload_days`);
  if (out.expiration_days === undefined && out.abort_incomplete_multipart_upload_days === undefined) {
    throw bad(`${what} names no action: give expiration_days and/or abort_incomplete_multipart_upload_days`);
  }
  return out;
}

const CONTENT_TYPE_PATTERN = /^(?:\*\/\*|[a-z0-9][a-z0-9!#$&^_.+-]*\/(?:\*|[a-z0-9][a-z0-9!#$&^_.+-]*))$/;

function uploadLimits(u: unknown): UploadLimits {
  if (!isObj(u)) throw bad('upload must be an object');
  only(u, ['max_object_bytes', 'content_types'], 'upload');
  const out: UploadLimits = {};
  if (u.max_object_bytes !== undefined) {
    if (!Number.isSafeInteger(u.max_object_bytes) || (u.max_object_bytes as number) < 1) throw bad('upload.max_object_bytes must be a positive whole number of bytes');
    out.max_object_bytes = u.max_object_bytes as number;
  }
  if (u.content_types !== undefined) {
    const t = strings(u.content_types, 'upload.content_types', { min: 1 }).map((x) => x.toLowerCase());
    for (const x of t) if (!CONTENT_TYPE_PATTERN.test(x)) throw bad(`upload.content_types: ${JSON.stringify(x)} is not a type/subtype, type/* or */*`);
    out.content_types = t;
  }
  return out;
}

/** A stored configuration from a JSON body; null (or {}) for none. Throws S3ConfigError. */
export function parseS3Config(v: unknown): S3Config | null {
  if (v === null || v === undefined) return null;
  if (!isObj(v)) throw bad('the S3 configuration is an object: {cors, lifecycle, upload, public_read, mapped_keys}');
  only(v, ['cors', 'lifecycle', 'upload', 'public_read', 'mapped_keys'], 's3 config');
  const out: S3Config = {};
  if (v.mapped_keys != null) {
    const keys = strings(v.mapped_keys, 'mapped_keys', { max: MAX_MAPPED_KEYS });
    if (new Set(keys).size !== keys.length || !keys.every(mappable)) {
      throw bad('mapped_keys must be distinct keys up to 1024 bytes ending in "/" or a filename longer than 255 bytes, under safe directories');
    }
    if (keys.length) out.mapped_keys = keys;
  }
  if (v.cors !== undefined && v.cors !== null) {
    if (!Array.isArray(v.cors) || v.cors.length > CORS_RULES_MAX) throw bad(`cors is a list of at most ${CORS_RULES_MAX} rules`);
    if (v.cors.length) out.cors = v.cors.map(corsRule);
  }
  if (v.lifecycle !== undefined && v.lifecycle !== null) {
    if (!Array.isArray(v.lifecycle) || v.lifecycle.length > LIFECYCLE_RULES_MAX) throw bad(`lifecycle is a list of at most ${LIFECYCLE_RULES_MAX} rules`);
    if (v.lifecycle.length) out.lifecycle = v.lifecycle.map(lifecycleRule);
  }
  if (v.upload !== undefined && v.upload !== null) {
    const u = uploadLimits(v.upload);
    if (Object.keys(u).length) out.upload = u;
  }
  if (v.public_read !== undefined && v.public_read !== null) {
    if (typeof v.public_read !== 'boolean') throw bad('public_read must be true or false');
    if (v.public_read) out.public_read = true;
  }
  return Object.keys(out).length ? out : null;
}

/** `cfg` with one section replaced (null removes it); null when nothing is left. Pure. */
export function withSection<K extends keyof S3Config>(cfg: S3Config | null | undefined, k: K, v: S3Config[K] | null): S3Config | null {
  const out: S3Config = { ...(cfg ?? {}) };
  if (v === null || v === undefined || (Array.isArray(v) && !v.length)) delete out[k];
  else out[k] = v;
  return Object.keys(out).length ? out : null;
}

// ── matching ────────────────────────────────────────────────────────────────

/** `pattern` with at most one "*" matched against `s`, case-insensitively when asked. Pure. */
function wildcard(pattern: string, s: string, ci = false): boolean {
  const p = ci ? pattern.toLowerCase() : pattern, v = ci ? s.toLowerCase() : s;
  const star = p.indexOf('*');
  if (star < 0) return p === v;
  const head = p.slice(0, star), tail = p.slice(star + 1);
  return v.length >= head.length + tail.length && v.startsWith(head) && v.endsWith(tail);
}

/**
 * The first CORS rule that allows `origin` to send `method` with `headers`
 * (the preflight's Access-Control-Request-Headers; none on an actual request),
 * as S3 picks one. Pure.
 */
export function corsRuleFor(rules: CorsRule[] | undefined, origin: string, method: string, headers: string[] = []): CorsRule | null {
  for (const r of rules ?? []) {
    if (!r.allowed_methods.includes(method.toUpperCase())) continue;
    if (!r.allowed_origins.some((o) => wildcard(o, origin))) continue;
    const allowed = r.allowed_headers ?? [];
    if (!headers.every((h) => allowed.some((a) => wildcard(a, h, true)))) continue;
    return r;
  }
  return null;
}

/** The answer headers for a request from `origin` that `rule` allows. Pure. */
export function corsHeaders(rule: CorsRule, origin: string, preflight?: { method: string; headers: string[] }): Record<string, string> {
  const h: Record<string, string> = {
    'access-control-allow-origin': rule.allowed_origins.includes('*') ? '*' : origin,
    vary: 'Origin, Access-Control-Request-Headers, Access-Control-Request-Method',
  };
  if (rule.expose_headers?.length) h['access-control-expose-headers'] = rule.expose_headers.join(', ');
  if (preflight) {
    h['access-control-allow-methods'] = rule.allowed_methods.join(', ');
    if (preflight.headers.length) h['access-control-allow-headers'] = preflight.headers.join(', ');
    if (rule.max_age_seconds !== undefined) h['access-control-max-age'] = String(rule.max_age_seconds);
  }
  return h;
}

/** Whether `contentType` (parameters ignored) is one `allowed` names; any type when `allowed` is unset. Pure. */
export function contentTypeAllowed(allowed: string[] | undefined, contentType: string | null | undefined): boolean {
  if (!allowed?.length) return true;
  const t = (contentType ?? '').split(';')[0]!.trim().toLowerCase();
  if (!t) return false;
  return allowed.some((a) => a === '*/*' || a === t || (a.endsWith('/*') && t.startsWith(a.slice(0, -1))));
}

// ── S3 XML ──────────────────────────────────────────────────────────────────

const NS = 'http://s3.amazonaws.com/doc/2006-03-01/';
const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const unesc = (s: string) => s.replace(/&(amp|lt|gt|quot|apos|#\d+|#x[0-9a-fA-F]+);/g, (_, e: string) => {
  if (e === 'amp') return '&'; if (e === 'lt') return '<'; if (e === 'gt') return '>'; if (e === 'quot') return '"'; if (e === 'apos') return "'";
  const n = e[1] === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
  if (!(n <= 0x10ffff) || (n >= 0xd800 && n <= 0xdfff)) throw new S3ConfigError('MalformedXML', `&${e}; is not a character`);
  return String.fromCodePoint(n);
});
const el = (tag: string, v: string | number) => `<${tag}>${esc(String(v))}</${tag}>`;
const blocks = (xml: string, tag: string) => [...xml.matchAll(new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}>`, 'g'))].map((m) => m[1]!);
const values = (xml: string, tag: string) => [...xml.matchAll(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`, 'g'))].map((m) => unesc(m[1]!.trim()));
const value = (xml: string, tag: string) => values(xml, tag)[0];
const hasTag = (xml: string, tag: string) => new RegExp(`<${tag}[\\s>/]`).test(xml);

/** A PutBucketCors body as CORS rules (validated). Throws S3ConfigError. */
export function corsFromXml(xml: string): CorsRule[] {
  if (!hasTag(xml, 'CORSConfiguration')) throw new S3ConfigError('MalformedXML', 'the body is not a <CORSConfiguration> document');
  const rules = blocks(xml, 'CORSRule').map((r) => {
    const out: Record<string, unknown> = { allowed_origins: values(r, 'AllowedOrigin'), allowed_methods: values(r, 'AllowedMethod') };
    const id = value(r, 'ID');
    if (id !== undefined) out.id = id;
    const ah = values(r, 'AllowedHeader'), eh = values(r, 'ExposeHeader'), age = value(r, 'MaxAgeSeconds');
    if (ah.length) out.allowed_headers = ah;
    if (eh.length) out.expose_headers = eh;
    if (age !== undefined) out.max_age_seconds = /^\d+$/.test(age) ? Number(age) : age;
    return out;
  });
  if (!rules.length) throw new S3ConfigError('MalformedXML', 'a <CORSConfiguration> holds at least one <CORSRule>');
  return parseS3Config({ cors: rules })!.cors!;
}

export function corsToXml(rules: CorsRule[]): string {
  const body = rules.map((r) => '<CORSRule>' + (r.id ? el('ID', r.id) : '')
    + r.allowed_origins.map((o) => el('AllowedOrigin', o)).join('') + r.allowed_methods.map((m) => el('AllowedMethod', m)).join('')
    + (r.allowed_headers ?? []).map((h) => el('AllowedHeader', h)).join('') + (r.expose_headers ?? []).map((h) => el('ExposeHeader', h)).join('')
    + (r.max_age_seconds !== undefined ? el('MaxAgeSeconds', r.max_age_seconds) : '') + '</CORSRule>').join('');
  return `<CORSConfiguration xmlns="${NS}">${body}</CORSConfiguration>`;
}

/** A PutBucketLifecycleConfiguration body as lifecycle rules (validated). Throws S3ConfigError. */
export function lifecycleFromXml(xml: string): LifecycleRule[] {
  if (!hasTag(xml, 'LifecycleConfiguration')) throw new S3ConfigError('MalformedXML', 'the body is not a <LifecycleConfiguration> document');
  const rules = blocks(xml, 'Rule').map((r) => {
    for (const t of ['Transition', 'NoncurrentVersionExpiration', 'NoncurrentVersionTransition', 'Tag', 'And', 'ObjectSizeGreaterThan', 'ObjectSizeLessThan', 'ExpiredObjectDeleteMarker']) {
      if (hasTag(r, t)) throw new S3ConfigError('NotImplemented', `a lifecycle rule with <${t}> is not served: only a prefix, Expiration.Days and AbortIncompleteMultipartUpload are`);
    }
    const exp = blocks(r, 'Expiration')[0];
    if (exp !== undefined && hasTag(exp, 'Date')) throw new S3ConfigError('NotImplemented', 'an Expiration <Date> is not served: give <Days>');
    const status = value(r, 'Status');
    if (status !== 'Enabled' && status !== 'Disabled') throw new S3ConfigError('MalformedXML', 'a lifecycle <Rule> needs <Status>Enabled</Status> or Disabled');
    const filter = blocks(r, 'Filter')[0];
    const prefix = (filter !== undefined ? value(filter, 'Prefix') : value(r.replace(/<Filter[\s\S]*?<\/Filter>/g, ''), 'Prefix')) ?? '';
    const out: Record<string, unknown> = { enabled: status === 'Enabled', prefix };
    const id = value(r, 'ID');
    if (id !== undefined) out.id = id;
    const d = exp !== undefined ? value(exp, 'Days') : undefined;
    if (d !== undefined) out.expiration_days = /^\d+$/.test(d) ? Number(d) : d;
    const abort = blocks(r, 'AbortIncompleteMultipartUpload')[0];
    const ad = abort !== undefined ? value(abort, 'DaysAfterInitiation') : undefined;
    if (ad !== undefined) out.abort_incomplete_multipart_upload_days = /^\d+$/.test(ad) ? Number(ad) : ad;
    return out;
  });
  if (!rules.length) throw new S3ConfigError('MalformedXML', 'a <LifecycleConfiguration> holds at least one <Rule>');
  return parseS3Config({ lifecycle: rules })!.lifecycle!;
}

export function lifecycleToXml(rules: LifecycleRule[]): string {
  const body = rules.map((r) => '<Rule>' + (r.id ? el('ID', r.id) : '') + `<Filter>${el('Prefix', r.prefix)}</Filter>`
    + el('Status', r.enabled ? 'Enabled' : 'Disabled')
    + (r.expiration_days !== undefined ? `<Expiration>${el('Days', r.expiration_days)}</Expiration>` : '')
    + (r.abort_incomplete_multipart_upload_days !== undefined ? `<AbortIncompleteMultipartUpload>${el('DaysAfterInitiation', r.abort_incomplete_multipart_upload_days)}</AbortIncompleteMultipartUpload>` : '')
    + '</Rule>').join('');
  return `<LifecycleConfiguration xmlns="${NS}">${body}</LifecycleConfiguration>`;
}
