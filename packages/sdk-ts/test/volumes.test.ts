// Volumes: the upload protocol (a wrong block offset or a skipped missing block
// is silent data loss), the mount-spec wire shape, and the typed errors.
import { describe, test, expect } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  Platinum, Sandbox, VolumeBusyError, VolumeExistsError, QuotaExceededError, CommitFailedError, ConflictError,
} from '../src/index.js';

const MIB = 1_048_576;
const VOL = { id: 'vol_01J0000000000000000000000A', name: 'data', temporary: false, head_commit_id: 'vc_1' };
const sha = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');
const fill = (n: number, c: string) => new Uint8Array(n).fill(c.charCodeAt(0));
const cat = (parts: Uint8Array[]) => { const o = new Uint8Array(parts.reduce((a, p) => a + p.length, 0)); let i = 0; for (const p of parts) { o.set(p, i); i += p.length; } return o; };
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

/** Keeps the org block store and the committed files, like the gateway. */
function gateway(have: Uint8Array[] = []) {
  const store = new Map(have.map((b) => [sha(b), b]));
  const files = new Map<string, Uint8Array>();
  let plan: any;
  let puts = 0;
  const fetch = (async (url: any, init?: any) => {
    const u = new URL(String(url));
    const p = u.pathname;
    if (p.endsWith('/files/upload') && init?.method === 'POST') {
      plan = JSON.parse(init.body);
      const need = new Set<string>();
      for (const f of plan.files) for (const s of f.blocks) if (!store.has(s)) need.add(s);
      return json(200, { upload_id: 'vu_1', missing: [...need] });
    }
    if (p.includes('/blocks/')) {
      const body = new Uint8Array(init.body);
      const s = p.split('/').pop()!;
      expect(sha(body)).toBe(s);
      store.set(s, body);
      puts++;
      return new Response(null, { status: 204 });
    }
    if (p.endsWith('/commit')) {
      for (const f of plan.files) files.set(f.path, cat(f.blocks.map((s: string) => store.get(s)!)));
      return json(200, { commit_id: 'vc_2', outcome: 'fast', head_commit_id: 'vc_2', overwritten: [], skipped: [], files: plan.files.length });
    }
    return json(200, VOL);
  }) as typeof fetch;
  return { fetch, files, get puts() { return puts; }, get plan() { return plan; } };
}

describe('volume upload round-trips bytes', () => {
  const cases: Array<[string, Record<string, Uint8Array>, Uint8Array[], number]> = [
    ['empty file', { '/e': new Uint8Array(0) }, [], 0],
    ['sub-block tail', { '/a': fill(10, 'x') }, [], 1],
    ['exact block + tail', { '/b': cat([fill(MIB, 'a'), fill(5, 'b')]) }, [], 2],
    ['dedupe within a file', { '/c': fill(3 * MIB, 'z') }, [], 1],
    ['dedupe against the store', { '/d': cat([fill(MIB, 'q'), fill(7, 'r')]) }, [fill(MIB, 'q')], 1],
    ['two files', { '/f/1': fill(MIB + 1, '1'), '/f/2': fill(3, '2') }, [], 3],
  ];
  for (const [name, want, have, puts] of cases) {
    test(name, async () => {
      const gw = gateway(have);
      const dn = new Platinum({ token: 't', apiUrl: 'http://t', fetch: gw.fetch });
      const vol = await dn.volumes.get('data');
      const dir = mkdtempSync(join(tmpdir(), 'ptvol-'));
      const r = await vol.files.upload((up) => {
        Object.entries(want).forEach(([dst, data], i) => {
          if (i % 2) up.file(data, dst);
          else { const local = join(dir, `f${i}`); writeFileSync(local, data); up.file(local, dst); }
        });
      }, { overwrite: true });
      expect(Object.fromEntries(gw.files)).toEqual(want);
      expect(gw.puts).toBe(puts);
      expect(r.uploaded_blocks).toBe(puts);
      expect(gw.plan.overwrite).toBe(true);
    });
  }
});

test('a directory upload never follows a symlink out of the tree', async () => {
  const gw = gateway();
  const dn = new Platinum({ token: 't', apiUrl: 'http://t', fetch: gw.fetch });
  const vol = await dn.volumes.get('data');
  const outside = mkdtempSync(join(tmpdir(), 'ptvol-secret-'));
  writeFileSync(join(outside, 'host.env'), 'SECRET=1');
  const dir = mkdtempSync(join(tmpdir(), 'ptvol-tree-'));
  mkdirSync(join(dir, 'sub'));
  writeFileSync(join(dir, 'sub', 'a.txt'), 'a');
  symlinkSync(join(outside, 'host.env'), join(dir, 'leak'));
  symlinkSync(outside, join(dir, 'sub', 'leakdir'));
  await vol.files.upload((up) => { up.dir(dir, '/t'); });
  expect([...gw.files.keys()]).toEqual(['/t/sub/a.txt']);
});

