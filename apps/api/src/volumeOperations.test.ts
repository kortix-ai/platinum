// The public volume operations (volumeOperations.ts): how many there are, that
// nothing a customer could call is lost, and that a view or an action becomes
// exactly the request it stands for.
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { objectStorageForFile } from './test/objectStorage';
import {
  INTERNAL_VOLUME_OPERATIONS, LEGACY_VOLUME_OPERATIONS, MAX_PUBLIC_VOLUME_OPERATIONS, PUBLIC_VOLUME_OPERATIONS,
  VOLUME_SELECTORS, queryPathParams, selectorProblem, servedVolumeTarget, volumeOperationRequest,
} from './volumeOperations';

objectStorageForFile();
const { Hono } = await import('hono');
const { generateOpenApi, liveOps } = await import('./openapi/generate');
const { volumesRoute, sandboxVolumesRoute } = await import('./api/volumes');

const ORIGIN = 'https://api.example.test';
const app = new Hono().route('/v1/volumes', volumesRoute).route('/v1/sandboxes', sandboxVolumesRoute);
const isVolume = (op: string) => /^\w+ \/v1\/(volumes|sandboxes\/\{id\}\/volumes)/.test(op);
const VALUES: Record<string, string> = { v: 'vol-a', id: 'sbx_1', mount: '%2Fdata' };
const fill = (path: string) => path.replace(/\{(\w+)\}/g, (_, n) => VALUES[n] ?? n);
/** A request for one choice of an operation, and the route it must become. */
function pair(op: string, param: string, name: string, serves: string) {
  const [method, path] = op.split(' ') as [string, string];
  const [toMethod, toPath] = serves.split(' ') as [string, string];
  const need = queryPathParams(op, serves);
  const q = new URLSearchParams({ [param]: name, limit: '7', ...Object.fromEntries(need.map((n) => [n, `the ${n}/x`])) });
  const to = toPath.replace(/\{(\w+)\}/g, (_, n) => (need.includes(n) ? encodeURIComponent(`the ${n}/x`) : VALUES[n]!));
  return { method, url: `${ORIGIN}${fill(path)}?${q}`, toMethod, to: `${to}?limit=7` };
}
const CASES = Object.entries(VOLUME_SELECTORS).flatMap(([op, s]) => Object.entries(s.choices).map(([name, c]) => ({ op, param: s.param, name, serves: c.serves })));

describe('the public reference', () => {
  const spec = generateOpenApi(app) as { paths: Record<string, Record<string, any>> };
  const published = Object.entries(spec.paths).flatMap(([p, ops]) => Object.keys(ops).map((m) => `${m.toUpperCase()} ${p}`)).filter(isVolume);

  test(`it has the volume operations of the table, at most ${MAX_PUBLIC_VOLUME_OPERATIONS}`, () => {
    expect(published.sort()).toEqual([...PUBLIC_VOLUME_OPERATIONS].sort());
    expect(published.length).toBeLessThanOrEqual(MAX_PUBLIC_VOLUME_OPERATIONS);
    expect(MAX_PUBLIC_VOLUME_OPERATIONS).toBeLessThan(20);
  });

  test('every route is public, stood for by a view or an action, or named internal with a reason; and every one still exists', () => {
    const live = new Set(liveOps(app).map((o) => `${o.method} ${o.path}`).filter(isVolume));
    const known = new Set<string>([...PUBLIC_VOLUME_OPERATIONS, ...LEGACY_VOLUME_OPERATIONS]);
    expect([...live].filter((op) => !known.has(op))).toEqual([]);
    expect([...known].filter((op) => !live.has(op))).toEqual([]);
    for (const why of Object.values(INTERNAL_VOLUME_OPERATIONS)) expect(why.length).toBeGreaterThan(10);
  });

  test('every view and action is documented, and what one needs in the query', () => {
    for (const [op, s] of Object.entries(VOLUME_SELECTORS)) {
      const [m, p] = op.split(' ') as [string, string];
      const params = spec.paths[p]![m.toLowerCase()].parameters as any[];
      const sel = params.find((x) => x.name === s.param);
      expect(sel.schema.enum).toEqual(Object.keys(s.choices));
      expect(sel.required).toBe(s.default === null);
      for (const c of Object.values(s.choices)) for (const n of queryPathParams(op, c.serves)) expect(params.some((x) => x.name === n && x.in === 'query')).toBe(true);
    }
  });

  test('the SDK spec keeps every earlier route, marked deprecated', () => {
    const sdk = JSON.parse(readFileSync(import.meta.dir + '/../openapi.codegen.json', 'utf8'));
    for (const op of LEGACY_VOLUME_OPERATIONS) {
      if (op.endsWith('/conflicts')) continue; // never was in it
      const [m, p] = op.split(' ') as [string, string];
      expect(sdk.paths[p]?.[m.toLowerCase()]?.deprecated, op).toBe(true);
    }
    for (const op of PUBLIC_VOLUME_OPERATIONS) {
      const [m, p] = op.split(' ') as [string, string];
      expect(sdk.paths[p]?.[m.toLowerCase()]?.deprecated, op).toBeUndefined();
    }
  });
});

