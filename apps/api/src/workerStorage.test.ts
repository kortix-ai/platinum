import { test, expect } from 'bun:test';
import { AwsClient } from 'aws4fetch';
import {
  mintWorkerStorageCredential, parseWorkerStorageAccessKey, verifyWorkerStorageSignature,
  scopeWorkerKey, scopeWorkerPrefix, unscopeWorkerXml, scopeDeleteBody, operationAllowed, queryRefusal,
  parseWorkerStorageTarget, echoesObjectMetadata, forwardRequestHeaders, forwardResponseHeaders, workerRoot,
  WORKER_STORAGE_REGION, isProtocolXml, grantPredatesDeletion, CREDENTIAL_TTL_MAX_S,
} from './workerStorage';
import { validateWorkerDeletions, WORKER_DELETIONS_MAX } from './config';

const ORG = 'org_01TESTORG0000000000000000';
const ROOT = workerRoot(ORG, 'shop');
const future = () => Math.floor(Date.now() / 1000) + 600;

// What celld's object_store client does: SigV4 header auth, path-style, the
// payload hash in x-amz-content-sha256.
async function signed(cred: { accessKeyId: string; secretAccessKey: string }, method: string, url: string, init: { headers?: Record<string, string>; body?: string; region?: string } = {}) {
  const aws = new AwsClient({ ...cred, region: init.region ?? WORKER_STORAGE_REGION, service: 's3' });
  return aws.sign(url, { method, headers: init.headers, body: init.body });
}

test('a credential names exactly one worker and its expiry, and reads back', () => {
  const c = mintWorkerStorageCredential({ orgId: ORG, worker: 'shop', expiresAt: 1_900_000_000, apiKeyId: 'key_1', userId: null, issuedAt: 1_899_996_400_123 });
  expect(parseWorkerStorageAccessKey(c.accessKeyId)).toEqual({ orgId: ORG, worker: 'shop', expiresAt: 1_900_000_000, apiKeyId: 'key_1', userId: null, issuedAt: 1_899_996_400_123 });
  // No characters a SigV4 Credential field or a URL would mangle.
  expect(c.accessKeyId).toMatch(/^PTW1[0-9A-Z]+$/);
  expect(() => mintWorkerStorageCredential({ orgId: '../x', worker: 'shop', expiresAt: 1, apiKeyId: null, userId: null })).toThrow();
  expect(() => mintWorkerStorageCredential({ orgId: ORG, worker: 'Shop/..', expiresAt: 1, apiKeyId: null, userId: null })).toThrow();
});

// Deleting a Worker revokes the credentials minted for it before the delete
// (api/workerStorage.ts grantIsLive). A stateless credential used to name the
// Worker for up to 12 h after it was gone and re-create the folder.
test('a credential carries when it was minted; one minted before that field reads as minted as early as its expiry allows', () => {
  const before = Date.now();
  const fresh = parseWorkerStorageAccessKey(mintWorkerStorageCredential({ orgId: ORG, worker: 'shop', expiresAt: future(), apiKeyId: 'key_1', userId: null }).accessKeyId)!;
  expect(fresh.issuedAt!).toBeGreaterThanOrEqual(before);
  expect(fresh.issuedAt!).toBeLessThanOrEqual(Date.now());
  // The format every credential minted before this change has: no `i`.
  const payload = JSON.stringify({ o: ORG, w: 'shop', x: 1_900_000_000, k: 'key_1', u: null });
  const B32 = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
  let out = '', bits = 0, acc = 0;
  for (const b of new TextEncoder().encode(payload)) { acc = (acc << 8) | b; bits += 8; while (bits >= 5) { out += B32[(acc >> (bits - 5)) & 31]; bits -= 5; } }
  if (bits > 0) out += B32[(acc << (5 - bits)) & 31];
  expect(parseWorkerStorageAccessKey('PTW1' + out)!.issuedAt).toBe((1_900_000_000 - CREDENTIAL_TTL_MAX_S) * 1000);
});

test('a credential issued at or before its Worker was deleted is revoked; one issued after is not', () => {
  const g = { orgId: ORG, worker: 'shop', expiresAt: 1_900_000_000, apiKeyId: 'key_1', userId: null, issuedAt: 1_000 };
  expect(grantPredatesDeletion(g, null)).toBe(false);
  expect(grantPredatesDeletion(g, 999)).toBe(false);
  expect(grantPredatesDeletion(g, 1_000)).toBe(true);
  expect(grantPredatesDeletion(g, 1_001)).toBe(true);
  // No issuedAt (an old key): the earliest moment its expiry allows.
  const old = { ...g, issuedAt: undefined };
  const earliest = (1_900_000_000 - CREDENTIAL_TTL_MAX_S) * 1000;
  expect(grantPredatesDeletion(old, earliest - 1)).toBe(false);
  expect(grantPredatesDeletion(old, earliest)).toBe(true);
});

