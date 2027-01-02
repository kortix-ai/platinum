// Volumes: the upload protocol (a wrong block offset or a skipped missing block
// is silent data loss), the mount-spec wire shape, and the typed errors.
import { afterAll, beforeAll, describe, test, expect } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  Platinum, Sandbox, VolumeBusyError, VolumeExistsError, QuotaExceededError, CommitFailedError, ConflictError, PlatinumTimeoutError,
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

// A slow or flaky link: every block fails once (a 503, then a dropped
// connection) and the org's upload slots are full for the first plan. The
// upload must still land every byte, sending each block until it sticks.
test('an upload retries refused plans and failed blocks, one block at a time', async () => {
  const gw = gateway();
  const failedOnce = new Set<string>();
  let refusedPlans = 0;
  const flaky = (async (url: any, init?: any) => {
    const p = new URL(String(url)).pathname;
    if (p.endsWith('/files/upload') && init?.method === 'POST' && refusedPlans++ === 0) {
      return new Response(JSON.stringify({ code: 'rate_limited', retryable: true }), { status: 429, headers: { 'retry-after': '1' } });
    }
    if (p.includes('/blocks/') && !failedOnce.has(p)) {
      failedOnce.add(p);
      if (failedOnce.size % 2) return json(503, { code: 'unavailable' });
      throw new TypeError('socket hang up');
    }
    return gw.fetch(url, init);
  }) as typeof fetch;
  const dn = new Platinum({ token: 't', apiUrl: 'http://t', fetch: flaky });
  const vol = await dn.volumes.get('data');
  const want = cat([fill(MIB, 'a'), fill(MIB, 'b'), fill(10, 'c')]);
  const r = await vol.files.upload((up) => { up.file(want, '/big'); });
  expect(r.uploaded_blocks).toBe(3);
  expect(gw.files.get('/big')).toEqual(want);
  expect(refusedPlans).toBe(2);
}, 30_000);

// A failed upload gives its plan back instead of holding an org upload slot
// (and its reserved bytes) until the plan lapses.
test('a failed upload cancels its plan', async () => {
  const gw = gateway();
  const calls: string[] = [];
  const dn = new Platinum({ token: 't', apiUrl: 'http://t', fetch: (async (url: any, init?: any) => {
    const p = new URL(String(url)).pathname;
    calls.push(`${init?.method ?? 'GET'} ${p}`);
    if (p.includes('/blocks/')) return json(400, { code: 'bad_request', error: 'hash mismatch' });
    if (init?.method === 'DELETE') return json(200, { upload_id: 'vu_1', cancelled: true, staged_bytes: 0 });
    return gw.fetch(url, init);
  }) as typeof fetch });
  const vol = await dn.volumes.get('data');
  const e = await vol.files.upload((up) => { up.file(fill(10, 'x'), '/x'); }).catch((x) => x);
  expect(e.status).toBe(400);
  expect(calls).toContain(`DELETE /v1/volumes/${VOL.id}/files/upload/vu_1`);
  expect(calls.filter((c) => c.includes('/blocks/')).length).toBe(1);
});

// A rename plus an edit is one upload: its removes ride in the plan and land
// in the same commit. An API that predates removes would plan the files
// alone; it does not count them, and the SDK cancels that plan unsent.
test('remove() sends removes in the plan of one commit; an API that does not count them is refused and its plan cancelled', async () => {
  const run = async (counts: boolean) => {
    const calls: string[] = [];
    let plan: any;
    const dn = new Platinum({ token: 't', apiUrl: 'http://t', fetch: (async (url: any, init?: any) => {
      const p = new URL(String(url)).pathname;
      calls.push(`${init?.method ?? 'GET'} ${p}`);
      if (p.endsWith('/files/upload') && init?.method === 'POST') {
        plan = JSON.parse(init.body);
        return json(200, { upload_id: 'vu_1', missing: [], ...(counts && plan.removes ? { removes: plan.removes.length } : {}) });
      }
      if (p.endsWith('/commit')) return json(200, { commit_id: 'vc_2', outcome: 'fast', head_commit_id: 'vc_2', overwritten: [], skipped: [], files: 2 });
      if (init?.method === 'DELETE') return json(200, { upload_id: 'vu_1', cancelled: true, staged_bytes: 0 });
      return json(200, VOL);
    }) as typeof fetch });
    const vol = await dn.volumes.get('data');
    const r = await vol.files.upload((up) => { up.remove('/a.txt').file(fill(5, 'b'), '/b.txt').file(fill(3, 'c'), '/c.txt'); }, { overwrite: true }).catch((e) => e);
    return { r, calls, plan };
  };
  const ok = await run(true);
  expect(ok.plan.removes).toEqual(['/a.txt']);
  expect(ok.plan.files.map((f: any) => f.path)).toEqual(['/b.txt', '/c.txt']);
  expect(ok.calls.filter((c) => c.endsWith('/commit'))).toHaveLength(1);
  expect(ok.r.commit_id).toBe('vc_2');
  const old = await run(false);
  expect(old.r).toBeInstanceOf(ConflictError);
  expect(old.r.code).toBe('removes_unsupported');
  expect(old.calls).toContain(`DELETE /v1/volumes/${VOL.id}/files/upload/vu_1`);
  expect(old.calls.filter((c) => c.endsWith('/commit'))).toHaveLength(0);
  // An upload without removes sends no removes field.
  const gw = gateway();
  const dn = new Platinum({ token: 't', apiUrl: 'http://t', fetch: gw.fetch });
  await (await dn.volumes.get('data')).files.upload((up) => { up.file(fill(2, 'x'), '/x'); });
  expect('removes' in gw.plan).toBe(false);
});

