// That a release is what the very next visit gets, the moment it goes live.
// A file of its own: builds are paced per org, and deploy.int.test.ts uses up
// its org's. Run: bun test src/apps/routeNow.int.test.ts
import { afterAll, beforeAll, expect, setDefaultTimeout } from 'bun:test';
import { DB_READY, dbTest, intPg } from '../test/integration';
import { Rig } from './testRig';

setDefaultTimeout(60_000);
const pg = intPg(4);
const rig = new Rig(pg);

beforeAll(async () => {
  if (!DB_READY) return;
  await rig.up();
  const worker = await import('./worker');
  Object.assign(worker.TUNING, { pollMs: 60, drainMs: 1500, healthMaxMs: 1500, leaseMs: 3000 });
  worker.__setAppsPauseForTests(stand);
});
afterAll(async () => { if (DB_READY) await rig.down(); await pg.end(); });

/** The releases whose worker went on from the write that made them, or another of their VMs, serve. */
const serves = new Set<string>();
/** It stands still there for longer than a visit takes, so that nothing it does later hides a route that this write left behind. */
const stand = async (at: string, d: { id: string }) => { if (at === 'switch:done' || at === 'vm:serves') { serves.add(d.id); await Bun.sleep(100); } };
/**
 * The release, the moment it went live. The database shows that a little earlier than its worker, here, goes on from the
 * write. Not ?wait_for_state: that looks once a second, which is as long as a route is kept.
 */
async function live(id: string): Promise<any> {
  for (;;) {
    const d = await rig.release(id);
    if (d.status === 'live' && serves.has(id)) return d;
    expect(d.status).not.toBe('failed');
    await Bun.sleep(2);
  }
}
/** `work`, while a visitor never stops asking. */
async function visited<T>(slug: string, work: () => Promise<T>): Promise<T> {
  let asking = true;
  const visitor = (async () => { while (asking) { await rig.visit(slug); await Bun.sleep(5); } })();
  try { return await work(); } finally { asking = false; await visitor; }
}

dbTest('the first release is what the next visit gets, also by who found no app there a moment ago', async () => {
  const slug = rig.slug();
  await visited(slug, async () => {
    expect((await rig.visit(slug)).body).toContain('no-such-app');
    const made = await rig.call('POST', '/', { slug, port: 8080, source: { kind: 'image', image: 'web:1' } });
    const d = await live(made.body.deployment.id);
    expect((await rig.visit(slug)).body).toBe(`sandbox ${d.sandbox_id}`);
  });
});

dbTest('a rollback is what the next visit gets, the moment it is live', async () => {
  const a = await rig.create('web:1', 'v1');
  await rig.ended(a.d);
  const v2 = await rig.ended((await rig.call('POST', `/${a.id}/deploy`, { source: { kind: 'image', image: 'web:2' } })).body.deployment.id);
  await visited(a.slug, async () => {
    expect((await rig.visit(a.slug)).body).toBe(`sandbox ${v2.sandbox_id}`);
    const back = await live((await rig.call('POST', `/${a.id}/rollback`, { to_release: 1 })).body.deployment.id);
    expect((await rig.visit(a.slug)).body).toBe(`sandbox ${back.sandbox_id}`);
  });
});

dbTest('visitors who ask while the switch is being written do not keep the release before it', async () => {
  const { __setAppsPauseForTests: pauseAt } = await import('./worker');
  const a = await rig.create('web:1', 'v1');
  const v1 = await rig.ended(a.d);
  await visited(a.slug, async () => {
    // The URL has moved, and nobody else can see it yet.
    let seen = 0;
    pauseAt(async (at, d) => {
      if (at === 'switch:moved') { await Bun.sleep(200); if ((await rig.visit(a.slug)).body === `sandbox ${v1.sandbox_id}`) seen++; }
      await stand(at, d);
    });
    try {
      const v2 = await live((await rig.call('POST', `/${a.id}/deploy`, { source: { kind: 'image', image: 'web:2' } })).body.deployment.id);
      expect((await rig.visit(a.slug)).body).toBe(`sandbox ${v2.sandbox_id}`);
      expect(seen).toBe(1);
    } finally { pauseAt(stand); }
  });
});

