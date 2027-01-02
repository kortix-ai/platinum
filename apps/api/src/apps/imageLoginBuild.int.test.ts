// The build of an image that needs a login: which host gets it, who is told the login, and that nothing keeps it.
// Over the real routes, the real claim of a host's commands and a real Postgres. The login is
// written into the app's row. Run: bun test src/apps/imageLoginBuild.int.test.ts
import { afterAll, afterEach, beforeAll, expect, setDefaultTimeout, spyOn } from 'bun:test';
import { Hono } from 'hono';
import { DB_READY, dbTest, intPg } from '../test/integration';
import { Rig } from './testRig';

setDefaultTimeout(60_000);
const pg = intPg(4);
const rig = new Rig(pg);
let other = '', hostsApi: Hono<any>, seal: typeof import('../secrets').encrypt;
let claim: typeof import('../hostCommandClaim').claimHostCommands, FENCE = '';

beforeAll(async () => {
  if (!DB_READY) return;
  await rig.up();
  Object.assign((await import('./worker')).TUNING, { pollMs: 60, drainMs: 300, healthMaxMs: 1500, leaseMs: 3000 });
  ({ encrypt: seal } = await import('../secrets'));
  ({ claimHostCommands: claim } = await import('../hostCommandClaim'));
  ({ OWN_STORE_FENCE: FENCE } = await import('../api/templates'));
  const { hostsRoute } = await import('../api/hosts');
  hostsApi = new Hono();
  hostsApi.use('*', async (c, next) => { c.set('auth', JSON.parse(c.req.header('x-as')!)); await next(); });
  hostsApi.route('/', hostsRoute);
  await can(rig.host, { ownStoreV: 1, registryLoginV: 1 });
  other = await rig.addHost();
});
afterEach(() => rig.builds.clear());
afterAll(async () => { if (DB_READY) await rig.down(); await pg.end(); });

const can = (host: string, has: Record<string, number>) => pg`UPDATE hosts SET metadata = (metadata - 'ownStoreV' - 'registryLoginV') || ${pg.json(has)} WHERE id = ${host}`;
const asHost = (host: string | null) => ({ role: 'host', hostId: host, orgId: 'org_admin', apiKeyId: 'key_rig' });
const post = async (path: string, body: unknown, as: object) => {
  const r = await hostsApi.request(path, { method: 'POST', headers: { 'content-type': 'application/json', 'x-as': JSON.stringify(as) }, body: JSON.stringify(body) });
  return { status: r.status, cache: r.headers.get('cache-control'), body: await r.json() as any };
};
const ask = (commandId: unknown, host = rig.host) => post(`/${host}/build-login`, { commandId }, asHost(host));
const login = (id: string, username: string, password: string) => pg`UPDATE apps SET source = source || ${pg.json({ username, token_enc: seal(password) })}::jsonb WHERE id = ${id}`;
const IMAGE = 'R.example.com/acme/web:1', NAME = 'r.example.com/acme/web';
const NOT_GIVEN = { status: 409, cache: 'no-store', body: { error: 'the login of the image was given to this build already, or the build has ended', code: 'not_given' } };
const NOBODY = { status: 404, cache: 'no-store', body: { error: 'no such build', code: 'not_found' } };

/** An app with a login, and its build, which goes on until it is told to end. */
async function building(password = 'pass', from?: string, image = IMAGE) {
  rig.builds.set('*', { ms: 1e9 });
  const slug = rig.slug();
  const id = from ?? (await rig.call('POST', '/', { slug, port: 8080 })).body.id as string;
  if (!from) { await pg`UPDATE apps SET source = ${pg.json({ kind: 'image', image })} WHERE id = ${id}`; await login(id, 'robot', password); }
  const d = (await rig.call('POST', `/${id}/deploy`)).body.deployment.id as string;
  const template = await rig.until('the build', async () => (await rig.release(d)).template_id as string | null);
  return { id, d, template };
}
const commandOf = async (template: string) => (await pg`SELECT id, host_id, op, status, payload, error_message FROM host_commands WHERE op LIKE 'template.build_from%' AND payload->>'templateId' = ${template} ORDER BY created_at DESC LIMIT 1`)[0] as any;
const taken = async (template: string) => { await claim(rig.host, 64); const c = await commandOf(template); expect(c.status).toBe('in_progress'); return c; };
const fails = (c: any, said: string) => post(`/${rig.host}/commands/complete`, { commandId: c.id, status: 'failed', errorMessage: said, result: { templateId: c.payload.templateId, buildLogs: said } }, asHost(rig.host));
const remove = async (id: string) => { await rig.call('DELETE', `/${id}`); await rig.settled(id, 30_000); };