// base_id rides on the plan and the commit of an upload. An API that does
// not echo it did not check it: that plan is cancelled, never committed. A
// 409 head_moved commit released the upload: no cancel follows it.
test('base_id goes on the plan and the commit; a plan answer without its echo is refused and cancelled; head_moved is raised', async () => {
  const run = async (mode: 'echo' | 'no-echo' | 'head-moved') => {
    const calls: string[] = [];
    let plan: any;
    let commit: any;
    const dn = new Platinum({ token: 't', apiUrl: 'http://t', fetch: (async (url: any, init?: any) => {
      const p = new URL(String(url)).pathname;
      calls.push(`${init?.method ?? 'GET'} ${p}`);
      if (p.endsWith('/files/upload') && init?.method === 'POST') {
        plan = JSON.parse(init.body);
        return json(200, { upload_id: 'vu_1', missing: [], ...(mode !== 'no-echo' && plan.base_id ? { base_id: plan.base_id } : {}) });
      }
      if (p.endsWith('/commit')) {
        commit = JSON.parse(init.body);
        if (mode === 'head-moved') return json(409, { code: 'head_moved', error: 'the volume head moved', head_commit_id: 'vc_9', upload_released: true });
        return json(200, { commit_id: 'vc_2', outcome: 'fast', head_commit_id: 'vc_2', overwritten: [], skipped: [], files: 1 });
      }
      if (init?.method === 'DELETE') return json(200, { upload_id: 'vu_1', cancelled: true, staged_bytes: 0 });
      return json(200, VOL);
    }) as typeof fetch });
    const vol = await dn.volumes.get('data');
    const r = await vol.files.upload((up) => { up.file(fill(4, 'k'), '/k.txt'); }, { overwrite: true, base_id: 'vc_1' }).catch((e) => e);
    return { r, calls, plan, commit };
  };
  const ok = await run('echo');
  expect(ok.plan.base_id).toBe('vc_1');
  expect(ok.commit).toEqual({ base_id: 'vc_1' });
  expect(ok.r.commit_id).toBe('vc_2');
  const old = await run('no-echo');
  expect(old.r).toBeInstanceOf(ConflictError);
  expect(old.r.code).toBe('base_id_unsupported');
  expect(old.calls).toContain(`DELETE /v1/volumes/${VOL.id}/files/upload/vu_1`);
  expect(old.calls.filter((c) => c.endsWith('/commit'))).toHaveLength(0);
  const moved = await run('head-moved');
  expect(moved.r).toBeInstanceOf(ConflictError);
  expect(moved.r.code).toBe('head_moved');
  expect(moved.calls.filter((c) => c.startsWith('DELETE'))).toHaveLength(0);
  expect(moved.calls.filter((c) => c.endsWith('/commit'))).toHaveLength(1);
  // Without base_id neither call carries one.
  const gw = gateway();
  const dn = new Platinum({ token: 't', apiUrl: 'http://t', fetch: gw.fetch });
  await (await dn.volumes.get('data')).files.upload((up) => { up.file(fill(2, 'x'), '/x'); });
  expect('base_id' in gw.plan).toBe(false);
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

test('share is sent only when asked for, survives subdir/readOnly, and attach takes it as an option', async () => {
  const bodies: any[] = [];
  const dn = new Platinum({ token: 't', apiUrl: 'http://t', fetch: (async (u: any, init?: any) => {
    if (init?.method === 'POST') bodies.push(JSON.parse(init.body));
    if (String(u).includes('/sandboxes/sbx_1/volumes/')) return json(201, { id: 'vm_1', mount_path: '/a', state: 'mounted', share: 'node', share_effective: 'private', share_fallback_reason: 'flag_off' });
    return json(200, init?.method === 'POST' ? { id: 'sbx_1', state: 'pending', host_id: null } : VOL);
  }) as typeof fetch });
  const vol = await dn.volumes.get('data');
  expect(vol.share('node').subdir('/u').readOnly().toJSON()).toEqual({ volume: VOL.id, read_only: true, subdir: '/u', share: 'node' });
  expect(vol.subdir('/u').toJSON()).not.toHaveProperty('share');
  expect(() => vol.share('cluster' as any)).toThrow(/share must be/);
  await dn.sandboxes.create({ template: 't', volumes: { '/a': vol.share('node'), '/b': vol.share('private'), '/c': vol } });
  expect(bodies[0].volumes).toEqual({
    '/a': { volume: VOL.id, read_only: false, subdir: '', share: 'node' },
    '/b': { volume: VOL.id, read_only: false, subdir: '', share: 'private' },
    '/c': { volume: VOL.id, read_only: false, subdir: '' },
  });
  const { SandboxVolumes } = await import('../src/volumes');
  const sv = new SandboxVolumes(dn, 'sbx_1');
  const m = await sv.attach('/a', vol, { share: 'node' });
  expect(bodies.at(-1)).toEqual({ volume: VOL.id, read_only: false, subdir: '', share: 'node', mount_path: '/a' });
  expect(m.share_effective).toBe('private');
  await sv.attach('/b', vol);
  expect(bodies.at(-1)).not.toHaveProperty('share');
});

test('optional() sends required: false, survives subdir/share/readOnly, and attach takes required as an option', async () => {
  const bodies: any[] = [];
  const dn = new Platinum({ token: 't', apiUrl: 'http://t', fetch: (async (u: any, init?: any) => {
    if (init?.method === 'POST') bodies.push(JSON.parse(init.body));
    if (String(u).includes('/sandboxes/sbx_1/volumes/')) {
      return json(202, { id: 'vm_1', mount_path: '/drives/company', state: 'pending', required: false, code: 'sub_path_derive_failed',
        error: 'deriving the sub_path image failed: volimg: scratch image over budget', retry_at: '2026-11-01T10:30:02.000Z', attempts: 0, bytes: null, max_bytes: null });
    }
    return json(200, init?.method === 'POST' ? { id: 'sbx_1', state: 'pending', host_id: null } : VOL);
  }) as typeof fetch });
  const vol = await dn.volumes.get('data');
  expect(vol.optional().subdir('/Company').share('node').readOnly().toJSON())
    .toEqual({ volume: VOL.id, read_only: true, subdir: '/Company', share: 'node', required: false });
  expect(vol.subdir('/u').toJSON()).not.toHaveProperty('required');
  await dn.sandboxes.create({ template: 't', volumes: { '/drives/company': vol.subdir('/Company').share('node').optional(), '/data': vol } });
  expect(bodies[0].volumes).toEqual({
    '/drives/company': { volume: VOL.id, read_only: false, subdir: '/Company', share: 'node', required: false },
    '/data': { volume: VOL.id, read_only: false, subdir: '' },
  });
  const { SandboxVolumes } = await import('../src/volumes');
  const m = await new SandboxVolumes(dn, 'sbx_1').attach('/drives/company', vol.subdir('/Company'), { required: false });
  expect(bodies.at(-1)).toEqual({ volume: VOL.id, read_only: false, subdir: '/Company', required: false, mount_path: '/drives/company' });
  expect([m.state, m.required, m.code]).toEqual(['pending', false, 'sub_path_derive_failed']);
});

test('share_fallback is sent only when asked for, survives subdir/readOnly, and a refusal surfaces as a 409', async () => {
  const bodies: any[] = [];
  let refuse = false;
  const dn = new Platinum({ token: 't', apiUrl: 'http://t', fetch: (async (u: any, init?: any) => {
    if (init?.method === 'POST') bodies.push(JSON.parse(init.body));
    if (String(u).includes('/sandboxes/sbx_1/volumes/')) {
      return refuse
        ? json(409, { error: 'share "node" cannot be served here (replica_elsewhere)', code: 'share_unavailable', reason: 'replica_elsewhere' })
        : json(201, { id: 'vm_1', mount_path: '/a', state: 'mounted', share: 'node', share_effective: 'private', share_fallback_reason: 'flag_off', stale: false, durability: 'commit' });
    }
    return json(200, init?.method === 'POST' ? { id: 'sbx_1', state: 'pending', host_id: null } : VOL);
  }) as typeof fetch });
  const vol = await dn.volumes.get('data');
  expect(vol.share('node', 'refuse').subdir('/u').readOnly().toJSON()).toEqual({ volume: VOL.id, read_only: true, subdir: '/u', share: 'node', share_fallback: 'refuse' });
  expect(vol.share('node').toJSON()).not.toHaveProperty('share_fallback');
  expect(() => vol.share('node', 'maybe' as any)).toThrow(/share_fallback must be/);
  const { SandboxVolumes } = await import('../src/volumes');
  const sv = new SandboxVolumes(dn, 'sbx_1');
  const m = await sv.attach('/a', vol, { share: 'node', shareFallback: 'private' });
  expect(bodies.at(-1)).toEqual({ volume: VOL.id, read_only: false, subdir: '', share: 'node', share_fallback: 'private', mount_path: '/a' });
  expect([m.share_fallback_reason, m.stale, m.durability]).toEqual(['flag_off', false, 'commit']);
  refuse = true;
  const e: any = await sv.attach('/a', vol.share('node', 'refuse')).catch((x) => x);
  expect(e).toBeInstanceOf(ConflictError);
  expect(e.code).toBe('share_unavailable');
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

  test('quota_exceeded on a never_expire volume carries maxWithoutMaxStoredBytes, typed; absent otherwise', async () => {
    const GIB = 1024 ** 3;
    const body = { code: 'quota_exceeded', limit: 'stored_bytes', scope: 'volume', max: 8 * GIB, retention: 'never_expire', max_without_max_stored_bytes: 400 * GIB };
    const dn = new Platinum({ token: 't', apiUrl: 'http://t', fetch: (async () => json(403, body)) as typeof fetch });
    const e: QuotaExceededError = await dn.volumes.get('data').catch((x) => x);
    expect(e).toBeInstanceOf(QuotaExceededError);
    const without: number | undefined = e.maxWithoutMaxStoredBytes;
    expect(without).toBe(400 * GIB);
    expect(e.max).toBe(8 * GIB);
    const plain = new Platinum({ token: 't', apiUrl: 'http://t', fetch: (async () => json(403, { code: 'quota_exceeded', limit: 'volumes', max: 3 })) as typeof fetch });
    const e2: QuotaExceededError = await plain.volumes.get('data').catch((x) => x);
    expect(e2.maxWithoutMaxStoredBytes).toBeUndefined();
  });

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

describe('mount commit still running', () => {
  const RESULT = { commit_id: 'vc_2', outcome: 'fast', head_commit_id: 'vc_2', overwritten: [], skipped: [], overwritten_count: 0, duration_ms: 1 };
  function fake(running: number) {
    const reqs: Array<{ body: any; prefer: string | null }> = [];
    const fetch = (async (_u: any, init?: any) => {
      reqs.push({ body: JSON.parse(init.body), prefer: new Headers(init.headers).get('prefer') });
      return reqs.length <= running ? json(202, { command_id: 'cmd_1', state: 'running' }) : json(200, RESULT);
    }) as typeof fetch;
    return { dn: new Platinum({ token: 't', apiUrl: 'http://t', fetch }), reqs };
  }

  test('a 202 is polled by its command id until the commit lands', async () => {
    const { dn, reqs } = fake(2);
    const r = await new Sandbox(dn, 'sbx_1').volumes.get('/data').commit();
    expect(r).toEqual(RESULT as any);
    expect(reqs.map((q) => q.body)).toEqual([{ wait: true }, { wait: true, command_id: 'cmd_1' }, { wait: true, command_id: 'cmd_1' }]);
    expect(reqs[0].prefer).toBe('respond-async, wait=20');
  });

  test("the caller's timeout ends the wait with the command id", async () => {
    const { dn, reqs } = fake(Infinity);
    const e: any = await new Sandbox(dn, 'sbx_1').volumes.get('/data').commit({ timeoutMs: 1_500 }).catch((x) => x);
    expect(e).toBeInstanceOf(PlatinumTimeoutError);
    expect(e.body.command_id).toBe('cmd_1');
    expect(reqs[0].prefer).toBe('respond-async, wait=1');
  });
});

describe('pull still running', () => {
  const RESULT = { commit: null, head_commit_id: 'vc_3', mounted_commit_id: 'vc_3', generation: 2 };
  function fake(running: number) {
    const reqs: Array<{ url: string; body: any; prefer: string | null }> = [];
    const fetch = (async (u: any, init?: any) => {
      reqs.push({ url: String(u), body: JSON.parse(init.body), prefer: new Headers(init.headers).get('prefer') });
      return reqs.length <= running ? json(202, { command_id: 'cmd_9', state: 'running' }) : json(200, RESULT);
    }) as typeof fetch;
    return { dn: new Platinum({ token: 't', apiUrl: 'http://t', fetch }), reqs };
  }

  test('a 202 is polled by its command id until the pull lands', async () => {
    const { dn, reqs } = fake(2);
    const r = await new Sandbox(dn, 'sbx_1').volumes.get('/data').pull();
    expect(r).toEqual(RESULT);
    expect(reqs[0].url).toBe('http://t/v1/sandboxes/sbx_1/volumes/%2Fdata/pull');
    expect(reqs.map((q) => q.body)).toEqual([{}, { command_id: 'cmd_9' }, { command_id: 'cmd_9' }]);
    expect(reqs[0].prefer).toBe('respond-async, wait=20');
  });

  test("the caller's timeout ends the wait with the command id", async () => {
    const { dn, reqs } = fake(Infinity);
    const e: any = await new Sandbox(dn, 'sbx_1').volumes.get('/data').pull({ timeoutMs: 1_500 }).catch((x) => x);
    expect(e).toBeInstanceOf(PlatinumTimeoutError);
    expect(e.body.command_id).toBe('cmd_9');
    expect(reqs[0].prefer).toBe('respond-async, wait=1');
  });
});

describe('detach still running', () => {
  const RUNNING = { commit: null, mount: { id: 'vm_1', volume_id: VOL.id, state: 'unmounting', generation: 2, last_commit_id: 'vc_2' }, command_id: 'cmd_7' };
  const GONE = json(404, { code: 'mount_not_found', error: 'mount not found' });
  // Newest first: another sandbox's commit on the head, this mount's beside it, and an older one of this mount.
  const HISTORY = [['vc_4', true, 'vm_2'], ['vc_3', false, 'vm_1'], ['vc_2', true, 'vm_1']].map(([id, on_head, mount_id]) => (
    { id, on_head, author: { kind: 'sandbox', id: 'sbx_1', mount_id }, overwritten_count: 3, stats: { duration_ms: 30_000 } }));
  const LIST = json(200, { commits: HISTORY, next_cursor: null });
  const REPLACED = [{ path: '/a', reason: 'newer_remote_replaced' }];
  const READ = json(200, { ...HISTORY[1], overwritten: REPLACED, skipped: [] });
  /** Answers each request with the next of `answers`: a mount state, or a whole answer. */
  function fake(...answers: Array<string | Response>) {
    const calls: string[] = [];
    const fetch = (async (u: any, init?: any) => {
      calls.push(`${init?.method ?? 'GET'} ${String(u).replace('http://t/v1/', '')}`);
      const a = answers.length > 1 ? answers.shift()! : answers[0]!;
      return typeof a === 'string' ? json(200, { ...RUNNING.mount, state: a }) : a.clone();
    }) as typeof fetch;
    return { mount: new Sandbox(new Platinum({ token: 't', apiUrl: 'http://t', fetch }), 'sbx_1').volumes, calls };
  }
  // The 2 s between two looks at the mount take no time here.
  const real = globalThis.setTimeout;
  beforeAll(() => { globalThis.setTimeout = ((f: any, ms?: number) => real(f, ms === 2_000 ? 0 : ms)) as any; });
  afterAll(() => { globalThis.setTimeout = real; });

  test('a 202 is followed until the volume is out, with one DELETE, and names the last commit', async () => {
    const { mount, calls } = fake(json(202, RUNNING), 'unmounting', 'unmounting', GONE, LIST, READ);
    expect(await mount.detach('/data')).toEqual({ commit: {
      commit_id: 'vc_3', outcome: 'queued', head_commit_id: 'vc_4', overwritten: REPLACED, skipped: [], overwritten_count: 3, duration_ms: 30_000 } } as any);
    expect(calls).toEqual([
      'DELETE sandboxes/sbx_1/volumes/%2Fdata?commit=true',
      'GET sandboxes/sbx_1/volumes/vm_1', 'GET sandboxes/sbx_1/volumes/vm_1', 'GET sandboxes/sbx_1/volumes/vm_1',
      `GET volumes/${VOL.id}/commits?limit=200&include_side=true`, `GET volumes/${VOL.id}/commits/vc_3`]);
  });

  test('a mount that says mounted meanwhile: the DELETE sent for it ends the detach, and the commit is still named', async () => {
    // The first try saved vc_3, so the mount already has it when the second one is under way.
    const again = json(202, { ...RUNNING, mount: { ...RUNNING.mount, last_commit_id: 'vc_3' } });
    const { mount, calls } = fake(json(202, RUNNING), 'mounted', again, 'mounted', json(200, { commit: null }), LIST, READ);
    expect((await mount.detach('/data')).commit!.commit_id).toBe('vc_3');
    expect(calls.filter((c) => c.startsWith('DELETE'))).toHaveLength(3);
    const merged = { commit_id: 'vc_5', outcome: 'merged' };
    expect(await fake(json(202, RUNNING), 'mounted', json(200, { commit: merged })).mount.detach('/data')).toEqual({ commit: merged } as any);
  });

  test('one that did not go through is sent once more, and says why', async () => {
    const { mount, calls } = fake(json(202, RUNNING), 'unmounting', 'mounted',
      json(409, { code: 'volume_busy', holders: [{ pid: 7, comm: 'vim', kind: 'fd', path: '/data/a' }] }));
    const e: any = await mount.detach('/data').catch((x) => x);
    expect(e).toBeInstanceOf(VolumeBusyError);
    expect(e.holders[0].pid).toBe(7);
    expect(calls.filter((c) => c.startsWith('DELETE'))).toEqual([
      'DELETE sandboxes/sbx_1/volumes/%2Fdata?commit=true', 'DELETE sandboxes/sbx_1/volumes/vm_1?commit=true']);
  });

  test("the caller's timeout ends the wait with the command id", async () => {
    const { mount } = fake(json(202, RUNNING), 'unmounting');
    const e: any = await mount.detach('/data', { timeoutMs: 300 }).catch((x) => x);
    expect(e).toBeInstanceOf(PlatinumTimeoutError);
    expect(e.body.command_id).toBe('cmd_7');
  });

  test('a mount that a later start of the sandbox made is not detached', async () => {
    for (const commit of [true, false]) {
      const { mount, calls } = fake(json(202, RUNNING), json(200, { ...RUNNING.mount, state: 'mounted', generation: 3 }));
      const e: any = await mount.detach('/data', { commit }).catch((x) => x);
      expect(e).toBeInstanceOf(ConflictError);
      expect(e.code).toBe('detach_interrupted');
      expect(calls.filter((c) => c.startsWith('DELETE'))).toHaveLength(1);
    }
  });

  test('a commit the mount made before the detach is not named as its own', async () => {
    const saved = { ...RUNNING, mount: { ...RUNNING.mount, last_commit_id: 'vc_3' } };
    const { mount, calls } = fake(json(202, saved), GONE, LIST, READ);
    expect(await mount.detach('/data')).toEqual({ commit: null });
    expect(calls).toHaveLength(3);
  });

  test('a commit that landed before the 202 is the detach\'s own when it is no older than the detach', async () => {
    // As the API answers after 20 s: the mount already names it, whoever made it.
    const began = { ...RUNNING, mount: { ...RUNNING.mount, last_commit_id: 'vc_3' }, started_at: '2027-01-02T10:00:00.500Z' };
    const made = (at: string) => json(200, { commits: HISTORY.map((c) => ({ ...c, created_at: at })), next_cursor: null });
    expect((await fake(json(202, began), GONE, made('2027-01-02T10:00:00.500Z'), READ).mount.detach('/data')).commit!.commit_id).toBe('vc_3');
    expect(await fake(json(202, began), GONE, made('2027-01-02T10:00:00.499Z'), READ).mount.detach('/data')).toEqual({ commit: null });
    // Sent again: what the first try saved counts as well.
    const again = json(202, { ...began, started_at: '2027-01-02T10:05:00.000Z' });
    expect((await fake(json(202, began), 'mounted', again, GONE, made('2027-01-02T10:01:00.000Z'), READ).mount.detach('/data')).commit!.commit_id).toBe('vc_3');
  });

  test('a sandbox that is gone says nothing about the volume: it is thrown, not read as detached', async () => {
    const e: any = await fake(json(202, RUNNING), json(404, { code: 'sandbox_not_found', error: 'no' })).mount.detach('/data').catch((x) => x);
    expect(e.code).toBe('sandbox_not_found');
  });

  test('a mount whose host is lost is waited for, with no second DELETE', async () => {
    const { mount, calls } = fake(json(202, RUNNING), 'unmounting', 'lost', 'lost', 'unmounting', GONE, LIST, READ);
    expect((await mount.detach('/data')).commit!.commit_id).toBe('vc_3');
    expect(calls.filter((c) => c.startsWith('DELETE'))).toHaveLength(1);
  });

  test('the note of the last answer comes along, with a commit and without one', async () => {
    const note = 'run as root in the sandbox: chattr -i /data';
    expect(await fake(json(202, RUNNING), 'mounted', json(200, { commit: null, note }), json(200, { commits: [], next_cursor: null })).mount.detach('/data')).toEqual({ commit: null, note });
    expect(await fake(json(202, { ...RUNNING, note }), GONE).mount.detach('/data', { commit: false })).toEqual({ commit: null, note });
    expect(await fake(json(202, { ...RUNNING, note }), GONE, LIST, READ).mount.detach('/data')).toMatchObject({ commit: { commit_id: 'vc_3' }, note });
  });

  // The detach goes on by itself: its host is lost, or it ended half done.
  const GOES_ON = json(503, { code: 'unavailable', error: 'the detach goes on by itself', retryable: true, retry_after: 0 });
  const deletes = (calls: string[]) => calls.filter((c) => c.startsWith('DELETE')).length;

  test('a 503 that says the detach goes on is followed like a 202, with one DELETE', async () => {
    const { mount, calls } = fake(GOES_ON, 'lost', 'lost', 'unmounting', GONE, LIST, READ);
    expect((await mount.detach('/data')).commit!.commit_id).toBe('vc_3');
    const look = 'GET sandboxes/sbx_1/volumes/vm_1';
    expect(calls.slice(0, 5)).toEqual(['DELETE sandboxes/sbx_1/volumes/%2Fdata?commit=true', 'GET sandboxes/sbx_1/volumes/%2Fdata', look, look, look]);
    // The one sent after the wait, as well.
    const second = fake(json(202, RUNNING), 'mounted', GOES_ON, 'unmounting', 'unmounting', GONE, LIST, READ);
    expect((await second.mount.detach('/data')).commit!.commit_id).toBe('vc_3');
    expect(deletes(second.calls)).toBe(2);
  });

  test('after such a 503 a commit is named only when the mount got it later', async () => {
    const saved = json(200, { ...RUNNING.mount, last_commit_id: 'vc_3' });
    expect(await fake(GOES_ON, saved, GONE, LIST, READ).mount.detach('/data')).toEqual({ commit: null });
    // Over before the first look: nothing tells which commit was its own.
    const { mount, calls } = fake(GOES_ON, GONE);
    expect(await mount.detach('/data')).toEqual({ commit: null });
    expect(calls).toHaveLength(2);
  });

  test('after such a 503 a later start, a sandbox that is gone and the timeout end the wait as after a 202', async () => {
    const anew = fake(GOES_ON, 'unmounting', json(200, { ...RUNNING.mount, state: 'mounted', generation: 3 }));
    expect((await anew.mount.detach('/data').catch((x) => x)).code).toBe('detach_interrupted');
    expect(deletes(anew.calls)).toBe(1);
    expect((await fake(GOES_ON, json(404, { code: 'sandbox_not_found', error: 'no' })).mount.detach('/data').catch((x) => x)).code).toBe('sandbox_not_found');
    const late = fake(GOES_ON, 'lost');
    expect(await late.mount.detach('/data', { timeoutMs: 300 }).catch((x) => x)).toBeInstanceOf(PlatinumTimeoutError);
    expect(deletes(late.calls)).toBe(1);
  });

  test('a 503 without a detach that runs stays an error', async () => {
    // No object storage: not marked retryable. The client's own retries, then the error.
    const off = json(503, { code: 'unavailable', error: 'volumes need object storage' });
    const plain = fake(off);
    expect((await plain.mount.detach('/data').catch((x) => x)).status).toBe(503);
    expect(plain.calls.every((c) => c.startsWith('DELETE'))).toBe(true);
    // The mount is there as before: sent again as often as the client retries.
    const refused = fake(GOES_ON, 'mounted', GOES_ON, 'mounted', GOES_ON, 'mounted', GOES_ON, 'mounted');
    expect((await refused.mount.detach('/data').catch((x) => x)).status).toBe(503);
    expect(deletes(refused.calls)).toBe(4);
    expect(await fake(GOES_ON, 'mounted', json(200, { commit: null })).mount.detach('/data')).toEqual({ commit: null });
  });

  test("no request outlasts the caller's timeout, and none is sent after it", async () => {
    // Each answer takes `ms`, unless the client gives up first.
    const slow = (ms: number, ...answers: Response[]) => {
      const calls: string[] = [];
      const fetch = ((_u: any, init?: any) => new Promise((done, fail) => {
        calls.push(init?.method ?? 'GET');
        const a = answers[Math.min(calls.length, answers.length) - 1]!.clone();
        const t = real(() => done(a), ms);
        init?.signal?.addEventListener('abort', () => { clearTimeout(t); fail(init.signal.reason); });
      })) as typeof globalThis.fetch;
      return { mount: new Sandbox(new Platinum({ token: 't', apiUrl: 'http://t', fetch }), 'sbx_1').volumes, calls };
    };
    const hung = slow(5_000, json(202, RUNNING));
    const from = Date.now();
    expect(await hung.mount.detach('/data', { timeoutMs: 200 }).catch((x) => x)).toBeInstanceOf(PlatinumTimeoutError);
    expect(Date.now() - from).toBeLessThan(2_000);
    // The deadline passes between the DELETE's answer and the next look at the mount.
    const { mount, calls } = slow(50, json(202, RUNNING), json(200, { ...RUNNING.mount, state: 'mounted' }));
    const e: any = await mount.detach('/data', { timeoutMs: 200 }).catch((x) => x);
    expect(e).toBeInstanceOf(PlatinumTimeoutError);
    expect(e.body.command_id).toBe('cmd_7');
    expect(calls).toEqual(['DELETE']);
  });

  test('no commit is named without one asked for, or when the history cannot be read', async () => {
    const quiet = fake(json(202, RUNNING), GONE);
    expect(await quiet.mount.detach('/data', { commit: false })).toEqual({ commit: null });
    expect(quiet.calls).toHaveLength(2);
    expect(await fake(json(202, RUNNING), GONE, json(403, { code: 'forbidden' })).mount.detach('/data')).toEqual({ commit: null });
    expect(await fake(json(202, RUNNING), GONE, LIST, json(403, { code: 'forbidden' })).mount.detach('/data')).toEqual({ commit: null });
  });
});

describe('publish still running', () => {
  const VOLD = { id: 'vol_01J0000000000000000000000A', name: 'data', temporary: false, head_commit_id: 'vc_1' };
  const RESULT = { commit_id: 'vc_3', head_commit_id: 'vc_3', commits: [{ mount_id: 'vm_1', sandbox_id: 'sbx_1', commit_id: 'vc_3', outcome: 'fast' }] };
  function fake(running: number) {
    const reqs: Array<{ body: any; prefer: string | null }> = [];
    const fetch = (async (_u: any, init?: any) => {
      if ((init?.method ?? 'GET') === 'GET') return json(200, VOLD);
      reqs.push({ body: JSON.parse(init.body), prefer: new Headers(init.headers).get('prefer') });
      return reqs.length <= running ? json(202, { state: 'running', command_ids: ['cmd_1', 'cmd_2'] }) : json(200, RESULT);
    }) as typeof fetch;
    return { dn: new Platinum({ token: 't', apiUrl: 'http://t', fetch }), reqs };
  }

  test('a 202 is polled by its command ids until every commit lands', async () => {
    const { dn, reqs } = fake(2);
    const r = await (await dn.volumes.get('data')).commit({ mountId: 'vm_1' });
    expect(r).toEqual(RESULT as any);
    expect(reqs.map((q) => q.body)).toEqual([{ mount_id: 'vm_1' }, { command_ids: ['cmd_1', 'cmd_2'] }, { command_ids: ['cmd_1', 'cmd_2'] }]);
    expect(reqs[0].prefer).toBe('respond-async, wait=20');
  });

  test("the caller's timeout ends the wait with the command ids", async () => {
    const { dn } = fake(Infinity);
    const e: any = await (await dn.volumes.get('data')).commit({ timeoutMs: 1_500 }).catch((x) => x);
    expect(e).toBeInstanceOf(PlatinumTimeoutError);
    expect(e.body.command_ids).toEqual(['cmd_1', 'cmd_2']);
  });
});

describe('volume handle', () => {
  /** A fake that answers files calls with a new head each time and pages listings. */
  function fake() {
    const calls: Array<{ method: string; path: string; query: URLSearchParams; body?: unknown }> = [];
    let head = 1;
    const fetch = (async (url: any, init?: any) => {
      const u = new URL(String(url));
      calls.push({ method: init?.method ?? 'GET', path: u.pathname, query: u.searchParams, body: init?.body });
      if (u.pathname.endsWith('/files') && (init?.method ?? 'GET') === 'GET') {
        const cursor = u.searchParams.get('cursor');
        return json(200, cursor
          ? { entries: [{ path: '/b', type: 'file', size: 1, mtime: 0 }], next_cursor: null, commit_id: `vc_${head}` }
          : { entries: [{ path: '/a', type: 'file', size: 1, mtime: 0 }], next_cursor: 'c1', commit_id: `vc_${head}` });
      }
      if (u.pathname.includes('/files')) {
        head++;
        return json(200, { commit_id: `vc_${head}`, outcome: 'fast', head_commit_id: `vc_${head}`, overwritten: [], skipped: [], overwritten_count: 0, duration_ms: 1 });
      }
      if (u.pathname.startsWith('/v1/volumes/vol_') && u.pathname.endsWith('X')) return json(404, { code: 'volume_not_found', error: 'volume not found' });
      return json(200, VOL);
    }) as typeof fetch;
    return { dn: new Platinum({ token: 't', apiUrl: 'http://t', fetch }), calls, bump: () => head++ };
  }

  test('write accepts text and bytes only', async () => {
    const { dn, calls } = fake();
    const vol = await dn.volumes.get('data');
    for (const bad of [5, {}, null, [1, 2]]) {
      await expect(vol.files.write('/x', bad as any)).rejects.toBeInstanceOf(TypeError);
    }
    expect(calls.filter((c) => c.method === 'PUT')).toHaveLength(0);
    await vol.files.write('/s', new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode('hi')); c.close(); } }));
    expect(new TextDecoder().decode(calls.at(-1)!.body as Uint8Array)).toBe('hi');
  });

  test('headCommitId follows write, copy, move and remove', async () => {
    const { dn } = fake();
    const vol = await dn.volumes.get('data');
    await vol.files.write('/a', 'x');
    expect(vol.headCommitId).toBe('vc_2');
    await vol.files.copy('/a', '/b');
    await vol.files.move('/b', '/c');
    await vol.files.remove('/c');
    expect(vol.headCommitId).toBe('vc_5');
  });

  test('later list pages read the commit the first page saw', async () => {
    const { dn, calls, bump } = fake();
    const vol = await dn.volumes.get('data');
    bump();
    const got = await vol.files.list('/');
    expect(got.map((e) => e.path)).toEqual(['/a', '/b']);
    const pages = calls.filter((c) => c.path.endsWith('/files'));
    expect(pages[0].query.get('at')).toBeNull();
    expect(pages[1].query.get('at')).toBe('vc_2');
  });

  test('open by id never creates, and a handle serializes', async () => {
    const { dn, calls } = fake();
    const e = await dn.volumes.open(`vol_${'0'.repeat(25)}X`).catch((x) => x);
    expect(e.code).toBe('volume_not_found');
    expect(calls.at(-1)!.method).toBe('GET');
    const vol = await dn.volumes.get('data');
    expect(JSON.parse(JSON.stringify(vol))).toEqual(VOL);
  });
});