test('the deletion map holds "<org>/<worker>": ms entries only, and a bounded number of them', () => {
  expect(validateWorkerDeletions({})).toBeNull();
  expect(validateWorkerDeletions({ [`${ORG}/shop`]: 1_795_000_000_000 })).toBeNull();
  for (const bad of [[], null, 'x', { 'shop': 1 }, { [`${ORG}/Shop`]: 1 }, { [`${ORG}/../x`]: 1 }, { [`${ORG}/shop`]: 0 }, { [`${ORG}/shop`]: 1.5 }, { [`${ORG}/shop`]: '1' }]) {
    expect(validateWorkerDeletions(bad)).not.toBeNull();
  }
  const full = Object.fromEntries(Array.from({ length: WORKER_DELETIONS_MAX + 1 }, (_, i) => [`${ORG}/w${i}`, 1 + i]));
  expect(validateWorkerDeletions(full)).toContain(`at most ${WORKER_DELETIONS_MAX}`);
});

test('a signature made the way celld makes it verifies, and resolves to its grant', async () => {
  const cred = mintWorkerStorageCredential({ orgId: ORG, worker: 'shop', expiresAt: future(), apiKeyId: null, userId: 'u1' });
  for (const [method, url, body] of [
    ['GET', 'https://api.test/v1/worker-storage/shop?list-type=2&prefix=deploy%2F&max-keys=128', undefined],
    ['PUT', 'https://api.test/v1/worker-storage/shop/deploy/shop/0123456789abcdef/index.js', 'export default {}'],
    ['HEAD', 'https://api.test/v1/worker-storage/shop/deploy-blobs/assets/sha256/20/abc', undefined],
    ['GET', 'https://api.test/v1/worker-storage/shop/cells/Counter%3Aabc/own.json', undefined],
  ] as const) {
    const r = await signed(cred, method, url, { body });
    const v = verifyWorkerStorageSignature(r);
    expect(v?.grant.worker, `${method} ${url}`).toBe('shop');
    expect(v?.grant.userId).toBe('u1');
  }
});

test('anything off about a signature is refused, with no way to tell which part', async () => {
  const cred = mintWorkerStorageCredential({ orgId: ORG, worker: 'shop', expiresAt: future(), apiKeyId: null, userId: null });
  const url = 'https://api.test/v1/worker-storage/shop/k';
  const good = await signed(cred, 'GET', url);
  expect(verifyWorkerStorageSignature(good)).not.toBeNull();
  // wrong secret
  expect(verifyWorkerStorageSignature(await signed({ ...cred, secretAccessKey: 'x'.repeat(64) }, 'GET', url))).toBeNull();
  // a forged access key: same shape, different worker — its secret is not the caller's
  const other = mintWorkerStorageCredential({ orgId: ORG, worker: 'other', expiresAt: future(), apiKeyId: null, userId: null });
  expect(verifyWorkerStorageSignature(await signed({ accessKeyId: other.accessKeyId, secretAccessKey: cred.secretAccessKey }, 'GET', url))).toBeNull();
  // wrong region
  expect(verifyWorkerStorageSignature(await signed(cred, 'GET', url, { region: 'us-east-1' }))).toBeNull();
  // tampered after signing: path, query, method
  expect(verifyWorkerStorageSignature(new Request(url + '2', good))).toBeNull();
  expect(verifyWorkerStorageSignature(new Request(url + '?x=1', good))).toBeNull();
  expect(verifyWorkerStorageSignature(new Request(url, { method: 'DELETE', headers: good.headers }))).toBeNull();
  // expired
  const old = mintWorkerStorageCredential({ orgId: ORG, worker: 'shop', expiresAt: Math.floor(Date.now() / 1000) - 1, apiKeyId: null, userId: null });
  expect(verifyWorkerStorageSignature(await signed(old, 'GET', url))).toBeNull();
  // a request signed long ago
  expect(verifyWorkerStorageSignature(good, Date.now() + 16 * 60_000)).toBeNull();
  // no signature at all, and a presigned-style query instead of a header
  expect(verifyWorkerStorageSignature(new Request(url))).toBeNull();
  const aws = new AwsClient({ ...cred, region: WORKER_STORAGE_REGION, service: 's3' });
  expect(verifyWorkerStorageSignature(await aws.sign(url, { method: 'GET', aws: { signQuery: true } }))).toBeNull();
});

