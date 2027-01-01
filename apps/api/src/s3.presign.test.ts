import { describe, expect, it } from 'bun:test';
import { createHash, createHmac } from 'node:crypto';
import { clientS3Cfg, presignObjectUrl, type S3Cfg } from './s3';

// What S3 does with a presigned URL, written from the SigV4 spec and nothing
// else: decode the query, re-encode every name and value per RFC 3986, sort,
// and recompute the signature over that canonical request. A URL whose signer
// canonicalized differently is a 403 SignatureDoesNotMatch at the bucket.
const rfc3986 = (s: string) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase());
const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');
const hmac = (k: Buffer | string, s: string) => createHmac('sha256', k).update(s).digest();

function verifyPresigned(rawUrl: string, method: string, secret: string): boolean {
  const u = new URL(rawUrl);
  const q = [...u.searchParams];
  const get = (k: string) => q.find(([n]) => n === k)?.[1] ?? '';
  const [accessAndDate, ...rest] = get('X-Amz-Credential').split('/');
  void accessAndDate;
  const [date, region, service] = rest;
  const canonicalQuery = q
    .filter(([k]) => k !== 'X-Amz-Signature')
    .map(([k, v]) => [rfc3986(k), rfc3986(v)])
    .sort(([a, x], [b, y]) => (a < b ? -1 : a > b ? 1 : x < y ? -1 : x > y ? 1 : 0))
    .map(([k, v]) => `${k}=${v}`)
    .join('&');
  const path = u.pathname.split('/').map((seg) => rfc3986(decodeURIComponent(seg))).join('/');
  const canonical = [method, path, canonicalQuery, `host:${u.host}`, '', get('X-Amz-SignedHeaders'), 'UNSIGNED-PAYLOAD'].join('\n');
  const scope = `${date}/${region}/${service}/aws4_request`;
  const toSign = ['AWS4-HMAC-SHA256', get('X-Amz-Date'), scope, sha256(canonical)].join('\n');
  let k: Buffer = hmac(`AWS4${secret}`, date!);
  for (const part of [region!, service!, 'aws4_request']) k = hmac(k, part);
  return createHmac('sha256', k).update(toSign).digest('hex') === get('X-Amz-Signature');
}

const cfg = (access: string): S3Cfg => ({
  bucket: 'platinum-bench-cas', endpoint: 'https://s3.fr-par.scw.cloud', access,
  secret: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY', region: 'fr-par', prefix: '',
});

describe('presignObjectUrl signs what S3 will verify', () => {
  it("an access key in Scaleway's key@project form (the bench lane's) signs a URL S3 accepts", async () => {
    // Bun's S3Client.presign() leaves the '@' raw in X-Amz-Credential and signs
    // it raw: S3 re-encodes it as %40 and answers 403 SignatureDoesNotMatch
    // (bench, 2026-10-17: every POST /v1/templates/from-build/presign upload).
    const url = await presignObjectUrl(cfg('SCWEXAMPLEKEY0000000@7ac92d5e-8917-44b5-b959-9c34e802ad5c'),
      'build-contexts/01M57DXV2HQ2F2FYNE99FWBNBP.tar.gz', { method: 'PUT', expiresIn: 3600 });
    expect(new URL(url).search).toContain('X-Amz-Credential=SCWEXAMPLEKEY0000000%407ac92d5e');
    expect(verifyPresigned(url, 'PUT', cfg('').secret)).toBe(true);
  });

  it('a plain access key, and a GET, sign the same way (path-style, unsigned payload, the asked expiry)', async () => {
    const url = await presignObjectUrl(cfg('SCWEXAMPLEKEY0000000'), 'prod/manifests/a b+c.json', { method: 'GET', expiresIn: 60 });
    const u = new URL(url);
    expect(u.origin + u.pathname).toBe('https://s3.fr-par.scw.cloud/platinum-bench-cas/prod/manifests/a%20b%2Bc.json');
    expect(u.searchParams.get('X-Amz-Expires')).toBe('60');
    expect(u.searchParams.get('X-Amz-SignedHeaders')).toBe('host');
    expect(verifyPresigned(url, 'GET', cfg('').secret)).toBe(true);
    expect(verifyPresigned(url, 'PUT', cfg('').secret)).toBe(false); // the method is signed
  });

  it('the verifier is not a rubber stamp: a tampered key or expiry fails', async () => {
    const url = await presignObjectUrl(cfg('SCWEXAMPLEKEY0000000@proj'), 'build-contexts/x.tar.gz', { method: 'PUT', expiresIn: 3600 });
    expect(verifyPresigned(url.replace('X-Amz-Expires=3600', 'X-Amz-Expires=86400'), 'PUT', cfg('').secret)).toBe(false);
    expect(verifyPresigned(url.replace('build-contexts/x', 'build-contexts/y'), 'PUT', cfg('').secret)).toBe(false);
    expect(verifyPresigned(url, 'PUT', 'another-secret')).toBe(false);
  });
});

describe('clientS3Cfg: presigned URLs for API clients use the public endpoint', () => {
  const priv: S3Cfg = { ...cfg('SCWEXAMPLEKEY0000000'), endpoint: 'http://10.0.0.2:9000' };
  const withEnv = async (v: string | undefined, fn: () => Promise<void>) => {
    const prev = process.env.PT_S3_PUBLIC_ENDPOINT;
    if (v === undefined) delete process.env.PT_S3_PUBLIC_ENDPOINT; else process.env.PT_S3_PUBLIC_ENDPOINT = v;
    try { await fn(); } finally {
      if (prev === undefined) delete process.env.PT_S3_PUBLIC_ENDPOINT; else process.env.PT_S3_PUBLIC_ENDPOINT = prev;
    }
  };
  const put = (c: S3Cfg) => presignObjectUrl(c, 'build-contexts/x.tar.gz', { method: 'PUT', expiresIn: 3600 });

  it('unset or blank: the configured endpoint, same object', async () => {
    for (const v of [undefined, '', '  ']) await withEnv(v, async () => {
      expect(clientS3Cfg(priv)).toBe(priv);
      const url = await put(clientS3Cfg(priv));
      expect(new URL(url).origin).toBe('http://10.0.0.2:9000');
      expect(verifyPresigned(url, 'PUT', priv.secret)).toBe(true);
    });
  });

  it('bare host[:port] means https; an explicit scheme is kept; signed for that host', async () => {
    await withEnv('s3.example.com/', async () => {
      const url = await put(clientS3Cfg(priv));
      const u = new URL(url);
      expect(u.origin + u.pathname).toBe('https://s3.example.com/platinum-bench-cas/build-contexts/x.tar.gz');
      expect(verifyPresigned(url, 'PUT', priv.secret)).toBe(true);
      expect(priv.endpoint).toBe('http://10.0.0.2:9000'); // the server's own config is untouched
    });
    await withEnv('http://203.0.113.5:9000', async () => {
      const url = await put(clientS3Cfg(priv));
      expect(new URL(url).origin).toBe('http://203.0.113.5:9000');
      expect(verifyPresigned(url, 'PUT', priv.secret)).toBe(true);
    });
  });
});