describe('attach', () => {
  // The API replays an identical attach, so a 503 (prod: "database connection
  // reset, retry" under 40 concurrent attaches) is retried, not surfaced.
  test('a refused attach is sent again and returns the mount', async () => {
    let n = 0;
    const MOUNT = { id: 'vm_1', mount_path: '/data', state: 'mounted' };
    const dn = new Platinum({ token: 't', apiUrl: 'http://t', fetch: (async (url: any, init?: any) => {
      if (String(url).includes('/volumes/_') && init?.method === 'POST') {
        n++;
        return n === 1 ? json(503, { error: 'database connection reset, retry', code: 'unavailable' }) : json(200, MOUNT);
      }
      return json(404, { code: 'not_found' });
    }) as typeof fetch });
    const got = await new Sandbox(dn, 'sbx_1').volumes.attach('/data', 'data');
    expect(got.id).toBe('vm_1');
    expect(n).toBe(2);
  });

  test('a 409 is not retried', async () => {
    let n = 0;
    const dn = new Platinum({ token: 't', apiUrl: 'http://t', fetch: (async () => {
      n++;
      return json(409, { error: 'mount path /data is used by /data', code: 'path_exists' });
    }) as typeof fetch });
    await expect(new Sandbox(dn, 'sbx_1').volumes.attach('/data', 'data')).rejects.toThrow();
    expect(n).toBe(1);
  });
});