test('the fence is the host gateway\'s, rule for rule', () => {
  // cellS3ScopeKey (cell_s3_gateway.go): `..` and NUL refused, `` and `.` dropped.
  expect(scopeWorkerKey(ROOT, 'deploy/current.json')).toBe(ROOT + 'deploy/current.json');
  expect(scopeWorkerKey(ROOT, '/a//b/./c')).toBe(ROOT + 'a/b/c');
  expect(scopeWorkerKey(ROOT, 'x/')).toBe(ROOT + 'x');
  for (const bad of ['../x', 'a/../../b', '..', 'a\0b']) expect(() => scopeWorkerKey(ROOT, bad), bad).toThrow();
  // A key that SPELLS another org's path is just a key under this worker.
  expect(scopeWorkerKey(ROOT, 'orgs/org_OTHER/workers/x/deploy')).toBe(ROOT + 'orgs/org_OTHER/workers/x/deploy');
  expect(scopeWorkerPrefix(ROOT, '')).toBe(ROOT);
  expect(scopeWorkerPrefix(ROOT, 'wake/entr')).toBe(ROOT + 'wake/entr');
  expect(scopeWorkerPrefix(ROOT, 'nodes/')).toBe(ROOT + 'nodes/');
  expect(() => scopeWorkerPrefix(ROOT, '../')).toThrow();
});

test('the bucket a request names is parsed path-style and decoded once', () => {
  expect(parseWorkerStorageTarget('/v1/worker-storage/shop')).toEqual({ worker: 'shop', key: '' });
  expect(parseWorkerStorageTarget('/v1/worker-storage/shop/cells/Counter%3Aab/own.json')).toEqual({ worker: 'shop', key: 'cells/Counter:ab/own.json' });
  // %2F decodes to a separator INSIDE the key and is then fenced like any other.
  expect(parseWorkerStorageTarget('/v1/worker-storage/shop/a%2F..%2Fb')?.key).toBe('a/../b');
  expect(() => scopeWorkerKey(ROOT, parseWorkerStorageTarget('/v1/worker-storage/shop/a%2F..%2F..%2Fb')!.key)).toThrow();
  expect(parseWorkerStorageTarget('/v1/worker-storage/shop/%E0%A4%A')).toBeNull();
  expect(parseWorkerStorageTarget('/v1/other/shop')).toBeNull();
});

test('only the operations celld uses are forwarded', () => {
  const q = (s: string) => new URLSearchParams(s);
  expect(operationAllowed('GET', '', q('list-type=2'))).toBeNull();
  expect(operationAllowed('PUT', 'k', q(''))).toBeNull();
  expect(operationAllowed('DELETE', 'k', q(''))).toBeNull();
  expect(operationAllowed('POST', '', q('delete'))).toBeNull();
  expect(operationAllowed('POST', 'k', q('uploads'))).toBeNull();
  expect(operationAllowed('POST', 'k', q('uploadId=1'))).toBeNull();
  for (const [m, k, s] of [['PUT', '', ''], ['DELETE', '', ''], ['POST', 'k', 'delete'], ['POST', 'k', ''], ['POST', '', 'uploads'], ['PATCH', 'k', '']]) {
    expect(operationAllowed(m, k, q(s)), `${m} ${k}?${s}`).not.toBeNull();
  }
});

test('only the query parameters an object or multipart operation needs are forwarded', () => {
  const q = (s: string) => new URLSearchParams(s);
  for (const ok of ['', 'list-type=2&prefix=a/&delimiter=/&continuation-token=x&max-keys=10', 'uploads', 'uploadId=1&partNumber=2',
    'delete', 'x-id=GetObject&response-content-type=text/plain', 'versionId=v']) {
    expect(queryRefusal(q(ok)), ok).toBeNull();
  }
  // 2026-11-18: each was forwarded to the shared bucket.
  for (const [s, name] of [['acl', 'acl'], ['retention', 'retention'], ['legal-hold', 'legal-hold'], ['tagging', 'tagging'],
    ['policy', 'policy'], ['lifecycle', 'lifecycle'], ['cors', 'cors'], ['list-type=2&versions', 'versions'], ['ACL', 'ACL']]) {
    expect(queryRefusal(q(s)), s).toBe(name);
  }
});