dbTest('a custom domain shows its app\'s first release, the next one and a rollback, each the moment it is live', async () => {
  const { proxySandboxRequest } = await import('../sandboxProxy');
  const host = `www-${rig.slug()}.example.com`;
  const visit = async () => { const r = await proxySandboxRequest(new Request(`http://${host}/`, { headers: { host } })); return { status: r.status, body: await r.text() }; };
  const slug = rig.slug();
  const made = await rig.call('POST', '/', { slug, port: 8080, source: { kind: 'image', image: 'web:1' } });
  const id = made.body.id as string;
  await pg`INSERT INTO app_custom_domains (id, app_id, org_id, hostname, verification_token, status, verified_at)
           VALUES (${`dom_${slug}`}, ${id}, ${rig.org}, ${host}, 'token', 'verified', now())`;
  // Several visitors, so that a lookup is running at every moment a release may go live.
  let asking = true;
  const visitors = [0, 1, 2].map(async () => { while (asking) { await visit(); await Bun.sleep(3); } });
  try {
    expect((await visit()).status).toBe(404); // verified, and nothing is live yet
    const v1 = await live(made.body.deployment.id);
    expect(await visit()).toEqual({ status: 200, body: `sandbox ${v1.sandbox_id}` });
    const v2 = await live((await rig.call('POST', `/${id}/deploy`, { source: { kind: 'image', image: 'web:2' } })).body.deployment.id);
    expect(await visit()).toEqual({ status: 200, body: `sandbox ${v2.sandbox_id}` });
    const back = await live((await rig.call('POST', `/${id}/rollback`, { to_release: 1 })).body.deployment.id);
    expect(await visit()).toEqual({ status: 200, body: `sandbox ${back.sandbox_id}` });
  } finally { asking = false; await Promise.all(visitors); }
});

dbTest('an app whose VM is gone says that it will be back, by both its addresses and to a WebSocket; a sandbox\'s own URL answers as before', async () => {
  const { proxySandboxRequest } = await import('../sandboxProxy'), { appHost } = await import('../appDomain');
  const { serveAppSockets } = await import('./testRig');
  const a = await rig.create('web:1', 'v1');
  const { sandbox_id: vm } = await rig.ended(a.d);
  const own = `www-${rig.slug()}.example.com`;
  await pg`INSERT INTO app_custom_domains (id, app_id, org_id, hostname, verification_token, status, verified_at)
           VALUES (${`dom_${own}`}, ${a.id}, ${rig.org}, ${own}, 'token', 'verified', now())`;
  // Its own preview URL, opened as for any sandbox.
  await pg`UPDATE sandboxes SET exposed_ports = ${pg.json([8080])}, metadata = metadata || ${pg.json({ exposures: { '8080': { public: true, has_token: false } } })} WHERE id = ${vm}`;
  expect(await rig.preview(vm)).toEqual({ status: 200, body: `sandbox ${vm}` });
  const get = (host: string, init: RequestInit = {}) => proxySandboxRequest(new Request(`http://${host}/`, { ...init, headers: { host } }));
  const cp = await serveAppSockets();
  const upgrade = () => fetch(`http://127.0.0.1:${cp.port}/?slug=${a.slug}`, { headers: { connection: 'upgrade', upgrade: 'websocket', 'sec-websocket-version': '13', 'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==' } });
  try {
    for (const says of ['auto-resume-disabled', 'not-running', 'no-such-sandbox', 'upstream-unreachable']) {
      rig.edgeSays.set(vm, says);
      const down = says === 'upstream-unreachable';
      for (const ask of [() => get(appHost(a.slug)), () => get(own), () => get(appHost(a.slug), { method: 'POST', body: 'x' }), ...(down ? [] : [upgrade])]) {
        const r = await ask(), text = await r.text();
        expect([says, r.status, r.headers.get('retry-after')]).toEqual([says, 503, '5']);
        expect(text).toContain('This app is not available right now');
      }
      expect((await rig.preview(vm)).status).toBe(down ? 502 : 404);
    }
    // One that took the visit and broke off may have acted on it: that is the app's failure, and is told as one.
    rig.edgeSays.set(vm, 'upstream-closed-before-headers');
    expect((await get(appHost(a.slug))).status).toBe(502);
    // What the app itself says is the app's.
    rig.edgeSays.clear();
    rig.answers.set('*', { status: 404 });
    const its = await get(appHost(a.slug));
    expect([its.status, its.headers.get('retry-after'), await its.text()]).toEqual([404, null, `sandbox ${vm}`]);
  } finally { rig.edgeSays.clear(); rig.answers.clear(); await cp.stop(true); }
});

