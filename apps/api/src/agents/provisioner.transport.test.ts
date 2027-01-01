// Every platform call PlatinumProvisioner makes is one its in-process
// transport serves. In the control plane `sandboxes` goes through the
// dispatcher (compat/core/dispatch.ts), which mounts the sandboxes route
// alone, and `volumes` through volumeCall, which mounts the volumes route.
// /v1/sandboxes/:id/volumes* is api/volumes.ts's sandboxVolumesRoute, which
// only the public app serves: a call there answered Hono's bare 404 in
// process, so every fork of a running session failed "save /workspace: HTTP
// 404" (the pre-prod gate's agents.session_fork, 2026-12-27), while the
// branch's own live run passed because it called a deployed API over HTTP
// (agents.live.test.ts), where the public app serves both.
import { expect, test } from 'bun:test';
import { Hono } from 'hono';
import type { AuthCtx } from '../auth';
import { sandboxesRoute } from '../api/sandboxes';
import { volumesRoute } from '../api/volumes';
import { PlatinumProvisioner, type PlatformApi } from './provisioner';

/** The routes a Hono app serves (its middleware left out), each answering 200 'served'. */
function served(route: Hono<any>): Hono {
  const app = new Hono();
  for (const r of route.routes) if (r.method !== 'ALL') app.on(r.method, r.path, (c) => c.text('served'));
  return app;
}
const viaDispatcher = served(sandboxesRoute as any);
const viaVolumeCall = served(volumesRoute as any);

/** A platform that answers only what the in-process transport would route, as Hono does for the rest. */
function inProcessShaped(answer: (kind: 'sandboxes' | 'volumes', method: string, path: string, body: unknown) => { status: number; body: any }) {
  const sent: string[] = [];
  const unserved: string[] = [];
  const call = (kind: 'sandboxes' | 'volumes', app: Hono) => async (_a: AuthCtx, method: string, path: string, body?: unknown) => {
    sent.push(`${kind} ${method} ${path}`);
    const res = await app.request(path, { method });
    if (res.status === 404) { unserved.push(`${kind} ${method} ${path}`); return { status: 404, body: '404 Not Found' }; }
    return answer(kind, method, path.split('?')[0]!, body);
  };
  const api: PlatformApi = {
    sandboxes: call('sandboxes', viaDispatcher),
    volumes: call('volumes', viaVolumeCall),
    exclusiveMounts: () => false,
    sizeLimits: () => ({ maxCpu: 8, maxRamMb: 16384, maxDiskGb: 40 }),
  };
  return { api, sent, unserved };
}

const auth = { orgId: 'org_test' } as unknown as AuthCtx;
const session = { id: 'ses_01SRC', sandboxId: 'sbx_1', imageKey: 'k', stateVolumeId: 'vol_s', workspaceVolumeId: 'vol_w' };
const mount = (v: string, state: string) => ({ id: `vm_${v}`, sandbox_id: 'sbx_1', volume_id: v, read_only: false, state });

test('the transport stand-in tells a route the dispatcher serves from one it does not', async () => {
  expect((await viaDispatcher.request('/sbx_1/stop', { method: 'POST' })).status).toBe(200);
  expect((await viaDispatcher.request('/sbx_1/volumes/%2Fworkspace/commit', { method: 'POST' })).status).toBe(404);
  expect((await viaVolumeCall.request('/vol_w/commit', { method: 'POST' })).status).toBe(200);
});

test('a fork of a running session saves both volumes through routes the in-process transport serves', async () => {
  const { api, unserved } = inProcessShaped((kind, method, path) => {
    const v = path.split('/')[1]!;
    if (kind === 'volumes' && method === 'GET' && path.endsWith('/mounts')) return { status: 200, body: { mounts: [mount(v, 'mounted')] } };
    if (kind === 'volumes' && method === 'POST' && path.endsWith('/commit')) return { status: 200, body: { commit_id: `c_${v}` } };
    return { status: 500, body: { error: `unexpected ${kind} ${method} ${path}` } };
  });
  const at = await new PlatinumProvisioner(api).commitVolumes(auth, session, '/workspace');
  expect(unserved).toEqual([]);
  expect(at).toEqual({ state: 'c_vol_s', workspace: 'c_vol_w' });
});