test('headers that reach past the path fence are refused; the caller\'s signature is not forwarded', () => {
  expect(forwardRequestHeaders(new Headers({ 'x-amz-copy-source': '/bkt/orgs/x/secret' }))).toMatch(/x-amz-copy-source/);
  expect(forwardRequestHeaders(new Headers({ 'X-Amz-Acl': 'public-read' }))).toMatch(/x-amz-acl/);
  for (const h of ['x-amz-object-lock-mode', 'x-amz-object-lock-retain-until-date', 'x-amz-object-lock-legal-hold', 'x-amz-bypass-governance-retention']) {
    expect(forwardRequestHeaders(new Headers({ [h]: 'COMPLIANCE' })), h).toMatch(new RegExp(h));
  }
  const h = forwardRequestHeaders(new Headers({ authorization: 'AWS4-HMAC-SHA256 Credential=x', 'x-amz-date': 'd', 'if-match': '"e"', 'if-none-match': '*', 'content-type': 'text/plain', 'x-amz-meta-celld-r2': '{}', range: 'bytes=0-1' })) as Headers;
  expect(h.get('authorization')).toBeNull();
  expect(h.get('x-amz-date')).toBeNull();
  for (const keep of ['if-match', 'if-none-match', 'content-type', 'x-amz-meta-celld-r2', 'range']) expect(h.get(keep), keep).not.toBeNull();
});

test('a response header naming the platform namespace is unscoped, or refused if it names another', () => {
  const ok = forwardResponseHeaders(new Headers({ location: `https://s3/bkt/${ROOT}k`, etag: '"x"', 'x-amz-request-id': 'r' }), ROOT);
  expect(ok.get('location')).toBe('https://s3/bkt/k');
  expect(ok.get('x-amz-request-id')).toBeNull();
  expect(() => forwardResponseHeaders(new Headers({ location: 'https://s3/bkt/orgs/org_OTHER/k' }), ROOT)).toThrow();
});

test('an object\'s own metadata may say orgs/; nothing else may, and no other answer\'s may', () => {
  const own = {
    'x-amz-meta-path': 'users/orgs/a.json', 'x-amz-meta-tenant': 'orgs/org_2/workers/x/k',
    'content-disposition': 'attachment; filename="orgs/q3.pdf"', 'content-type': 'text/plain; profile=orgs/x',
    'cache-control': 'max-age=60, orgs/x', expires: 'orgs/x', 'content-language': 'orgs', 'content-encoding': 'orgs/x',
  };
  const q = (s: string) => new URLSearchParams(s);
  for (const [method, key, query, status] of [
    ['GET', 'users/orgs/a.json', '', 200], ['HEAD', 'k', '', 200], ['GET', 'k', '', 206], ['GET', 'k', '', 304],
    ['GET', 'k', 'response-content-disposition=attachment%3B%20filename%3Dorgs%2Fq3.pdf', 200], ['GET', 'k', 'partNumber=1', 206],
  ] as const) {
    expect(echoesObjectMetadata(method, key, q(query), status), `${method} ${key}?${query} ${status}`).toBe(true);
    const h = forwardResponseHeaders(new Headers(own), ROOT, true);
    for (const [k, v] of Object.entries(own)) expect(h.get(k)).toBe(v);
  }
  // The root still comes off an object's own metadata.
  expect(forwardResponseHeaders(new Headers({ 'x-amz-meta-src': `${ROOT}log/1.ltx` }), ROOT, true).get('x-amz-meta-src')).toBe('log/1.ltx');
  // Any other header of an object's answer keeps the backstop.
  for (const [k, v] of [['location', 'https://s3/bkt/orgs/org_2/k'], ['x-provider-path', 'orgs/org_2/k']]) {
    expect(() => forwardResponseHeaders(new Headers({ [k]: v }), ROOT, true), k).toThrow();
  }
  // And any header of any other answer.
  for (const [method, key, query, status] of [
    ['GET', 'k', '', 307], ['GET', 'k', '', 404], ['HEAD', 'k', '', 403], ['GET', '', 'list-type=2', 200],
    ['GET', 'k', 'uploadId=u1', 200], ['POST', 'k', 'uploads', 200], ['PUT', 'k', '', 200], ['DELETE', 'k', '', 204],
  ] as const) {
    expect(echoesObjectMetadata(method, key, q(query), status), `${method} ${key}?${query} ${status}`).toBe(false);
  }
  expect(() => forwardResponseHeaders(new Headers({ 'x-amz-meta-a': 'orgs/org_2/k' }), ROOT)).toThrow();
});