dbTest('an app that lost its VMs says that it will be back, and is, for the very next visit once another serves', async () => {
  const { proxySandboxRequest } = await import('../sandboxProxy'), { appHost } = await import('../appDomain');
  const { serveAppSockets } = await import('./testRig'), { monitorPass } = await import('./monitor');
  const get = (host: string, init: RequestInit = {}) => proxySandboxRequest(new Request(`http://${host}/`, { ...init, headers: { host } }));
  const cp = await serveAppSockets();
  try {
    for (const replicas of [1, 2]) {
      const a = await rig.create('web:1', 'v1', { replicas });
      await rig.ended(a.d);
      const own = `www-${a.slug}.example.com`;
      await pg`INSERT INTO app_custom_domains (id, app_id, org_id, hostname, verification_token, status, verified_at)
               VALUES (${`dom_${own}`}, ${a.id}, ${rig.org}, ${own}, 'token', 'verified', now())`;
      const serving = async (): Promise<string[]> => (await pg`SELECT v.sandbox_id AS id FROM app_vms v JOIN apps p ON p.id = v.app_id AND p.current_deployment_id = v.deployment_id
        WHERE v.app_id = ${a.id} AND v.state = 'serving' AND v.sandbox_id IS NOT NULL`).map((v) => v.id);
      const lost = await serving();
      expect([lost.length, (await get(own)).status]).toEqual([replicas, 200]);
      for (const vm of lost) expect((await rig.sandbox('DELETE', `/${vm}`)).status).toBe(200);
      await visited(a.slug, async () => {
        const upgrade = fetch(`http://127.0.0.1:${cp.port}/?slug=${a.slug}`, { headers: { connection: 'upgrade', upgrade: 'websocket', 'sec-websocket-version': '13', 'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==' } });
        for (const r of await Promise.all([get(appHost(a.slug)), get(own), get(appHost(a.slug), { method: 'POST', body: 'x' }), upgrade])) {
          expect([replicas, r.status, r.headers.get('retry-after')]).toEqual([replicas, 503, '5']);
          expect(await r.text()).toContain('This app is not available right now');
        }
        serves.clear();
        await monitorPass();
        for (;;) {
          const [vm] = (await serving()).filter((id) => !lost.includes(id)), app = await rig.app(a.id);
          if (vm && serves.has(app.current_deployment_id) && (replicas > 1 || app.current_sandbox_id === vm)) break;
          await Bun.sleep(2);
        }
        for (const host of [appHost(a.slug), own]) expect([replicas, host, (await get(host)).status]).toEqual([replicas, host, 200]);
      });
      await rig.call('DELETE', `/${a.id}`);
      await rig.settled(a.id);
    }
  } finally { await cp.stop(true); }
});

dbTest('only an app that should serve says so, and only to whom it is open; for every other the answer is as before', async () => {
  const { APP_TOKEN_HEADER } = await import('./access');
  const says = async (slug: string, headers = {}) => {
    const r = await rig.request(slug, '/', { headers });
    return [r.status, (await r.text()).match(/([a-z-]+)<\/p>\s*<\/body>/)?.[1]];
  };
  const later = () => Bun.sleep(1100); // a route is kept for a second
  expect(await says(rig.slug())).toEqual([404, 'no-such-app']);
  const never = rig.slug();
  expect((await rig.call('POST', '/', { slug: never, port: 8080 })).status).toBe(201);
  expect(await says(never)).toEqual([404, 'no-such-app']);

  const a = await rig.create('web:1', 'v1', { access_mode: 'token', access_secret: 's3cr3t-token' }), letIn = { [APP_TOKEN_HEADER]: 's3cr3t-token' };
  const { sandbox_id: vm } = await rig.ended(a.d);
  expect((await rig.sandbox('DELETE', `/${vm}`)).status).toBe(200);
  expect([(await says(a.slug))[0], await says(a.slug, letIn)]).toEqual([401, [503, 'no-such-sandbox']]);
  await pg`INSERT INTO org_tombstones (org_id, name, reason) VALUES (${rig.org}, 'gone', 'test')`;
  await later();
  expect(await says(a.slug, letIn)).toEqual([404, 'no-such-app']);
  await pg`DELETE FROM org_tombstones WHERE org_id = ${rig.org}`;
  await later();
  expect(await says(a.slug, letIn)).toEqual([503, 'no-such-sandbox']);
  await rig.call('POST', `/${a.id}/stop`);
  expect(await says(a.slug, letIn)).toEqual([404, 'no-such-app']);
  await rig.call('DELETE', `/${a.id}`);
  expect(await says(a.slug, letIn)).toEqual([404, 'no-such-app']);
});