test('mount specs serialize to the create map', async () => {
  let body: any;
  const dn = new Platinum({ token: 't', apiUrl: 'http://t', fetch: (async (_u: any, init?: any) => {
    if (init?.method === 'POST') body = JSON.parse(init.body);
    return json(200, init?.method === 'POST' ? { id: 'sbx_1', state: 'pending', host_id: null } : VOL);
  }) as typeof fetch });
  const vol = await dn.volumes.get('data');
  await dn.sandboxes.create({ template: 't', volumes: { '/data': vol, '/u': vol.subdir('/users/42').readOnly(), '/n': 'other' } });
  expect(body.volumes).toEqual({
    '/data': { volume: VOL.id, read_only: false, subdir: '' },
    '/u': { volume: VOL.id, read_only: true, subdir: '/users/42' },
    '/n': { volume: 'other', read_only: false, subdir: '' },
  });
});

describe('volume errors are typed', () => {
  const cases: Array<[number, Record<string, unknown>, new (...a: any[]) => Error, (e: any) => boolean]> = [
    [409, { code: 'volume_busy', holders: [{ pid: 7, comm: 'vim', kind: 'fd', path: '/data/a' }] }, VolumeBusyError, (e) => e.holders[0].pid === 7 && e instanceof ConflictError],
    [409, { code: 'volume_exists', name: 'data' }, VolumeExistsError, (e) => e.volumeName === 'data'],
    [403, { code: 'quota_exceeded', limit: 'volumes', max: 3 }, QuotaExceededError, (e) => e.max === 3],
  ];
  for (const [status, body, cls, check] of cases) {
    test(String(body.code), async () => {
      const dn = new Platinum({ token: 't', apiUrl: 'http://t', fetch: (async () => json(status, body)) as typeof fetch });
      const e = await dn.volumes.get('data').catch((x) => x);
      expect(e).toBeInstanceOf(cls);
      expect(check(e)).toBe(true);
    });
  }

  test('commit_failed is retried, then thrown', async () => {
    const urls: string[] = [];
    const dn = new Platinum({ token: 't', apiUrl: 'http://t', fetch: (async (u: any) => {
      urls.push(String(u));
      return new Response(JSON.stringify({ code: 'commit_failed', retryable: true }), { status: 503, headers: { 'retry-after': '0' } });
    }) as typeof fetch });
    const e = await new Sandbox(dn, 'sbx_1').volumes.get('/data').commit().catch((x) => x);
    expect(e).toBeInstanceOf(CommitFailedError);
    expect(urls.length).toBe(4);
    expect(urls[0]).toBe('http://t/v1/sandboxes/sbx_1/volumes/%2Fdata/commit');
  }, 20_000);
});

test('closing a mounted temporary volume is refused and keeps it heartbeating', async () => {
  let mounted = true;
  const calls: string[] = [];
  const fetch = (async (url: any, init?: any) => {
    const p = new URL(String(url)).pathname;
    calls.push(`${init?.method ?? 'GET'} ${p}`);
    if (init?.method === 'POST' && p === '/v1/volumes') return json(201, { ...VOL, temporary: true });
    if (init?.method === 'DELETE') return mounted ? json(409, { code: 'volume_busy', error: 'mounted', mounts: [] }) : new Response(null, { status: 204 });
    return json(200, {});
  }) as typeof globalThis.fetch;
  const pt = new Platinum({ token: 't', apiUrl: 'http://t', fetch });
  const vol = await pt.volumes.temp();
  await expect(vol.close()).rejects.toBeInstanceOf(VolumeBusyError);
  // Still beating: stopped here, the server would reap it 10 minutes after the detach.
  expect((vol as any)._heartbeat).toBeDefined();
  mounted = false;
  await vol.close();
  expect((vol as any)._heartbeat).toBeUndefined();
  expect(calls.filter((c) => c.startsWith('DELETE')).length).toBe(2);
});

test('leaving an `await using` scope stops the heartbeat even when the close is refused', async () => {
  const fetch = (async (url: any, init?: any) => {
    const p = new URL(String(url)).pathname;
    if (init?.method === 'POST' && p === '/v1/volumes') return json(201, { ...VOL, temporary: true });
    if (init?.method === 'DELETE') return json(409, { code: 'volume_busy', error: 'mounted', mounts: [] });
    return json(200, {});
  }) as typeof globalThis.fetch;
  const pt = new Platinum({ token: 't', apiUrl: 'http://t', fetch });
  const vol = await pt.volumes.temp();
  // The handle is out of scope: nobody can close it again, so a heartbeat
  // left running would keep the volume for the life of the process.
  await expect((vol as any)[(Symbol as any).asyncDispose ?? Symbol.for('Symbol.asyncDispose')]()).rejects.toBeInstanceOf(VolumeBusyError);
  expect((vol as any)._heartbeat).toBeUndefined();
});