test('a listing comes back in the caller\'s namespace, and a foreign key aborts it', () => {
  const xml = `<?xml version="1.0"?><ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Name>bkt</Name><Prefix>${ROOT}nodes/</Prefix>` +
    `<Contents><Key>${ROOT}nodes/a&amp;b.json</Key></Contents><CommonPrefixes><Prefix>${ROOT}nodes/x/</Prefix></CommonPrefixes><StartAfter></StartAfter></ListBucketResult>`;
  const out = unscopeWorkerXml(xml, ROOT);
  expect(out).toContain('<Prefix>nodes/</Prefix>');
  expect(out).toContain('<Key>nodes/a&amp;b.json</Key>');
  expect(out).toContain('<Prefix>nodes/x/</Prefix>');
  expect(out).not.toContain('orgs/');
  expect(() => unscopeWorkerXml(`<ListBucketResult><Contents><Key>orgs/${ORG}/workers/other/x</Key></Contents></ListBucketResult>`, ROOT)).toThrow();
  // The backstop: a key in an element nobody listed still cannot leave.
  expect(() => unscopeWorkerXml(`<X><Unlisted>orgs/${ORG}/workers/shop/k</Unlisted></X>`, ROOT)).toThrow();
  // Error XML names the object twice; both are translated.
  const err = unscopeWorkerXml(`<Error><Code>NoSuchKey</Code><Key>${ROOT}k</Key><Resource>/bkt/${ROOT}k</Resource></Error>`, ROOT);
  expect(err).toBe('<Error><Code>NoSuchKey</Code><Key>k</Key><Resource>/bkt/k</Resource></Error>');
});

test('validated worker keys retain orgs/ in every translated XML key field', () => {
  const key = 'r2/b/orgs/org_OTHER/workers/other/a&b.txt';
  for (const field of ['Key', 'Prefix', 'KeyMarker', 'NextKeyMarker', 'StartAfter', 'Marker', 'NextMarker']) {
    expect(unscopeWorkerXml(`<X><${field}>${ROOT}${key.replace('&', '&amp;')}</${field}></X>`, ROOT))
      .toBe(`<X><${field}>${key.replace('&', '&amp;')}</${field}></X>`);
  }
  // Strip exactly the authenticated worker root, never a second occurrence in
  // the caller-owned suffix.
  expect(unscopeWorkerXml(`<X><Key>${ROOT}${ROOT}k</Key></X>`, ROOT)).toBe(`<X><Key>${ROOT}k</Key></X>`);
  const owned = `<Key>${ROOT}${key.replace('&', '&amp;')}</Key>`;
  const foreign = '<Key>orgs/org_OTHER/workers/other/secret</Key>';
  expect(() => unscopeWorkerXml(`<X>${owned}${foreign}</X>`, ROOT)).toThrow('outside the worker root');
  // Untranslated namespaces still fail before, between and after valid fields.
  const unknown = `<Unlisted>${ROOT}secret</Unlisted>`;
  for (const xml of [`<X>${unknown}${owned}</X>`, `<X>${owned}${unknown}${owned}</X>`, `<X>${owned}${unknown}</X>`, `<X>${unknown}</X>`]) {
    expect(() => unscopeWorkerXml(xml, ROOT)).toThrow('untranslated platform key');
  }
});

