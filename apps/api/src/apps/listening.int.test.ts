// A release whose app listens on another port than it is set to, over the real routes and a real Postgres (apps/testRig.ts
// says what stands in for a host and a guest). What a VM's table says: listening.test.ts.
// Run: bun test src/apps/listening.int.test.ts
import { afterAll, beforeAll, expect, setDefaultTimeout } from 'bun:test';
import { DB_READY, dbTest, intPg } from '../test/integration';
import type { Listening } from './listening';
import { Rig } from './testRig';

setDefaultTimeout(60_000);
const pg = intPg(4);
const rig = new Rig(pg);
let on: Listening | null = null, looks = 0;

beforeAll(async () => {
  if (!DB_READY) return;
  await rig.up();
  const worker = await import('./worker');
  Object.assign(worker.TUNING, { pollMs: 60, drainMs: 300, healthMaxMs: 600, leaseMs: 3000, portsLookMs: 400 });
  worker.__setAppsPlatformForTests({ listening: async () => { looks++; return on; }, appLog: async () => 'nginx: ready\n' });
});
afterAll(async () => { if (DB_READY) await rig.down(); await pg.end(); });

const deployed = async (app: string) => (await rig.call('GET', `/${app}/deployments`)).body[0];

dbTest('says which port the app listens on, and set to that one it goes live', async () => {
  rig.answers.set('elsewhere', { down: true });
  on = { open: [80], local: [9229] };
  const a = await rig.create('web:elsewhere', 'elsewhere');
  await rig.ended(a.d);
  const d = await deployed(a.id);
  expect([d.status, d.errorMessage]).toEqual(['failed', 'the app listens on port 80, but it is set to 8080']);
  expect(d.error).toEqual({ code: 'health_failed', step: 'health', message: 'the app listens on port 80, but it is set to 8080', hint: "Set the app's port to 80, or have the app listen on the port that PORT names.", listens_on: 80 });
  expect((await pg`SELECT app_log FROM app_deployment_logs WHERE deployment_id = ${a.d}`)[0]?.app_log).toContain('nginx: ready');
  rig.answers.delete('elsewhere');
  const r = await rig.call('PATCH', `/${a.id}`, { port: d.error.listens_on });
  expect((await rig.ended(r.body.deployment.id)).status).toBe('live');
});

dbTest('guesses nothing: when several ports could be it, when the VM does not say, or when the app answers', async () => {
  rig.answers.set('unsure', { down: true });
  rig.answers.set('broken', { status: 500 });
  const said = "the app's / on port 8080 did not answer";
  for (const [table, release, message] of [[{ open: [80, 443], local: [] }, 'unsure', said], [null, 'unsure', said], [{ open: [80], local: [] }, 'broken', "the app's / on port 8080 answered 500"]] as const) {
    on = table && { open: [...table.open], local: [] };
    const a = await rig.create(`web:${release}`, release);
    await rig.ended(a.d);
    const { error } = await deployed(a.id);
    expect([error.code, error.message.startsWith(message), 'listens_on' in error]).toEqual(['health_failed', true, false]);
  }
});

dbTest('names the right main port of an app that has a second one open, and never that one', async () => {
  // The API takes no ports yet, so the test writes them.
  const failed = async (open: number[]) => {
    on = { open, local: [] };
    const slug = rig.slug(), { id } = (await rig.call('POST', '/', { slug, port: 8080, runtime_env: { RELEASE: { value: slug } } })).body;
    await pg`UPDATE apps SET ports = ${pg.json({ admin: 9000 })} WHERE id = ${id}`;
    rig.answers.set(slug, { down: true });
    await rig.ended(await rig.deploy(id, `web:${slug}`));
    return (await deployed(id)).error;
  };
  expect(await failed([80, 9000])).toMatchObject({ code: 'health_failed', message: 'the app listens on port 80, but it is set to 8080', listens_on: 80 });
  expect(await failed([9000])).not.toHaveProperty('listens_on');
});

dbTest('says in the log of a live release, once, that nothing listens on its other port, and never fails it', async () => {
  // The API takes no ports yet, so the test writes them.
  const live = async (ports: Record<string, number> | null, table: Listening | null) => {
    on = table; looks = 0;
    const slug = rig.slug(), { id } = (await rig.call('POST', '/', { slug, port: 8080 })).body;
    await pg`UPDATE apps SET ports = ${ports && pg.json(ports)} WHERE id = ${id}`;
    const d = await rig.deploy(id, `web:${slug}`);
    expect((await rig.ended(d)).status).toBe('live');
    // Looked at once and not again: nothing is due.
    await rig.until('the look at its ports', async () => (await rig.release(d)).run_at === null);
    const said = ((await rig.call('GET', `/${id}/deployments/${d}/logs`)).body.text as string).match(/\[ports\].*/g);
    const { status, error } = await deployed(id);
    return { said, looks, status, error };
  };
  const still = { status: 'live', error: null };
  const closed = '[ports] Nothing listened on port 9000 (admin) when the release had gone live. Have the app listen on it, or change the port.';
  expect(await live({ admin: 9000 }, { open: [8080], local: [] })).toEqual({ said: [closed], looks: 1, ...still });
  expect(await live({ admin: 9000 }, { open: [8080, 9000], local: [] })).toEqual({ said: null, looks: 1, ...still });
  expect(await live({ admin: 9000 }, null)).toEqual({ said: null, looks: 1, ...still });
  expect(await live(null, { open: [8080], local: [] })).toEqual({ said: null, looks: 0, ...still });
});