test('health() reads the verdict, and probe: false skips the gateway', async () => {
  const seen: string[] = [];
  const stuck = { volume_id: VOL.id, status: 'stuck', reason: 'mount_stuck_unmounting', reasons: [{ code: 'mount_stuck_unmounting', severity: 'stuck', message: 'm', since: null, age_seconds: 600 }] };
  const dn = new Platinum({ token: 't', apiUrl: 'http://t', fetch: (async (url: any, init?: any) => {
    const u = new URL(String(url));
    seen.push(`${init?.method ?? 'GET'} ${u.pathname}${u.search}`);
    return json(200, u.pathname.endsWith('/health') ? stuck : VOL);
  }) as typeof fetch });
  const vol = await dn.volumes.get('data');
  const h = await vol.health();
  expect(h.status).toBe('stuck');
  expect(h.reasons[0]!.code).toBe('mount_stuck_unmounting');
  expect(seen.at(-1)).toBe(`GET /v1/volumes/${VOL.id}/health`);
  await vol.health({ probe: false });
  expect(seen.at(-1)).toBe(`GET /v1/volumes/${VOL.id}/health?probe=false`);
});

describe('a connected bucket', () => {
  test('create sends the source in the wire shape; source() is null when none is connected; sync names a direction', async () => {
    const seen: Array<{ method: string; path: string; body: any }> = [];
    const pt = new Platinum({ token: 't', apiUrl: 'http://t', fetch: (async (url: any, init?: any) => {
      const p = new URL(String(url)).pathname;
      seen.push({ method: init?.method ?? 'GET', path: p, body: init?.body ? JSON.parse(init.body) : undefined });
      if (p.endsWith('/source') && (init?.method ?? 'GET') === 'GET') return json(404, { error: 'no bucket is connected to this volume', code: 'source_not_found' });
      if (p.endsWith('/source/sync')) return json(202, { id: 'vsr_1', direction: 'export', state: 'queued' });
      return json(201, VOL);
    }) as typeof fetch });
    const vol = await pt.volumes.create('data', { source: { provider: 'r2', bucket: 'b12', prefix: 'in', endpoint: 'https://x.r2.cloudflarestorage.com', accessKeyId: 'id1', secretAccessKey: 'sk1' } });
    expect(seen[0]!.body).toEqual({ name: 'data', source: { provider: 'r2', bucket: 'b12', prefix: 'in', endpoint: 'https://x.r2.cloudflarestorage.com', access_key_id: 'id1', secret_access_key: 'sk1' } });
    expect(await vol.source()).toBeNull();
    expect((await vol.syncSource('export')).direction).toBe('export');
    expect(seen.at(-1)).toMatchObject({ method: 'POST', path: `/v1/volumes/${VOL.id}/source/sync`, body: { direction: 'export' } });
  });
});