// A tenant key with orgs/ inside it (users/orgs/acme.json) at the END of a
// Resource or Location: completing a multipart upload of it, or a NoSuchKey for
// it, answered 502 because those two elements were read whole by the backstop.
test('a key containing orgs/ comes back in a Resource and a Location, and the provider part is still checked', () => {
  const k = 'users/orgs/acme.json';
  expect(unscopeWorkerXml(`<CompleteMultipartUploadResult><Location>http://h/bkt/${ROOT}${k}</Location><Key>${ROOT}${k}</Key></CompleteMultipartUploadResult>`, ROOT))
    .toBe(`<CompleteMultipartUploadResult><Location>http://h/bkt/${k}</Location><Key>${k}</Key></CompleteMultipartUploadResult>`);
  expect(unscopeWorkerXml(`<Error><Code>NoSuchKey</Code><Key>${ROOT}${k}</Key><Resource>/bkt/${ROOT}${k}</Resource></Error>`, ROOT))
    .toBe(`<Error><Code>NoSuchKey</Code><Key>${k}</Key><Resource>/bkt/${k}</Resource></Error>`);
  // Only the first root comes off: the rest is the key as the tenant stored it.
  expect(unscopeWorkerXml(`<Error><Resource>/bkt/${ROOT}a/${ROOT}b</Resource></Error>`, ROOT)).toBe(`<Error><Resource>/bkt/a/${ROOT}b</Resource></Error>`);
  for (const xml of [
    `<Error><Resource>/bkt/orgs/${ORG}/workers/other/${ROOT}k</Resource></Error>`,   // a sibling before the root
    `<CompleteMultipartUploadResult><Location>http://h/bkt/orgs/org_OTHER/workers/shop/k</Location></CompleteMultipartUploadResult>`,
    `<Error><Resource>/bkt/orgs/${ORG}/k</Resource></Error>`,                        // the org root without the worker
    `<Error><Resource>/bkt/or<![CDATA[gs/org_OTHER/k]]></Resource></Error>`,
    `<Error><Message>or<![CDATA[gs/org_OTHER/k]]></Message></Error>`,
    `<Error><Message>orgs&#47;org_OTHER/k</Message></Error>`,
    `<Error><Message>or<!-- -->gs/org_OTHER/k</Message></Error>`,
    `<ListBucketResult><!-- orgs/org_OTHER/k --></ListBucketResult>`,
    `<ListBucketResult a="orgs/org_OTHER/k"></ListBucketResult>`,
    `<ListBucketResult><Key a="1">${ROOT}k</Key></ListBucketResult>`,
  ]) expect(() => unscopeWorkerXml(xml, ROOT), xml).toThrow();
});

test('a DeleteObjects body is fenced key by key', () => {
  const body = `<?xml version="1.0" encoding="UTF-8"?><Delete xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Quiet>true</Quiet>` +
    `<Object><Key>r2/b/a b&amp;c.txt</Key></Object><Object><Key>log/n/bundle/e1</Key><VersionId>v1</VersionId></Object></Delete>`;
  const out = scopeDeleteBody(body, ROOT);
  expect(out).toContain(`<Key>${ROOT}r2/b/a b&amp;c.txt</Key>`);
  expect(out).toContain(`<Key>${ROOT}log/n/bundle/e1</Key>`);
  expect(out).toContain('<VersionId>v1</VersionId>');
  expect(out.match(/xmlns=/g)?.length).toBe(1);
});

test('a DeleteObjects body it cannot fence is refused whole', () => {
  for (const [name, body] of Object.entries({
    traversal: '<Delete><Object><Key>../other/k</Key></Object></Delete>',
    'traversal mid-key': '<Delete><Object><Key>a/../../x</Key></Object></Delete>',
    'unknown element': '<Delete><Object><Key>a</Key><Bucket>other</Bucket></Object></Delete>',
    'key outside Object': '<Delete><Key>a</Key></Delete>',
    'second root': '<Delete><Object><Key>a</Key></Object></Delete><Delete><Object><Key>b</Key></Object></Delete>',
    'wrong root': '<Other><Object><Key>a</Key></Object></Other>',
    'no key': '<Delete><Quiet>true</Quiet></Delete>',
    'empty key': '<Delete><Object><Key></Key></Object></Delete>',
    doctype: '<!DOCTYPE d [<!ENTITY x "../k">]><Delete><Object><Key>&x;</Key></Object></Delete>',
    'unknown entity': '<Delete><Object><Key>&x;</Key></Object></Delete>',
    cdata: '<Delete><Object><Key><![CDATA[../k]]></Key></Object></Delete>',
    truncated: '<Delete><Object><Key>a',
    'attribute': '<Delete><Object id="1"><Key>a</Key></Object></Delete>',
    'stray text': '<Delete>x<Object><Key>a</Key></Object></Delete>',
  })) {
    expect(() => scopeDeleteBody(body, ROOT), name).toThrow();
  }
});

test('protocol XML is decided by the request, never by the stored object\'s content type', () => {
  const q = (s: string) => new URLSearchParams(s);
  expect(isProtocolXml('', q('list-type=2'), 200, 'application/xml')).toBe(true);
  expect(isProtocolXml('k', q(''), 404, 'application/xml')).toBe(true);
  expect(isProtocolXml('k', q('uploads'), 200, 'application/xml')).toBe(true);
  // A tenant's own XML document read back is THEIR data.
  expect(isProtocolXml('doc.xml', q(''), 200, 'application/xml')).toBe(false);
  expect(isProtocolXml('', q('list-type=2'), 200, 'application/octet-stream')).toBe(false);
});
