// Which buckets a volume may connect to, and how a request names one.
//
// Every provider is reached over its S3-compatible API with an access key
// pair. The preset decides the endpoint (and the region where it is part of
// the endpoint) so a customer only types what is theirs: the bucket, a
// prefix, the keys, and for Cloudflare R2 the account endpoint. A custom
// endpoint must be https and is resolved and checked against the blocked
// address ranges on connect and on every request (net/publicEgress.ts).

export const PROVIDERS = ['aws', 'r2', 'gcs', 'tigris', 'custom'] as const;
export type Provider = typeof PROVIDERS[number];

export class SourceError extends Error {
  constructor(public status: number, public code: string, message: string, public extra: Record<string, unknown> = {}) {
    super(message);
    this.name = 'SourceError';
  }
}

/** Where the bucket is, without its keys: what every API answer may show. */
export type SourceSpec = { provider: Provider; endpoint: string; region: string; bucket: string; prefix: string };
export type SourceKeys = { accessKeyId: string; secretAccessKey: string };
export type SourceInput = SourceSpec & { keys: SourceKeys };

const bad = (m: string) => new SourceError(400, 'bad_request', m);

// S3 bucket naming, plus the underscore Google Cloud Storage allows.
const BUCKET_RE = /^[a-z0-9][a-z0-9._-]{1,61}[a-z0-9]$/;
const REGION_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;
// Access key ids are short printable tokens; secrets are base64-ish. Neither
// may hold whitespace or control bytes, which would only ever be a paste error.
const KEY_RE = /^[\x21-\x7e]{1,256}$/;
const R2_HOST_RE = /^[a-f0-9]{32}\.(eu\.|fedramp\.)?r2\.cloudflarestorage\.com$/;
/** Longest prefix accepted: S3 keys are at most 1024 bytes and files need room. */
export const MAX_PREFIX_BYTES = 512;

const utf8Len = (s: string) => Buffer.byteLength(s, 'utf8');

/**
 * A prefix as stored: '' for the whole bucket, else segments ending in '/'
 * so `data` never matches `data2/x`. No empty, '.' or '..' segments.
 */
export function normalizePrefix(raw: unknown): string {
  if (raw === undefined || raw === null || raw === '' || raw === '/') return '';
  if (typeof raw !== 'string') throw bad('prefix must be a string');
  if (raw.startsWith('/')) throw bad('prefix must not start with /');
  if (/[\x00-\x1f\x7f]/.test(raw)) throw bad('prefix must not contain control characters');
  const p = raw.endsWith('/') ? raw : `${raw}/`;
  if (utf8Len(p) > MAX_PREFIX_BYTES) throw bad(`prefix is longer than ${MAX_PREFIX_BYTES} bytes`);
  for (const seg of p.slice(0, -1).split('/')) {
    if (seg === '' || seg === '.' || seg === '..') throw bad('prefix must not contain empty, "." or ".." segments');
  }
  return p;
}

/** An https origin (no path, query, fragment or credentials), lowercased host. */
export function normalizeEndpoint(raw: unknown): string {
  if (typeof raw !== 'string' || !raw.trim()) throw bad('endpoint is required for this provider');
  let u: URL;
  try { u = new URL(raw.trim()); } catch { throw bad('endpoint must be a URL such as https://s3.example.com'); }
  if (u.protocol !== 'https:') throw new SourceError(400, 'source_endpoint_not_allowed', 'endpoint must use https');
  if (u.username || u.password) throw bad('endpoint must not contain credentials');
  if ((u.pathname && u.pathname !== '/') || u.search || u.hash) throw bad('endpoint must be an origin only, such as https://s3.example.com');
  return u.origin;
}

function presetEndpoint(provider: Provider, region: string, endpoint: unknown): string {
  switch (provider) {
    case 'aws': return `https://s3.${region}.amazonaws.com`;
    case 'gcs': return 'https://storage.googleapis.com';
    case 'tigris': return 'https://t3.storage.dev';
    case 'r2': {
      const e = normalizeEndpoint(endpoint);
      if (!R2_HOST_RE.test(new URL(e).hostname)) throw bad('a Cloudflare R2 endpoint is https://<account id>.r2.cloudflarestorage.com');
      return e;
    }
    case 'custom': return normalizeEndpoint(endpoint);
  }
}

export const defaultRegion = (p: Provider) => (p === 'aws' ? 'us-east-1' : 'auto');

/** Validate a request's `source` object. Throws SourceError(400) naming the field. */
export function normalizeSourceInput(body: unknown): SourceInput {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw bad('source must be an object');
  const b = body as Record<string, unknown>;
  const provider = b.provider as Provider;
  if (!PROVIDERS.includes(provider)) throw bad(`source.provider must be one of ${PROVIDERS.join(', ')}`);
  if (typeof b.bucket !== 'string' || !BUCKET_RE.test(b.bucket) || b.bucket.includes('..')) {
    throw bad('source.bucket must be a bucket name: 3-63 lowercase letters, digits, dots, dashes or underscores');
  }
  const region = b.region === undefined || b.region === null || b.region === '' ? defaultRegion(provider) : b.region;
  if (typeof region !== 'string' || !REGION_RE.test(region)) throw bad('source.region must be a region name such as us-east-1');
  if (provider !== 'r2' && provider !== 'custom' && b.endpoint !== undefined && b.endpoint !== null && b.endpoint !== '') {
    // The preset owns these endpoints; accepting another would let a typo
    // (or anything else) send the keys somewhere the provider is not.
    if (normalizeEndpoint(b.endpoint) !== presetEndpoint(provider, region, undefined)) {
      throw bad(`source.endpoint is set by the ${provider} preset; leave it out or use provider "custom"`);
    }
  }
  const endpoint = presetEndpoint(provider, region, b.endpoint);
  const accessKeyId = b.access_key_id;
  const secretAccessKey = b.secret_access_key;
  if (typeof accessKeyId !== 'string' || !KEY_RE.test(accessKeyId)) throw bad('source.access_key_id is required');
  if (typeof secretAccessKey !== 'string' || !KEY_RE.test(secretAccessKey)) throw bad('source.secret_access_key is required');
  return { provider, endpoint, region, bucket: b.bucket, prefix: normalizePrefix(b.prefix), keys: { accessKeyId, secretAccessKey } };
}