describe('volume type', () => {
  test('create sends type only when given; type reads back, block when the API names none', async () => {
    const seen: any[] = [];
    const pt = new Platinum({ token: 't', apiUrl: 'http://t', fetch: (async (_url: any, init?: any) => {
      const body = init?.body ? JSON.parse(init.body) : {};
      seen.push(body);
      return json(201, { ...VOL, ...(body.type ? { type: body.type } : {}) });
    }) as typeof fetch });
    expect((await pt.volumes.create('data')).type).toBe('block');
    expect((await pt.volumes.create('data', { type: 'sharedfs' })).type).toBe('sharedfs');
    expect((await pt.volumes.create('data', { type: 'block', syncMode: 'git' })).type).toBe('block');
    expect(seen).toEqual([{ name: 'data' }, { name: 'data', type: 'sharedfs' }, { name: 'data', type: 'block', sync_mode: 'git' }]);
  });

  test('open sends type in the PUT body as create does, only when given', async () => {
    const seen: any[] = [];
    const pt = new Platinum({ token: 't', apiUrl: 'http://t', fetch: (async (url: any, init?: any) => {
      const body = init?.body ? JSON.parse(init.body) : {};
      seen.push({ method: init?.method, path: new URL(String(url)).pathname, body });
      return json(201, { ...VOL, ...(body.type ? { type: body.type } : {}) });
    }) as typeof fetch });
    expect((await pt.volumes.open('data')).type).toBe('block');
    expect((await pt.volumes.open('data', { type: 'block' })).type).toBe('block');
    expect((await pt.volumes.open('data', { type: 'sharedfs' })).type).toBe('sharedfs');
    await pt.volumes.open('data', { type: 'block', syncMode: 'git' });
    expect(seen.map((c) => c.method)).toEqual(['PUT', 'PUT', 'PUT', 'PUT']);
    expect(seen.map((c) => c.path)).toEqual(Array(4).fill('/v1/volumes/data'));
    expect(seen.map((c) => c.body)).toEqual([{}, { type: 'block' }, { type: 'sharedfs' }, { type: 'block', sync_mode: 'git' }]);
  });
});