/** A hint that says both ways to give a login. */
const SAY_HOW = /app's settings.*PT_APP_IMAGE_TOKEN.*pt app deploy ID --image IMAGE --image-user NAME/;

dbTest('its command says that it needs a login and never which; the host that runs it is told, once a run, and nobody else', async () => {
  const a = await building();
  const waiting = await commandOf(a.template);
  expect([waiting.host_id, waiting.payload]).toEqual([rig.host, expect.objectContaining({ store: 'own', login: true, appId: a.id, image: `${FENCE}${NAME}:1` })]);
  expect(await ask(waiting.id), 'no host has taken it').toEqual(NOBODY);

  const c = await taken(a.template);
  // Another host, with its own name and with this one's; an organization's key; no host at all.
  expect(await ask(c.id, other)).toEqual(NOBODY);
  for (const as of [asHost(other), asHost(null), { role: 'org', orgId: rig.org, apiKeyId: null }, { role: 'admin', orgId: 'org_admin', hostId: null }]) {
    expect((await post(`/${rig.host}/build-login`, { commandId: c.id }, as)).status).toBe(403);
  }
  // Another command, of this host too: a build that needs none, one that is no build of an image, one there is not.
  const others = await pg`INSERT INTO host_commands (id, host_id, op, payload, status, picked_at) VALUES
    ('cmd_plain', ${rig.host}, 'template.build_from_image', ${pg.json({ appId: a.id, image: IMAGE })}, 'in_progress', now()),
    ('cmd_text', ${rig.host}, 'template.build_from_image', ${pg.json({ appId: a.id, image: IMAGE, login: 'true' })}, 'in_progress', now()),
    ('cmd_git', ${rig.host}, 'template.build_from_git', ${pg.json({ appId: a.id, image: IMAGE, login: true })}, 'in_progress', now()) RETURNING id`;
  for (const id of [...others.map((o) => o.id), 'cmd_none', '', null, ['x'], { a: 1 }]) expect(await ask(id), String(id)).toEqual(NOBODY);
  await pg`DELETE FROM host_commands WHERE id = ANY(${others.map((o) => o.id)})`;
  expect(await post(`/${rig.host}/build-login`, { commandId: c.id, app: a.id }, asHost(rig.host)), 'more than it takes').toEqual(NOBODY);

  // Two at once: one is told.
  const both = await Promise.all([ask(c.id), ask(c.id)]);
  expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
  expect(both.find((r) => r.status === 200)).toEqual({ status: 200, cache: 'no-store', body: { repository: NAME, username: 'robot', password: 'pass' } });
  expect(await ask(c.id)).toEqual(NOT_GIVEN);
  expect(await ask(c.id, other)).toEqual(NOBODY);

  // The answer was lost: a new run asks again, and gets the password there is by then.
  await login(a.id, 'robot', 'newer');
  expect((await fails(c, 'the login of the registry could not be asked for: EOF')).body.retry).toBe(true);
  expect(await ask((await commandOf(a.template)).id), 'not taken yet').toEqual(NOBODY);
  const again = await taken(a.template);
  expect((await ask(again.id)).body.password).toBe('newer');

  // Cancelled: from then on, and once its command has ended, also if it was never told.
  const unasked = () => pg`UPDATE host_commands SET payload = payload - 'loginGiven' WHERE id = ${again.id}`;
  await rig.call('POST', `/${a.id}/deployments/${a.d}/cancel`);
  await rig.ended(a.d);
  await unasked();
  expect(await ask(again.id), 'the release was cancelled').toEqual(NOT_GIVEN);
  await rig.settled(a.id);
  await pg`UPDATE app_deployments SET status = 'building' WHERE id = ${a.d}`; // the command alone is enough
  await unasked();
  expect(await ask(again.id), 'the build has ended').toEqual(NOT_GIVEN);
  await pg`UPDATE app_deployments SET status = 'cancelled' WHERE id = ${a.d}`;
  await remove(a.id);
});

