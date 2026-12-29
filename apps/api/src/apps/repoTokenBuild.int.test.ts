// The repository token of a build whose host asks for it: what its command says, who is told, and that nothing keeps it.
// Over the real routes, the real claim of a host's commands and a real Postgres. Run: bun test src/apps/repoTokenBuild.int.test.ts
import { afterAll, afterEach, beforeAll, expect, setDefaultTimeout } from 'bun:test';
import { Hono } from 'hono';
import { DB_READY, dbTest, intPg } from '../test/integration';
import { Rig } from './testRig';

setDefaultTimeout(60_000);
const pg = intPg(4);
const rig = new Rig(pg);
let other = '', hostsApi: Hono<any>, seal: typeof import('../secrets').encryptJson, claim: typeof import('../hostCommandClaim').claimHostCommands;

beforeAll(async () => {
  if (!DB_READY) return;
  await rig.up();
  Object.assign((await import('./worker')).TUNING, { pollMs: 60, drainMs: 300, healthMaxMs: 1500, leaseMs: 3000 });
  ({ encryptJson: seal } = await import('../secrets'));
  ({ claimHostCommands: claim } = await import('../hostCommandClaim'));
  const { hostsRoute } = await import('../api/hosts');
  hostsApi = new Hono();
  hostsApi.use('*', async (c, next) => { c.set('auth', JSON.parse(c.req.header('x-as')!)); await next(); });
  hostsApi.route('/', hostsRoute);
  other = await rig.addHost();
  rig.full.add(other); // the builds are rig.host's
  await pg`UPDATE hosts SET state = 'draining' WHERE id = ${other}`;
});
afterEach(() => rig.builds.clear());
afterAll(async () => { if (DB_READY) { await pg`DELETE FROM git_connections WHERE org_id = ${rig.org}`; await rig.down(); } await pg.end(); });

const asks = (host: string, yes: boolean) => pg`UPDATE hosts SET metadata = (metadata - 'repoTokenV') || ${pg.json(yes ? { repoTokenV: 1 } : {})} WHERE id = ${host}`;
const asHost = (host: string) => ({ role: 'host', hostId: host, orgId: 'org_admin', apiKeyId: 'key_rig' });
const post = async (path: string, body: unknown, as: object) => {
  const r = await hostsApi.request(path, { method: 'POST', headers: { 'content-type': 'application/json', 'x-as': JSON.stringify(as) }, body: JSON.stringify(body) });
  return { status: r.status, cache: r.headers.get('cache-control'), body: await r.json() as any };
};
const ask = (commandId: unknown, host = rig.host) => post(`/${host}/build-login`, { commandId }, asHost(host));
const NOBODY = { status: 404, cache: 'no-store', body: { error: 'no such build', code: 'not_found' } };

/** An app of a private repository, and its build, which goes on until it is told to end. */
async function building(pat: string) {
  rig.builds.set('*', { log: `phase one\nusing ${pat}\n`, ms: 3_600_000 });
  const id = `gc_${rig.org}`;
  await pg`INSERT INTO git_connections (id, org_id, provider, kind, token_enc) VALUES (${id}, ${rig.org}, 'github', 'pat', ${pg.json(seal({ pat }) as any)}) ON CONFLICT (id) DO UPDATE SET token_enc = excluded.token_enc`;
  const a = await rig.create('unused', rig.slug(), { source: { kind: 'git', repo: 'https://github.com/acme', ref: 'a'.repeat(40), connection_id: id } });
  const template = await rig.until('the build', async () => (await rig.release(a.d)).template_id as string | null);
  return { id: a.id, d: a.d, template };
}
const commandsOf = async (template: string) => [...await pg`SELECT id, host_id, op, status, payload, error_message FROM host_commands WHERE op = 'template.build_from_git' AND payload->>'templateId' = ${template} ORDER BY created_at DESC`] as any[];
const taken = async (template: string) => { await claim(rig.host, 64); const [c] = await commandsOf(template); expect(c.status).toBe('in_progress'); return c; };
const complete = (c: any, said: string) => post(`/${rig.host}/commands/complete`, { commandId: c.id, status: 'failed', errorMessage: said, result: { templateId: c.payload.templateId, buildLogs: said } }, asHost(rig.host));
const remove = async (id: string) => { await rig.call('DELETE', `/${id}`); await rig.settled(id, 30_000); };