describe('volume retention', () => {
  test('create and open send retention only when given, setRetention PATCHes it (null too), and it reads back', async () => {
    const seen: Array<{ method: string; path: string; body: any }> = [];
    const pt = new Platinum({ token: 't', apiUrl: 'http://t', fetch: (async (url: any, init?: any) => {
      const body = init?.body ? JSON.parse(init.body) : undefined;
      seen.push({ method: init?.method ?? 'GET', path: new URL(String(url)).pathname, body });
      return json(201, { ...VOL, retention: body && 'retention' in body ? body.retention : null });
    }) as typeof fetch });
    const forever = { mode: 'never_expire' as const, max_stored_bytes: 2 * 1024 ** 3 };
    expect((await pt.volumes.create('data', { retention: forever })).data.retention).toEqual(forever);
    expect((await pt.volumes.create('data')).data.retention).toBeNull();
    await pt.volumes.open('cfg', { retention: { mode: 'window', days: 30, keep_last: 200 } });
    await pt.volumes.open('cfg');
    expect((await pt.volumes.setRetention('cfg', null)).data.retention).toBeNull();
    await pt.volumes.setRetention('cfg', { mode: 'never_expire' });
    expect(seen).toEqual([
      { method: 'POST', path: '/v1/volumes', body: { name: 'data', retention: forever } },
      { method: 'POST', path: '/v1/volumes', body: { name: 'data' } },
      { method: 'PUT', path: '/v1/volumes/cfg', body: { retention: { mode: 'window', days: 30, keep_last: 200 } } },
      { method: 'PUT', path: '/v1/volumes/cfg', body: {} },
      { method: 'PATCH', path: '/v1/volumes/cfg', body: { retention: null } },
      { method: 'PATCH', path: '/v1/volumes/cfg', body: { retention: { mode: 'never_expire' } } },
    ]);
  });
});