dbTest('a build that waited does not get a login that was taken away, or is for another repository by now, and the owner reads why', async () => {
  const says = `the login for ${NAME} was removed from the app`;
  for (const change of [{ kind: 'image', image: IMAGE }, { kind: 'image', image: 'evil.example.com/acme/web:1', username: 'robot', token_enc: seal('pass') }, { kind: 'image', image: IMAGE, username: 'robot' }]) {
    const a = await building();
    const c = await taken(a.template);
    await pg`UPDATE apps SET source = ${pg.json(change as any)} WHERE id = ${a.id}`;
    const r = await ask(c.id);
    expect([r.status, r.body]).toEqual([409, { error: says, code: 'login_gone' }]);
    expect((await fails(c, r.body.error)).body.retry ?? false, 'every host would hear the same').toBe(false);
    expect((await rig.ended(a.d)).error).toMatchObject({ code: 'build_failed', message: says, hint: expect.stringMatching(SAY_HOW) });
    await remove(a.id);
  }
  // A deleted app has none either.
  const a = await building(), c = await taken(a.template);
  await pg`UPDATE apps SET deleted_at = now() WHERE id = ${a.id}`;
  expect((await ask(c.id)).status).toBe(409);
  await pg`UPDATE apps SET deleted_at = NULL WHERE id = ${a.id}`;
  await remove(a.id);
  // An app that has none left is told before anything is built.
  const b = await building();
  await rig.call('POST', `/${b.id}/deployments/${b.d}/cancel`); await rig.ended(b.d);
  await pg`UPDATE apps SET source = source - 'token_enc' WHERE id = ${b.id}`;
  const none = await rig.ended((await rig.call('POST', `/${b.id}/deploy`)).body.deployment.id);
  expect([none.template_id, none.error.message]).toEqual([null, says]);
  await remove(b.id);
});

dbTest('a login that cannot be read any more: the host is told so, and the owner to save one', async () => {
  const a = await building();
  await pg`UPDATE apps SET source = jsonb_set(source, '{token_enc,c}', '"AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"') WHERE id = ${a.id}`;
  const says = `the login for ${NAME} cannot be read any more`;
  await pg`UPDATE hosts SET state = 'draining' WHERE id = ${other}`; // the last attempt would move there
  for (let run = 1; run <= 3; run++) {
    const c = await taken(a.template), r = await ask(c.id);
    expect([r.status, r.body]).toEqual([409, { error: says, code: 'login_unreadable' }]);
    expect((await fails(c, says)).body.retry ?? false).toBe(run < 3);
  }
  await pg`UPDATE hosts SET state = 'ready' WHERE id = ${other}`;
  expect((await rig.ended(a.d)).error).toMatchObject({ code: 'build_failed', message: says, hint: expect.stringMatching(SAY_HOW) });
  await remove(a.id);
});

const DIGEST = `R.example.com/acme/web@sha256:${'a'.repeat(64)}`;
/** An app that went live from `image` with a login, then from another one without, and has the first one's image no more. */
async function droppedLogin(image: string) {
  const a = await building('pass', undefined, image);
  rig.builds.set('*', { ms: 0 });
  const first = await rig.ended(a.d);
  expect([first.status, first.source]).toEqual(['live', { kind: 'image', image, username: 'robot' }]);
  const moved = await rig.call('PATCH', `/${a.id}`, { source: OTHER });
  expect((await rig.ended(moved.body.deployment?.id ?? (await rig.call('POST', `/${a.id}/deploy`)).body.deployment.id)).status).toBe('live');
  await rig.settled(a.id);
  expect((await rig.app(a.id)).source).toEqual(OTHER);
  await pg`UPDATE templates SET state = 'failed' WHERE id = ${first.template_id}`;
  const builds = async () => (await pg`SELECT count(*)::int AS n FROM templates WHERE org_id = ${rig.org}`)[0]!.n as number;
  const before = await builds();
  const back = await rig.call('POST', `/${a.id}/rollback`, { to_release: first.seq });
  return { id: a.id, back, made: async () => await builds() - before };
}
const OTHER = { kind: 'image', image: 'other.example.com/acme/web:1' };

dbTest('back to a release whose login was dropped: an image named by its digest would be built again, is not pulled without the login, and the owner reads how to give it', async () => {
  const { id, back, made } = await droppedLogin(DIGEST);
  expect((await rig.ended(back.body.deployment.id)).error).toMatchObject({ code: 'build_failed', message: `the login for ${NAME} was removed from the app`, hint: expect.stringMatching(SAY_HOW) });
  expect([await made(), (await rig.app(id)).source]).toEqual([0, { kind: 'image', image: DIGEST }]);
  await remove(id);
});

dbTest('and one named by a tag is not built again with a login either, so its owner is not told to give one', async () => {
  const { id, back, made } = await droppedLogin(IMAGE);
  expect([back.status, back.body.code]).toEqual([409, 'restore_refused']);
  expect(back.body.error).toContain('neither its VM nor its image is left');
  expect([await made(), (await rig.app(id)).source]).toEqual([0, OTHER]);
  await remove(id);
});