test('a fork of a stopped session reads the mounts through routes the in-process transport serves, and waits on them', async () => {
  let reads = 0;
  const { api, unserved } = inProcessShaped((kind, method, path) => {
    if (kind === 'volumes' && method === 'GET' && path.endsWith('/mounts')) return { status: 200, body: { mounts: [mount(path.split('/')[1]!, reads++ < 2 ? 'unmounting' : 'parked')] } };
    return { status: 500, body: { error: `unexpected ${kind} ${method} ${path}` } };
  });
  await new PlatinumProvisioner(api).untilSaved(auth, session);
  expect(unserved).toEqual([]);
  expect(reads).toBe(4);
});

test('the rest of a session\'s platform calls are routes the in-process transport serves', async () => {
  const { api, sent, unserved } = inProcessShaped((kind, method, path) => {
    if (kind === 'volumes' && method === 'POST') return { status: 201, body: { id: `vol_${path.split('/')[1] || 'new'}` } };
    if (kind === 'volumes' && method === 'GET') return { status: 200, body: { id: 'vol_x', name: 'data' } };
    if (method === 'DELETE') return { status: 204, body: null };
    if (method === 'POST') return { status: 202, body: {} };
    return { status: 200, body: { state: 'running', lines: [] } };
  });
  const p = new PlatinumProvisioner(api);
  await p.checkVolume(auth, 'data', true);
  await p.createVolumes(auth, 'ses_01ABC', async () => {});
  await p.forkVolumes(auth, session, { state: 'c1', workspace: 'c2' }, 'ses_01NEW', async () => {});
  await p.isRunning(auth, session);
  await p.sandboxLog(auth, session, 50);
  await p.stopWorker(auth, session);
  await p.destroy(auth, session);
  expect(sent.length).toBeGreaterThan(8);
  expect(unserved).toEqual([]);
});

test('bringing a session\'s worker up (built, started, already running) uses only routes the in-process transport serves', async () => {
  const health = Bun.serve({ port: 0, fetch: () => new Response('ok') });
  try {
    const url = `http://127.0.0.1:${health.port}`;
    let state = 'stopped';
    const { api, sent, unserved } = inProcessShaped((kind, method, path) => {
      if (kind !== 'sandboxes') return { status: 500, body: { error: `unexpected ${kind} ${method} ${path}` } };
      if (method === 'POST' && path === '/') return { status: 201, body: { id: 'sbx_new', state: 'running', exposed: [{ port: 7700, url, token: 't' }] } };
      if (method === 'GET') return path === '/sbx_gone' ? { status: 404, body: { code: 'not_found' } } : { status: 200, body: { id: path.slice(1), state } };
      if (method === 'POST' && path.endsWith('/start')) { state = 'running'; return { status: 200, body: { state } }; }
      if (method === 'POST' && path.endsWith('/expose')) return { status: 200, body: { url, token: 't' } };
      return { status: 500, body: { error: `unexpected ${method} ${path}` } };
    });
    const p = new PlatinumProvisioner(api);
    const input = { session: session, token: 'tok', apiUrl: 'http://cp', secrets: [], sandbox: { setup: [], cwd: '/workspace' }, mounts: [] };
    const key = p.imageKey(auth, input);
    expect((await p.ensureWorker(auth, { ...session, sandboxId: 'sbx_gone' }, input)).how).toBe('built');
    expect((await p.ensureWorker(auth, { ...session, imageKey: key }, input)).how).toBe('started');
    expect((await p.ensureWorker(auth, { ...session, imageKey: key }, input)).how).toBe('running');
    expect(sent.some((s) => s.endsWith('/start'))).toBe(true);
    expect(unserved).toEqual([]);
  } finally { health.stop(true); }
});