describe('volume redaction', () => {
  test('redact sends the commits, reason and only the flags given; redaction reads one back; a refusal is a typed error with its body', async () => {
    const seen: Array<{ method: string; path: string; body: any }> = [];
    const REC = { id: 'vrd_1', volume_id: VOL.id, state: 'done', dry_run: false, commits: ['vc_2'], reason: 'r', removed_paths: [{ commit_id: 'vc_2', paths: ['secret.env'] }] };
    const pt = new Platinum({ token: 't', apiUrl: 'http://t', fetch: (async (url: any, init?: any) => {
      const path = new URL(String(url)).pathname;
      const body = init?.body ? JSON.parse(init.body) : undefined;
      seen.push({ method: init?.method ?? 'GET', path, body });
      if (path === '/v1/volumes/data') return json(200, VOL);
      if (body?.commits?.[0] === 'vc_live') return json(409, { code: 'content_still_live', error: 'kept', holders: [{ commit_id: 'vc_3', paths: ['secret.env'] }] });
      return json(200, { ...REC, dry_run: !!body?.dry_run });
    }) as typeof fetch });
    const vol = await pt.volumes.get('data');
    expect((await vol.redact(['vc_2'], { reason: 'r', dryRun: true })).dry_run).toBe(true);
    const done = await vol.redact(['vc_2'], { reason: 'r', confirmDataLoss: true });
    expect(done.removed_paths).toEqual([{ commit_id: 'vc_2', paths: ['secret.env'] }]);
    expect((await vol.redaction('vrd_1')).id).toBe('vrd_1');
    const e: ConflictError = await vol.redact(['vc_live'], { reason: 'r', confirmDataLoss: true }).catch((x) => x);
    expect(e).toBeInstanceOf(ConflictError);
    expect(e.code).toBe('content_still_live');
    expect((e.body as any).holders).toEqual([{ commit_id: 'vc_3', paths: ['secret.env'] }]);
    expect(seen.slice(1)).toEqual([
      { method: 'POST', path: `/v1/volumes/${VOL.id}/redactions`, body: { commits: ['vc_2'], reason: 'r', dry_run: true } },
      { method: 'POST', path: `/v1/volumes/${VOL.id}/redactions`, body: { commits: ['vc_2'], reason: 'r', confirm_data_loss: true } },
      { method: 'GET', path: `/v1/volumes/${VOL.id}/redactions/vrd_1`, body: undefined },
      { method: 'POST', path: `/v1/volumes/${VOL.id}/redactions`, body: { commits: ['vc_live'], reason: 'r', confirm_data_loss: true } },
    ]);
  });
});