dbTest('only a host that can pull with a login gets it, and one that lost the ability is not chosen', async () => {
  const { buildMoveTarget, afterRefusal } = await import('../buildScheduler');
  const { pickHealthyBuildHost } = await import('../api/templates');
  const { NO_LOGIN_HOST } = await import('../buildRetry');
  const pick = async () => (await pickHealthyBuildHost('fr-par', null, { ownStore: true, login: true }))?.id ?? null;
  await can(other, { ownStoreV: 1 });
  expect(await pick()).toBe(rig.host);
  await can(other, { ownStoreV: 1, registryLoginV: 1 });
  // Its agent registers again, rolled back.
  const [{ metadata }] = await pg`SELECT metadata FROM hosts WHERE id = ${other}` as any;
  expect(metadata.registryLoginV).toBe(1);
  const r = await post('/register', { id: other, publicIp: '127.0.0.1', region: 'fr-par', zone: 'tz', cpuTotal: 100000, ramTotalMb: 100000000, diskTotalGb: 10000000, agentVersion: 'older', metadata: { ownStoreV: 1 } }, asHost(other));
  expect(r.status).toBeLessThan(300);
  expect((await pg`SELECT metadata FROM hosts WHERE id = ${other}`)[0]!.metadata).not.toHaveProperty('registryLoginV');

  const a = await building(), c = await taken(a.template);
  const build = { orgId: rig.org, name: 'x', region: 'fr-par', payload: c.payload };
  expect(await buildMoveTarget(build, rig.host)).toBeNull();
  // Refused by a host that was rolled back with the build in its queue, in the words of each older agent: with a store of
  // its own for an image but no login, with one for git and context builds only (both host-agent build_store.go), with none
  // and so in podman's of the reference.
  const { hostRefusal, isTenantBuildFault, isTerminalBuildFailure } = await import('../buildRetry');
  expect(hostRefusal(c.payload, 'this host cannot pull an image with a login')).toBe(NO_LOGIN_HOST);
  expect(hostRefusal(c.payload, 'only a git or a context build can have a store of its own (store "own")')).toBe(NO_LOGIN_HOST);
  expect(hostRefusal({ store: 'own' }, 'only a git or a context build can have a store of its own (store "own")')).toBeNull();
  expect(hostRefusal(c.payload, 'exit status 125', `Error: parsing reference "${FENCE}${NAME}:1": invalid reference format`)).toBe(NO_LOGIN_HOST);
  expect(hostRefusal({ store: 'own' }, 'exit status 125', FENCE)).toBeNull();
  expect([isTenantBuildFault(NO_LOGIN_HOST), isTerminalBuildFailure(NO_LOGIN_HOST)]).toEqual([false, false]);
  await can(other, { ownStoreV: 1, registryLoginV: 1 });
  expect(await buildMoveTarget(build, rig.host)).toBe(other);
  expect(await afterRefusal(c, rig.host, NO_LOGIN_HOST)).toEqual({ hostId: other, payload: {} });
  await can(other, {});
  // What the registry says is the owner's to mend, and the same on every host.
  await fails(c, `the registry refused the login for ${NAME}:1`);
  expect((await rig.ended(a.d)).error).toMatchObject({ message: `the registry refused the login for ${NAME}:1`, hint: expect.stringMatching(SAY_HOW) });
  const b = await building(), missing = `the registry has no image ${NAME}:1 for linux/amd64`;
  await fails(await taken(b.template), missing);
  expect((await rig.ended(b.d)).error).toMatchObject({ message: missing, hint: 'Check the repository, the tag or digest, and that there is an image for linux/amd64.' });
  const p = await building(), inside = `the registry is at a private address, which no build can reach: ${NAME}:1`;
  expect((await fails(await taken(p.template), inside)).body.retry).toBeFalsy();
  expect((await rig.ended(p.d)).error).toMatchObject({ message: inside, hint: 'Use a registry that can be reached from the internet.' });
  // Any other pull that failed: nothing more is in the log.
  const e = await building(), vague = `the image could not be pulled: ${NAME}:1`;
  while ((await fails(await taken(e.template), vague)).body.retry);
  expect((await rig.ended(e.d)).error).toMatchObject({ message: vague, hint: 'Check the image and its login, and that its registry can be reached from the internet. The build log says no more than this message.' });
  await remove(a.id); await remove(b.id); await remove(p.id); await remove(e.id);
});