test('the docs page names every operation, view, action and earlier path', () => {
  const page = readFileSync(import.meta.dir + '/../../../docs/volumes-api.md', 'utf8');
  for (const op of PUBLIC_VOLUME_OPERATIONS) expect(page).toContain(`\`${op}\``);
  for (const c of CASES) {
    expect(page).toContain(`| \`${c.name}\``);
    if (LEGACY_VOLUME_OPERATIONS.has(c.serves)) expect(page).toContain(`| \`${c.serves}\` | \`${c.op}?${c.param}=${c.name}`);
  }
  for (const op of Object.keys(INTERNAL_VOLUME_OPERATIONS)) expect(page).toContain(op.includes('/files/upload') ? '/files/upload`' : `\`${op}\``);
});

describe('a view or an action becomes the request it stands for', () => {
  for (const c of CASES) {
    test(`${c.op}?${c.param}=${c.name} -> ${c.serves}`, async () => {
      const { method, url, toMethod, to } = pair(c.op, c.param, c.name, c.serves);
      const body = method === 'GET' ? undefined : '{"x":1}';
      const headers = { authorization: 'Bearer k', 'x-pt-peer-ip': '9.9.9.9', prefer: 'respond-async', 'idempotency-key': 'i1', cookie: 'a=b', ...(body ? { 'content-type': 'application/json' } : {}) };
      const out = volumeOperationRequest(new Request(url, { method, body, headers }));
      expect(`${out.method} ${out.url.slice(ORIGIN.length)}`).toBe(`${toMethod} ${to}`);
      for (const h of ['authorization', 'x-pt-peer-ip', 'prefer', 'idempotency-key', 'cookie']) expect(out.headers.get(h)).toBe(headers[h as 'cookie']!);
      expect(await out.text()).toBe(body && toMethod !== 'DELETE' ? body : '');
    });
  }
  test('a HEAD is served as the GET it goes with', () => {
    expect(servedVolumeTarget('HEAD', '/v1/volumes/a/files', '?view=stat&path=/x')).toEqual({ method: 'HEAD', pathname: '/v1/volumes/a/files/stat', search: '?path=%2Fx' });
  });
});

describe('what is left alone', () => {
  test('every earlier route and every request without a view or an action is the same object', () => {
    for (const op of [...PUBLIC_VOLUME_OPERATIONS, ...LEGACY_VOLUME_OPERATIONS]) {
      const [method, path] = op.split(' ') as [string, string];
      const req = new Request(`${ORIGIN}${fill(path)}?limit=1`, { method });
      expect(volumeOperationRequest(req)).toBe(req);
    }
  });
  test('an earlier route that happens to carry the parameter is not turned into another', () => {
    for (const [m, p] of [['GET', '/v1/volumes/a/commits'], ['POST', '/v1/volumes/a/fork'], ['POST', '/v1/volumes/s3-credentials'], ['GET', '/v1/volumes/limits'],
      ['DELETE', '/v1/volumes/a'], ['PATCH', '/v1/volumes/a'], ['GET', '/v1/sandboxes/sbx_1'], ['POST', '/v1/sandboxes/sbx_1/exec']] as const) {
      expect(servedVolumeTarget(m, p, '?view=usage&action=disconnect')).toBeNull();
      expect(selectorProblem(m, p, '?view=usage&action=disconnect')).toBeNull();
    }
  });
});

describe('what is refused', () => {
  test('a value cannot climb out of its path, and a missing or repeated one is named', () => {
    for (const tag of ['..', '.', '']) {
      expect(servedVolumeTarget('POST', '/v1/volumes/a', `?action=untag&tag=${tag}`)).toBeNull();
      expect(selectorProblem('POST', '/v1/volumes/a', `?action=untag&tag=${tag}`)).toContain('needs tag');
    }
    expect(servedVolumeTarget('POST', '/v1/volumes/a', '?action=untag')).toBeNull();
    expect(servedVolumeTarget('POST', '/v1/volumes/a', '?action=untag&tag=x&tag=y')).toBeNull();
    // Anything else stays one segment.
    expect(servedVolumeTarget('POST', '/v1/volumes/a', '?action=untag&tag=../../b')!.pathname).toBe('/v1/volumes/a/tags/..%2F..%2Fb');
    expect(new Request(`${ORIGIN}/v1/volumes/a/tags/..%2F..%2Fb`).url).toBe(`${ORIGIN}/v1/volumes/a/tags/..%2F..%2Fb`);
  });
  test('a name the operation does not have, an inherited one, or two at once', () => {
    for (const s of ['?action=delete', '?action=constructor', '?action=__proto__', '?action=fork&action=untag']) {
      expect(servedVolumeTarget('POST', '/v1/volumes/a', s)).toBeNull();
      expect(selectorProblem('POST', '/v1/volumes/a', s)).toContain('must be one of');
    }
    expect(selectorProblem('POST', '/v1/volumes/a', '')).toContain('action is required');
    expect(selectorProblem('GET', '/v1/volumes/a', '')).toBeNull();
  });
});