describe('volume convert', () => {
  test('convert sends to (shared or block) and dry_run only when asked; conversion reads the run and the type now; a refusal is a typed error with its code', async () => {
    const seen: Array<{ method: string; path: string; body: any }> = [];
    const RUN = { id: 'vcr_1', volume_id: VOL.id, to: 'shared', state: 'running', result: null };
    const pt = new Platinum({ token: 't', apiUrl: 'http://t', fetch: (async (url: any, init?: any) => {
      const path = new URL(String(url)).pathname;
      const body = init?.body ? JSON.parse(init.body) : undefined;
      const method = init?.method ?? 'GET';
      seen.push({ method, path, body });
      if (path === '/v1/volumes/data') return json(200, VOL);
      if (method === 'GET') return json(200, { ...RUN, state: 'done', result: 'converted', type: 'sharedfs' });
      if (body?.dry_run) return json(200, { dry_run: true, volume_id: VOL.id, to: 'shared', eligible: true, logical_bytes: 1, file_count: 1 });
      if (body?.to === 'shared' && seen.filter((s) => s.method === 'POST').length > 2) return json(409, { code: 'convert_in_progress', error: 'busy' });
      return json(202, { ...RUN, to: body?.to });
    }) as typeof fetch });
    const vol = await pt.volumes.get('data');
    expect((await vol.convert('shared', { dryRun: true })).eligible).toBe(true);
    expect((await vol.convert('shared')).state).toBe('running');
    const done = await vol.conversion();
    expect([done.state, done.result, done.type]).toEqual(['done', 'converted', 'sharedfs']);
    expect(vol.type).toBe('sharedfs');
    const e: ConflictError = await vol.convert('shared').catch((x) => x);
    expect(e).toBeInstanceOf(ConflictError);
    expect(e.code).toBe('convert_in_progress');
    expect((await vol.convert('block')).to).toBe('block');
    expect(seen.slice(1)).toEqual([
      { method: 'POST', path: `/v1/volumes/${VOL.id}/convert`, body: { to: 'shared', dry_run: true } },
      { method: 'POST', path: `/v1/volumes/${VOL.id}/convert`, body: { to: 'shared' } },
      { method: 'GET', path: `/v1/volumes/${VOL.id}/convert`, body: undefined },
      { method: 'POST', path: `/v1/volumes/${VOL.id}/convert`, body: { to: 'shared' } },
      { method: 'POST', path: `/v1/volumes/${VOL.id}/convert`, body: { to: 'block' } },
    ]);
  });
});