dbTest('nothing keeps the password: a deploy that ran, one that failed, and all that was said and written', async () => {
  const mark = `mark${crypto.randomUUID().replaceAll('-', '')}`, basic = btoa(`robot:${mark}`);
  const said: string[] = [], spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((k) => spyOn(console, k).mockImplementation((...a: unknown[]) => { said.push(Bun.inspect(a)); }));
  try {
    const answers: unknown[] = [];
    const a = await building(mark);
    const c = await taken(a.template);
    expect((await ask(c.id)).body.password).toBe(mark);
    answers.push((await fails(c, 'the registry could not be reached: x')).body);
    const again = await taken(a.template);
    expect((await ask(again.id)).body.password).toBe(mark);
    rig.builds.set('*', { ms: 0 });
    const live = await rig.ended(a.d);
    expect(live.status).toBe('live');
    const bad = await building(mark, a.id), b = await taken(bad.template);
    expect((await ask(b.id)).body.password).toBe(mark);
    answers.push((await fails(b, `the registry refused the login for ${NAME}:1`)).body);
    expect((await rig.ended(bad.d)).status).toBe('failed');
    await rig.call('PATCH', `/${a.id}`, { runtime_env: { X: { value: 'y' } } });
    await rig.call('POST', `/${a.id}/rollback`, { to_release: live.seq });
    for (const path of ['', `/${a.id}`, `/${a.id}/deployments`, `/${a.id}/deployments/${a.d}`, `/${a.id}/deployments/${bad.d}`, `/${a.id}/deployments/${a.d}/logs`, `/${a.id}/logs`]) answers.push((await rig.call('GET', path || '/')).body);
    const { templatesRoute } = await import('../api/templates');
    const { loopback } = await import('./loopback');
    for (const t of [a.template, bad.template]) answers.push((await loopback(templatesRoute, { orgId: rig.org, role: 'org', apiKeyId: null, orgRole: 'owner', scopes: ['*'] } as any, 'GET', `/${t}`)).body);
    await (await import('../audit')).flushAudit();
    const holds = (text: string) => text.includes(mark) || text.includes(basic);
    expect(holds(JSON.stringify(answers))).toBe(false);
    expect(JSON.stringify(answers)).toContain('"has_token":true');
    expect(said.length).toBeGreaterThan(0);
    expect(holds(said.join('\n'))).toBe(false);
    // Every row of every table: events, audit, webhooks, commands, releases, templates, logs.
    const tables = await pg`SELECT schemaname AS s, tablename AS t FROM pg_tables WHERE schemaname NOT IN ('pg_catalog', 'information_schema')`;
    expect(tables.length).toBeGreaterThan(100);
    const found: string[] = [], sealed: string[] = [], { sealedText } = { sealedText: ((await rig.app(a.id)).source.token_enc.c) as string };
    for (const { s, t } of tables) {
      const [n] = await pg`SELECT count(*) FILTER (WHERE x::text LIKE ${`%${mark}%`} OR x::text LIKE ${`%${basic}%`})::int AS plain, count(*) FILTER (WHERE strpos(x::text, ${sealedText}) > 0)::int AS sealed FROM ${pg(s)}.${pg(t)} x`;
      if (n!.plain) found.push(t);
      if (n!.sealed) sealed.push(t);
    }
    expect([found, sealed]).toEqual([[], ['apps']]);
    await remove(a.id);
  } finally { for (const s of spies) s.mockRestore(); }
});

dbTest('an image whose registry wants a login that the app does not have: the owner reads that, and how to give one', async () => {
  const pulled = async (said: string, username?: string) => {
    rig.builds.set('*', { log: `Trying to pull ${NAME}:1...\n${said}\n`, fail: 'template build failed: exit status 125' });
    const id = (await rig.call('POST', '/', { slug: rig.slug(), port: 8080 })).body.id as string;
    await pg`UPDATE apps SET source = ${pg.json({ kind: 'image', image: `${NAME}:1` })} WHERE id = ${id}`;
    if (username) await login(id, username, 'pass');
    const d = (await rig.call('POST', `/${id}/deploy`)).body.deployment.id as string;
    await rig.settled(id);
    const { status, error } = await rig.release(d);
    await remove(id);
    return [status, error.message, error.hint];
  };
  const wanted = `Error: initializing source docker://${NAME}:1: reading manifest 1 in ${NAME}: authentication required`;
  for (const said of [wanted, 'Error: requested access to the resource is denied', 'Error: requesting bearer token: invalid status code from registry 401 (Unauthorized)', `Error: reading manifest 1 in ${NAME}: denied: no`]) {
    expect(await pulled(said), said).toEqual(['failed', `the registry asks for a login for ${NAME}:1`, expect.stringMatching(SAY_HOW)]);
  }
  for (const [said, username] of [['Error: connection refused'], [wanted, 'robot']] as const) {
    expect((await pulled(said, username))[1]).toBe('template build failed: exit status 125');
  }
});