dbTest('the host that runs the build is told the token, once a run, and nobody else; no row says it', async () => {
  await asks(rig.host, true);
  const pat = `pat-${crypto.randomUUID()}`, a = await building(pat);
  const [waiting] = await commandsOf(a.template);
  expect(waiting.payload).toMatchObject({ token: '', tokenSealed: { n: expect.any(String), c: expect.any(String) } });
  expect(JSON.stringify(waiting.payload)).not.toContain(pat);

  const c = await taken(a.template);
  expect(await ask(c.id, other)).toEqual(NOBODY);
  expect((await post(`/${rig.host}/build-login`, { commandId: c.id }, asHost(other))).status).toBe(403);
  for (const id of ['cmd_none', '', null, ['x']]) expect(await ask(id), String(id)).toEqual(NOBODY);
  const both = await Promise.all([ask(c.id), ask(c.id)]);
  expect(both.map((r) => r.status).sort()).toEqual([200, 404]);
  expect(both.find((r) => r.status === 200)).toEqual({ status: 200, cache: 'no-store', body: { token: pat } });

  // Its answer was lost: a new run asks again. What the host said of it is masked, on the way too.
  expect((await complete(c, `connection reset by peer ${pat}`)).body.retry).toBe(true);
  const again = await taken(a.template);
  expect([again.id === c.id, (await ask(again.id)).body]).toEqual([false, { token: pat }]);
  const events = await rig.until('its event', async () => { const e = await pg`SELECT message, context FROM host_events WHERE host_id = ${rig.host} AND context::text LIKE ${`%${c.id}%`}`; return e.length > 0 && [...e]; });
  expect(JSON.stringify(events)).not.toContain(pat);

  // Cancelled: not told any more, the output is masked, and the command keeps nothing of it.
  await rig.call('POST', `/${a.id}/deployments/${a.d}/cancel`);
  await rig.settled(a.id);
  await pg`UPDATE host_commands SET payload = payload - 'tokenGiven' WHERE id = ${again.id}`;
  expect(await ask(again.id)).toEqual(NOBODY);
  expect((await pg`SELECT build_logs FROM templates WHERE id = ${a.template}`)[0]!.build_logs).toStartWith('phase one\nusing [REDACTED]\n');
  for (const k of await commandsOf(a.template)) { expect(k.payload).not.toHaveProperty('tokenSealed'); expect(JSON.stringify(k)).not.toContain(pat); }
  await remove(a.id);
});

dbTest('a host that does not ask gets the token with the command, and no build that would be asked for', async () => {
  const { buildMoveTarget } = await import('../buildScheduler');
  await asks(rig.host, false);
  const pat = `pat-${crypto.randomUUID()}`, a = await building(pat), c = await taken(a.template);
  expect([c.payload.token, 'tokenSealed' in c.payload]).toEqual([pat, false]);
  expect(await ask(c.id)).toEqual(NOBODY);
  await remove(a.id);

  await asks(rig.host, true);
  const b = await building(pat), [waits] = await commandsOf(b.template);
  const build = { orgId: rig.org, name: 'x', region: 'fr-par', payload: waits.payload };
  expect(await buildMoveTarget(build, rig.host)).toBeNull();
  rig.full.delete(other);
  await pg`UPDATE hosts SET state = 'ready' WHERE id = ${other}`;
  expect(await buildMoveTarget(build, rig.host), 'it does not ask').toBeNull();
  await asks(other, true);
  expect(await buildMoveTarget(build, rig.host)).toBe(other);
  // Its agent registers again, rolled back.
  const r = await post('/register', { id: other, publicIp: '127.0.0.1', region: 'fr-par', zone: 'tz', cpuTotal: 100000, ramTotalMb: 100000000, diskTotalGb: 10000000, agentVersion: 'older', metadata: {} }, asHost(other));
  expect(r.status).toBeLessThan(300);
  expect((await pg`SELECT metadata FROM hosts WHERE id = ${other}`)[0]!.metadata).not.toHaveProperty('repoTokenV');
  expect(await buildMoveTarget(build, rig.host)).toBeNull();
  await remove(b.id);
});
