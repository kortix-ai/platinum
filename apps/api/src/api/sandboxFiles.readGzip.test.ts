// GET /v1/sandboxes/:id/files answered gzip-encoded (flags.files_read_gzip, off).
//
// Drives the REAL GET /files route and the REAL read path (readFileStream ->
// readFileStreamViaProxy -> encodedPayloadStream) against a stand-in host agent
// over TLS that answers as host-agent vsockrpc_gzip.go does: the guest's framed
// ack, then the payload as one gzip member coded with Huffman only, with
// `x-pt-payload-encoding: gzip`, only when the control plane asked. Only the
// database is stubbed. The env is set before invmAgent loads (it reads
// PT_VSOCK_PROXY_URL at import), so every import here is dynamic.
import { afterAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import { Hono } from 'hono';
import { createServer } from 'node:net';
import { createServer as createHttpsServer } from 'node:https';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { constants as zc, gunzipSync, gzipSync } from 'node:zlib';
import { hostA_CERT, hostA_KEY } from '../orgSecrets/testCerts';

const MiB = 1024 * 1024;

const port = await new Promise<number>((resolve) => {
  const s = createServer();
  s.listen(0, '127.0.0.1', () => { const p = (s.address() as { port: number }).port; s.close(() => resolve(p)); });
});
const caDir = mkdtempSync(join(tmpdir(), 'pt-read-gzip-'));
writeFileSync(join(caDir, 'host.crt'), hostA_CERT);
process.env.PT_VSOCK_PROXY_PORT = String(port);
process.env.PT_VSOCK_PROXY_URL = `https://127.0.0.1:${port}`;
process.env.PT_VSOCK_PROXY_CA = join(caDir, 'host.crt');

const ORG = 'org_gzip_on';
const ORG_OFF = 'org_gzip_off';
const SBX = {
  id: 'sbx_01KZXGKYQDPMXXYCYV8ESH2GZP', orgId: ORG, templateId: 'tpl_1', hostId: 'host_1', state: 'running',
  deletedAt: null, internalIp: '10.0.0.2', vsockCid: 4242, envVars: null, metadata: {}, language: 'python',
};
const selectChain: any = {
  from() { return this; }, where() { return this; }, innerJoin() { return this; }, leftJoin() { return this; },
  orderBy() { return this; }, offset() { return this; },
  limit() { return Promise.resolve([SBX]); },
  then(resolve: any, reject: any) { return Promise.resolve([SBX]).then(resolve, reject); },
};
mock.module('../db/client', () => ({
  db: {
    select: () => selectChain,
    execute: async () => [],
    insert: () => ({ values: async () => undefined, onConflictDoNothing: () => ({}) }),
    update: () => ({ set: () => ({ where: async () => undefined }) }),
    transaction: async (cb: any) => cb({}),
  },
  sql: {}, url: '',
}));

const { sandboxesRoute } = await import('./sandboxes');
const { apiOnError } = await import('../apiOnError');
const { ensureErrorCode } = await import('../apiError');
const { K, __setConfigValueForTest, filesReadGzipEnabled } = await import('../config');
const { acceptsGzip } = await import('../fileReadGzip');
const { maxGzipMemberBytes } = await import('../invmAgent');

const setOverrides = (o: Record<string, unknown>) => __setConfigValueForTest(K.ORG_OVERRIDES, o);
setOverrides({ [ORG]: { filesReadGzip: true }, [ORG_OFF]: { filesReadGzip: false } });

const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', ensureErrorCode);
app.use('*', async (c, next) => {
  c.set('auth', { role: 'org', orgId: c.req.header('x-test-org') ?? ORG, apiKeyId: 'key_x', userId: 'usr_x' });
  await next();
});
app.onError(apiOnError);
app.route('/v1/sandboxes', sandboxesRoute);

// ── the stand-in host agent ──────────────────────────────────────────────────
function frame(obj: unknown): Buffer {
  const json = Buffer.from(JSON.stringify(obj));
  const out = Buffer.alloc(4 + json.length);
  out.writeUInt32BE(json.length, 0);
  json.copy(out, 4);
  return out;
}
const huffman = (b: Uint8Array) => gzipSync(b, { level: 1, strategy: zc.Z_HUFFMAN_ONLY });

/** The guest's file. */
let file: Buffer = Buffer.alloc(0);
type HostMode =
  /** vsockrpc_gzip.go: encodes when asked and the window is not empty. */
  | 'current'
  /** A host agent that predates the encoding: ignores the ask. */
  | 'old'
  /** A broken host: encodes whether asked or not. */
  | 'always'
  /** A guest that ignores offset/limit (no returned/eof): the whole file, encoded when asked. */
  | 'legacy-guest'
  /** A member of fewer bytes than the ack declared (the guest sent short and the host did not abort). */
  | 'short-member'
  /** The member cut before its trailer, then the connection dropped. */
  | 'cut-member'
  /** Bytes that are not a gzip member. */
  | 'not-gzip'
  /** A whole member whose first byte is not gzip's (its trailer still states the right length). */
  | 'bad-magic';
let mode: HostMode = 'current';
let asked: string[] = [];
const host = createHttpsServer({ cert: hostA_CERT, key: hostA_KEY }, (req, res) => {
  const parts: Buffer[] = [];
  req.on('data', (c) => parts.push(c));
  req.on('end', () => {
    const body = Buffer.concat(parts);
    const rq = JSON.parse(body.subarray(4).toString());
    const ask = String(req.headers['x-pt-payload-encoding'] ?? '');
    asked.push(ask);
    const ranged = (rq.offset ?? 0) > 0 || (rq.limit ?? 0) > 0;
    let ack: Record<string, unknown>;
    let payload: Buffer;
    if (ranged && mode !== 'legacy-guest') {
      const off = Math.min(rq.offset ?? 0, file.length);
      const n = Math.min(rq.limit > 0 ? rq.limit : file.length - off, file.length - off);
      payload = file.subarray(off, off + n);
      ack = { ok: true, size: file.length, mode: 420, ...(n ? { returned: n } : {}), eof: off + n >= file.length };
    } else {
      payload = file;
      ack = { ok: true, size: file.length, mode: 420 };
    }
    const encode = payload.length > 0 && (mode === 'always' || (ask === 'gzip' && mode !== 'old'));
    res.writeHead(200, { 'content-type': 'application/octet-stream', connection: 'close',
      ...(encode ? { 'x-pt-payload-encoding': 'gzip' } : {}) });
    res.write(frame(ack));
    if (!encode) { res.end(payload); return; }
    if (mode === 'short-member') { res.end(huffman(payload.subarray(0, payload.length - 1000))); return; }
    if (mode === 'not-gzip') { res.end(Buffer.from('this is not a gzip member at all, just bytes')); return; }
    const member = huffman(payload);
    if (mode === 'bad-magic') { member[0] = 0x1e; res.end(member); return; }
    if (mode === 'cut-member') {
      res.write(member.subarray(0, member.length - 6), () => setTimeout(() => req.socket.destroy(), 20));
      return;
    }
    res.end(member);
  });
});
await new Promise<void>((r) => host.listen(port, '127.0.0.1', () => r()));
afterAll(async () => {
  await new Promise<void>((r) => host.close(() => r()));
  rmSync(caDir, { recursive: true, force: true });
});

beforeEach(() => {
  mode = 'current';
  asked = [];
  setOverrides({ [ORG]: { filesReadGzip: true }, [ORG_OFF]: { filesReadGzip: false } });
  file = Buffer.from(randomBytes(3 * MiB).toString('base64'));
});

const get = (query: string, opts: { org?: string; ae?: string | null } = {}) => {
  const headers: Record<string, string> = { 'x-test-org': opts.org ?? ORG };
  if (opts.ae !== null) headers['accept-encoding'] = opts.ae ?? 'gzip, deflate';
  return app.request(`/v1/sandboxes/${SBX.id}/files?path=/tmp/f.txt${query}`, { headers });
};
/** The body as an HTTP client that took gzip would hand it to its caller. */
async function decoded(res: Response): Promise<Buffer> {
  const raw = Buffer.from(await res.arrayBuffer());
  return res.headers.get('content-encoding') === 'gzip' ? gunzipSync(raw) : raw;
}

describe('acceptsGzip', () => {
  test('reads Accept-Encoding as RFC 9110 does', () => {
    for (const [h, want] of [
      ['gzip', true], ['gzip, deflate, br', true], ['br, gzip;q=0.5', true], ['x-gzip', true], ['*', true], ['GZIP', true],
      [undefined, false], ['', false], ['identity', false], ['br, deflate', false], ['gzip;q=0', false], ['gzip; q=0.000', false],
      ['*;q=0', false], ['*, gzip;q=0', false], ['identity, *;q=0.1', true],
      ['gzip;q=', false], ['gzip;q=abc', false], ['gzip;q=-1', false], ['gzip;q=1.5', false], ['gzip;q=0.0001', false], ['gzip;q=1.000', true],
    ] as const) expect([h, acceptsGzip(h)]).toEqual([h, want]);
  });
});

describe('flags.files_read_gzip and the org override', () => {
  test('off by default; the org override wins either way', () => {
    setOverrides({});
    __setConfigValueForTest(K.FILES_READ_GZIP, false);
    expect(filesReadGzipEnabled('org_x')).toBe(false);
    expect(filesReadGzipEnabled(null)).toBe(false);
    __setConfigValueForTest(K.FILES_READ_GZIP, true);
    expect(filesReadGzipEnabled('org_x')).toBe(true);
    setOverrides({ org_x: { filesReadGzip: false } });
    expect(filesReadGzipEnabled('org_x')).toBe(false);
    __setConfigValueForTest(K.FILES_READ_GZIP, false);
    setOverrides({ org_x: { filesReadGzip: true } });
    expect(filesReadGzipEnabled('org_x')).toBe(true);
  });
});

describe('GET /files with filesReadGzip on', () => {
  test('a ranged window: gzip on the wire, the plain bytes decoded, the plain headers kept', async () => {
    const res = await get(`&offset=${MiB}&limit=${2 * MiB}`);
    const wire = res.headers.get('content-encoding');
    const body = await decoded(res);
    console.log(`[read-gzip] ranged -> status=${res.status} encoding=${wire} asked=${asked.join(',')}`);
    expect(res.status).toBe(206);
    expect(asked).toEqual(['gzip']);
    expect(wire).toBe('gzip');
    expect(res.headers.get('content-length')).toBeNull();
    expect(res.headers.get('x-pt-content-length')).toBe(String(2 * MiB));
    expect(res.headers.get('vary')).toBe('accept-encoding');
    expect(res.headers.get('x-total-bytes')).toBe(String(file.length));
    expect(res.headers.get('x-pt-eof')).toBe('false');
    expect(res.headers.get('x-pt-mode')).toBe('644');
    expect(body.equals(file.subarray(MiB, 3 * MiB))).toBe(true);
  });

  test('the whole file: 200, gzip, byte for byte; the wire is ~3/4 of base64', async () => {
    const res = await get('');
    const raw = Buffer.from(await res.arrayBuffer());
    expect(res.status).toBe(200);
    expect(res.headers.get('content-encoding')).toBe('gzip');
    expect(res.headers.get('x-pt-content-length')).toBe(String(file.length));
    expect(gunzipSync(raw).equals(file)).toBe(true);
    expect(raw.length / file.length).toBeLessThan(0.78);
  });

  test('the last window reports eof as the plain answer does', async () => {
    const res = await get(`&offset=${file.length - 100}&limit=${MiB}`);
    const body = await decoded(res);
    expect(res.headers.get('content-encoding')).toBe('gzip');
    expect(res.headers.get('x-pt-eof')).toBe('true');
    expect(body.equals(file.subarray(file.length - 100))).toBe(true);
  });

  test('an empty window past the end: nothing to encode, plain and empty', async () => {
    const res = await get(`&offset=${file.length + 10}&limit=${MiB}`);
    expect(res.status).toBe(206);
    expect(res.headers.get('content-encoding')).toBeNull();
    expect(res.headers.get('content-length')).toBe('0');
    expect((await res.arrayBuffer()).byteLength).toBe(0);
  });

  test('a client that does not take gzip is answered plain and the host is not asked', async () => {
    for (const ae of [null, 'identity', 'gzip;q=0', 'br']) {
      asked = [];
      const res = await get(`&offset=0&limit=${MiB}`, { ae });
      expect([ae, res.headers.get('content-encoding'), res.headers.get('content-length'), asked]).toEqual([ae, null, String(MiB), ['']]);
      expect(res.headers.get('vary')).toBe('accept-encoding');
      expect(Buffer.from(await res.arrayBuffer()).equals(file.subarray(0, MiB))).toBe(true);
    }
  });

  test('a host agent that predates the encoding answers plain: the read is plain and whole', async () => {
    mode = 'old';
    const res = await get(`&offset=0&limit=${2 * MiB}`);
    expect(asked).toEqual(['gzip']);
    expect(res.headers.get('content-encoding')).toBeNull();
    expect(res.headers.get('content-length')).toBe(String(2 * MiB));
    expect(Buffer.from(await res.arrayBuffer()).equals(file.subarray(0, 2 * MiB))).toBe(true);
  });

  test('a guest that ignores the range: the encoded whole file is decoded here and the window cut, plain', async () => {
    mode = 'legacy-guest';
    for (const off of [MiB, 0]) {
      const res = await get(`&offset=${off}&limit=${MiB}`);
      const body = Buffer.from(await res.arrayBuffer());
      console.log(`[read-gzip] legacy guest offset=${off} -> status=${res.status} encoding=${res.headers.get('content-encoding')} bytes=${body.length}`);
      expect(res.status).toBe(206);
      expect(res.headers.get('content-encoding')).toBeNull();
      expect(res.headers.get('content-length')).toBe(String(MiB));
      expect(res.headers.get('x-pt-eof')).toBe('false');
      expect(body.equals(file.subarray(off, off + MiB))).toBe(true);
    }
  });

  for (const [m, what] of [
    ['short-member', 'a complete gzip member of fewer bytes than the ack declared'],
    ['cut-member', 'a member cut before its trailer'],
    ['not-gzip', 'bytes that are not gzip'],
    ['bad-magic', 'a member that does not start as gzip, with a right trailer'],
  ] as const) {
    test(`${what}: the body errors, never ends as a whole answer`, async () => {
      mode = m;
      const res = await get(`&offset=0&limit=${2 * MiB}`);
      let failed = false;
      try { await res.arrayBuffer(); } catch { failed = true; }
      console.log(`[read-gzip] ${m} -> status=${res.status} body failed=${failed}`);
      expect(res.status).toBe(206);
      expect(failed).toBe(true);
    });
  }
});

describe('GET /files with filesReadGzip off', () => {
  test('the host is never asked and the answer is the plain one', async () => {
    const res = await get(`&offset=0&limit=${MiB}`, { org: ORG_OFF });
    expect(asked).toEqual(['']);
    expect(res.headers.get('content-encoding')).toBeNull();
    expect(res.headers.get('vary')).toBeNull();
    expect(res.headers.get('content-length')).toBe(String(MiB));
    expect(Buffer.from(await res.arrayBuffer()).equals(file.subarray(0, MiB))).toBe(true);
  });

  test('a host that encodes unasked is refused, not passed on', async () => {
    mode = 'always';
    const res = await get(`&offset=0&limit=${MiB}`, { org: ORG_OFF });
    expect(res.status).not.toBe(206);
    expect(res.headers.get('content-encoding')).toBeNull();
    expect(JSON.stringify(await res.json())).toContain('not asked for');
  });
});

test('maxGzipMemberBytes bounds a stored-block member', () => {
  const rnd = randomBytes(4 * MiB);
  expect(huffman(rnd).length).toBeLessThanOrEqual(maxGzipMemberBytes(rnd.length));
  expect(maxGzipMemberBytes(0)).toBeGreaterThanOrEqual(18);
});
