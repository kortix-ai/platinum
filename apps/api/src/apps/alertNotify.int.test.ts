// Who is mailed about an app's alert, when, and how often: over a real Postgres,
// with a mail sender that only writes down what it was given.
// Run: bun test src/apps/alertNotify.int.test.ts
import { afterAll, beforeAll, beforeEach, expect, setDefaultTimeout } from 'bun:test';
import { DB_READY, dbTest, intPg } from '../test/integration';
import { Rig } from './testRig';

process.env.PT_WEBHOOK_ALLOW_PRIVATE = '1'; // read as the emitter is loaded: the receiver is on this machine

setDefaultTimeout(60_000);
const pg = intPg(4);
const rig = new Rig(pg);
let notify: typeof import('./alertNotify');
const S = 1000, MIN = 60 * S, HOUR = 60 * MIN;
const t0 = Date.now(), at = (ms: number) => new Date(t0 + ms);

type Mail = { to: string; subject: string; text?: string; idempotencyKey?: string; provider?: string };
let mails: Mail[] = [], refuses = new Set<string>(), enabled = true, slow = 0, says: (m: Mail) => unknown = () => null;
const sender = { enabled: () => enabled, send: async (m: Mail) => { await Bun.sleep(slow); const said = await says(m); if (said) return said; if (refuses.has(m.to)) return { sent: false, status: 500 }; mails.push(m); return { sent: true }; } };
const got = () => { const m = mails.map((x) => `${x.to.split('-')[0]}: ${x.subject}`).sort(); mails = []; return m; };

let n = 0;
const app = async (name: string) => {
  const id = (await rig.call('POST', '', { slug: `an-${process.pid}-${++n}`, port: 80 })).body.id as string;
  await pg`UPDATE apps SET name = ${name} WHERE id = ${id}`;
  return id;
};
/** An alert as the evaluator writes it (apps/alerts.ts fire, over). */
const fire = async (appId: string, kind: string, ms: number, more: { mails?: number } = {}) => {
  const id = `ale_t${process.pid}_${++n}`;
  await pg`INSERT INTO app_alert_events (id, app_id, org_id, kind, ref, ref_seq, detail, fired_at, notify_at, mailed_at, mails)
    VALUES (${id}, ${appId}, ${rig.org}, ${kind}, ${kind === 'deploy_failed' ? `dpl_${id}` : null}, ${kind === 'deploy_failed' ? n : null}, '/ answered 500', ${at(ms)}, ${more.mails ? null : at(ms)}, ${more.mails ? at(ms) : null}, ${more.mails ?? 0})`;
  return id;
};
const over = (id: string, ms: number, as = 'recovered') => pg`UPDATE app_alert_events SET resolved_at = ${at(ms)}, resolution = ${as}, notify_at = ${at(ms)} WHERE id = ${id}`;
const row = async (id: string) => (await pg`SELECT * FROM app_alert_events WHERE id = ${id}`)[0]!;
const why = async (id: string) => (await row(id)).notices.email?.fired?.skipped;
const pass = (ms: number) => notify.notifyPass(at(ms));

beforeAll(async () => {
  if (DB_READY) await rig.up();
  notify = await import('./alertNotify');
  if (!DB_READY) return;
  for (const role of ['owner', 'admin', 'member']) {
    const id = `usr_${role}_${process.pid}_${t0}`;
    await pg`INSERT INTO bauth_user (id, email) VALUES (${id}, ${`${role}-${process.pid}-${t0}@example.test`})`;
    await pg`INSERT INTO bauth_member (id, organization_id, user_id, role) VALUES (${id}, ${rig.org}, ${id}, ${role})`;
  }
});
beforeEach(async () => {
  notify.__setMailForTests(sender as any);
  mails = []; refuses = new Set(); enabled = true; slow = 0; says = () => null;
  if (!DB_READY) return;
  await pg`DELETE FROM app_alert_events WHERE org_id = ${rig.org}`;
  await pg`UPDATE apps SET deleted_at = now() WHERE org_id = ${rig.org} AND deleted_at IS NULL`; // an organization has 20 at most here
});
/** What a webhook of this organization received. */
let calls: any[] = [], answers = 204;
const receiver = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: async (r) => { calls.push({ hook: new URL(r.url).pathname, ...await r.json() as any }); return new Response(null, { status: answers }); } });
const hook = async (name: string, events: string[]) => {
  const id = `wh_an_${name}_${process.pid}_${t0}`;
  await pg`INSERT INTO webhooks (id, org_id, url, secret, events) VALUES (${id}, ${rig.org}, ${`http://127.0.0.1:${receiver.port}/${name}`}, 's', ${pg.json(events)})`;
  (await import('../webhookEmitter')).invalidateWebhookSubs(rig.org);
  return id;
};
afterAll(async () => { await receiver.stop(true); notify.__setMailForTests(null); if (DB_READY) { await pg`DELETE FROM webhooks WHERE org_id = ${rig.org}`; await rig.down(); await pg`DELETE FROM bauth_user WHERE id LIKE ${`usr_%_${process.pid}_${t0}`}`; } await pg.end(); });

dbTest('an outage: its owner and admin have one mail each, two processes or not, and one more when it is over', async () => {
  const a = await app('web'), e = await fire(a, 'app_down', 0);
  const again = './alertNotify?another-process', other: typeof notify = await import(again);
  other.__setMailForTests(sender as any);
  slow = 100;
  await Promise.all([notify, other].map((m) => m.notifyPass(at(0))));
  await pass(MIN);
  expect(mails.map((m) => m.idempotencyKey)).toEqual([...new Set(mails.map((m) => m.idempotencyKey))]);
  expect(mails[0]!.text).toContain('What we saw: / answered 500');
  expect(got()).toEqual(['admin: web is down', 'owner: web is down']);

  await over(e, 5 * MIN);
  await pass(5 * MIN); await pass(29 * MIN);
  expect(got()).toEqual([]);
  await pass(30 * MIN); await pass(90 * MIN);
  expect(got()).toEqual(['admin: web is up again', 'owner: web is up again']);
  const [seen] = (await rig.call('GET', `/${a}/alerts`)).body.events;
  expect(seen.notices.filter((x: any) => x.channel === 'email')).toMatchObject([{ channel: 'email', of: 'fired', to: 2, sent: 2, skipped: null }, { channel: 'email', of: 'resolved', to: 2, sent: 2, skipped: null }]);
  expect((await row(e)).notify_at).toBeNull();
});

dbTest('a mail that is refused is tried again, for that person alone and with the same key, and given up on after a day', async () => {
  const e = await fire(await app('web'), 'app_down', 0);
  const owner = `owner-${process.pid}-${t0}@example.test`;
  refuses.add(owner);
  await pass(0);
  expect(got()).toEqual(['admin: web is down']);
  await pass(30 * S); // not yet
  await pass(2 * MIN); await pass(10 * MIN);
  expect(got()).toEqual([]);
  refuses.clear();
  await pass(2 * HOUR);
  expect(got()).toEqual(['owner: web is down']);
  expect((await row(e)).mails).toBe(2);

  const late = await fire(await app('other'), 'app_down', 0);
  refuses.add(owner);
  await pass(3 * HOUR); await pass(25 * HOUR);
  refuses.clear();
  await pass(40 * HOUR);
  expect(got()).toEqual(['admin: other is down']);
  expect([await why(late), (await row(late)).notify_at]).toEqual(['late', null]);
});

const person = (role: string) => `usr_${role}_${process.pid}_${t0}`;

dbTest('who is no admin any more as their mail is due gets none, and neither does anybody once it is switched off', async () => {
  const a = await app('web'), e = await fire(a, 'app_down', 0);
  says = async (m) => { if (m.to.startsWith('owner')) await pg`UPDATE bauth_member SET role = 'member' WHERE id = ${person('admin')}`; return null; };
  try { await pass(0); } finally { await pg`UPDATE bauth_member SET role = 'admin' WHERE id = ${person('admin')}`; }
  expect(got()).toEqual(['owner: web is down']);
  expect((await row(e)).notices.email.fired).toMatchObject({ to: [person('owner')], sent: [person('owner')] });

  const b = await app('hushed'), f = await fire(b, 'app_down', 0);
  says = async () => { await rig.call('PUT', `/${b}/alerts/app_down`, { email: false }); return null; };
  await pass(MIN); await pass(10 * MIN);
  expect(got()).toEqual(['owner: hushed is down']);
  expect((await row(f)).notify_at).toBeNull();
});

dbTest('it is asked right before each mail whether the alert goes on and whether this one still holds it', async () => {
  const a = await app('web'), e = await fire(a, 'app_down', 0);
  says = async (m) => { if (m.to.startsWith('owner')) await over(e, S); return null; };
  await pass(0);
  expect(got()).toEqual(['owner: web is down']);
  says = () => null;
  await pass(31 * MIN);
  expect(got()).toEqual(['owner: web is up again']);

  // Another control plane took it over while the first mail was under way: the rest is its to send.
  const f = await fire(await app('taken'), 'app_down', 0);
  says = async (m) => { if (m.to.startsWith('owner')) await pg`UPDATE app_alert_events SET lease_until = now() + interval '1 minute' WHERE id = ${f}`; return null; };
  await pass(0);
  expect(got()).toEqual(['owner: taken is down']);
  // Little of its time is left: not enough for one more slow answer.
  const g = await fire(await app('slow'), 'app_down', 0);
  says = () => null;
  const lease = notify.NOTIFY.leaseMs;
  notify.NOTIFY.leaseMs = 20 * S;
  try { await pass(0); } finally { notify.NOTIFY.leaseMs = lease; }
  expect(got()).toEqual([]);
  expect((await row(g)).notices.email.fired).toMatchObject({ sent: [] });
});

dbTest('what cannot be told is given up on after a day, whoever or whatever cannot be read', async () => {
  const e = await fire(await app('web'), 'app_down', 0), odd = await fire(await app('odd'), 'too_many_hats', 0);
  await pg`ALTER TABLE bauth_member RENAME TO bauth_member_away`;
  try {
    await pass(0); await pass(23 * HOUR);
    expect((await row(e)).notify_at).not.toBeNull();
    await pass(25 * HOUR);
  } finally { await pg`ALTER TABLE bauth_member_away RENAME TO bauth_member`; }
  expect([await why(e), (await row(e)).notify_at, (await row(odd)).notify_at]).toEqual(['late', null, null]);
  expect(got()).toEqual([]);
});

dbTest('of two deploys that failed the one with the higher number is the newer, whatever the clocks said', async () => {
  const a = await app('web'), first = await fire(a, 'deploy_failed', 2 * MIN), second = await fire(a, 'deploy_failed', MIN);
  await pass(2 * MIN);
  expect(got()).toHaveLength(2);
  expect([await why(first), await why(second)]).toEqual(['newer', undefined]);
});

dbTest('a provider that gave no clear answer is named the next time, with the same key', async () => {
  await fire(await app('web'), 'app_down', 0);
  const asked: (string | undefined)[][] = [];
  says = (m) => { asked.push([m.to.split('-')[0], m.provider, m.idempotencyKey]); return m.to.startsWith('admin') && !m.provider ? { sent: false, unclear: true, provider: 'second' } : null; };
  await pass(0); await pass(2 * MIN);
  const [, first, again] = asked;
  expect([first, again]).toEqual([['admin', undefined, first![2]], ['admin', 'second', first![2]]]);
  expect(got()).toEqual(['admin: web is down', 'owner: web is down']);
});

dbTest('a kind from a newer version is left to it, never told of as another', async () => {
  const e = await fire(await app('web'), 'too_many_hats', 0);
  await pass(0);
  expect([got(), (await row(e)).lease_until, (await row(e)).notices]).toEqual([[], null, {}]);
  const { renderAppAlertEmail } = await import('../email/templates/appAlert');
  expect(() => renderAppAlertEmail({ kind: 'too_many_hats' as any, step: 'fired', app: 'web', detail: null, value: null, limit: null, firedAt: new Date(), resolvedAt: null, untold: 0, serves: true, url: '', recipientEmail: '' })).toThrow('too_many_hats');
});

dbTest('a deploy that failed: what was live still is, unless nothing was', async () => {
  const [a, b] = [await app('new'), await app('old')];
  await pg`UPDATE apps SET current_deployment_id = 'dpl_x' WHERE id = ${b}`;
  for (const x of [a, b]) await fire(x, 'deploy_failed', 0);
  await pass(0);
  const text = (name: string) => mails.find((m) => m.subject.includes(name))!.text;
  expect(text('new')).toContain('The app has no live release yet.');
  expect(text('new')).not.toContain('still is');
  expect(text('old')).toContain('What was live before it still is.');
});

dbTest('one mail in 30 minutes per app and kind: then the newest that is still open, and how many it stands for', async () => {
  const a = await app('web');
  const first = await fire(a, 'deploy_failed', 0);
  await pass(0);
  expect(got()).toHaveLength(2);
  const second = await fire(a, 'deploy_failed', 5 * MIN);
  await pass(5 * MIN);
  await fire(a, 'deploy_failed', 8 * MIN);
  // Another kind, and another app, have their own.
  await fire(a, 'app_down', 9 * MIN); await fire(await app('other'), 'deploy_failed', 9 * MIN);
  await pass(9 * MIN);
  expect(got()).toEqual(['admin: A deploy of other failed', 'admin: web is down', 'owner: A deploy of other failed', 'owner: web is down']);
  await pass(29 * MIN);
  expect(got()).toEqual([]);
  await pass(31 * MIN);
  expect(mails[0]!.text).toContain('1 more like it in the last day was not mailed');
  expect(got()).toEqual(['admin: A deploy of web failed', 'owner: A deploy of web failed']);
  expect(await why(second)).toBe('newer');
  // A deploy that was put right sends nothing.
  await over(first, 32 * MIN); await pass(90 * MIN);
  expect(got()).toEqual([]);

  // Down, up, and down again before the half hour is over: that it is down is what is told.
  const b = await app('flaps'), one = await fire(b, 'app_down', 0);
  await pass(0); await over(one, 3 * MIN); await pass(3 * MIN);
  const two = await fire(b, 'app_down', 10 * MIN);
  await pass(10 * MIN); got();
  await pass(30 * MIN); await pass(32 * MIN);
  expect(got()).toEqual(['admin: flaps is down', 'owner: flaps is down']);
  expect((await row(one)).notices.email.resolved.skipped).toBe('newer');
  await over(two, 40 * MIN); await pass(61 * MIN);
  expect(got()).toEqual(['admin: flaps is up again', 'owner: flaps is up again']);
});

dbTest('50 mails in 24 hours for the organization: of two alerts at once that is counted once, and the other waits', async () => {
  const [a, b, c] = [await app('a'), await app('b'), await app('c')];
  await fire(c, 'deploy_failed', -HOUR, { mails: 47 });
  await fire(a, 'app_down', 0); await fire(b, 'app_down', 0);
  slow = 100;
  await pass(0);
  expect(got()).toHaveLength(2);
  await pass(5 * HOUR);
  expect(got()).toEqual([]);
  await pass(23 * HOUR + 30 * MIN);
  expect(got()).toHaveLength(2);
});

dbTest('nobody is mailed of what ended, was silenced or stopped before, of nothing from before mails existed, or without a mail provider', async () => {
  const ids = Object.fromEntries(await Promise.all(['ended', 'silent', 'nomail', 'stopped'].map(async (x) => [x, await app(x)] as const)));
  const e = Object.fromEntries(await Promise.all(Object.entries(ids).map(async ([x, id]) => [x, await fire(id, 'app_down', 0)] as const)));
  await over(e.ended!, S);
  await rig.call('PUT', `/${ids.silent}/alerts/app_down`, { on: false });
  await rig.call('PUT', `/${ids.nomail}/alerts/app_down`, { email: false });
  await pg`UPDATE apps SET stopped_at = now() WHERE id = ${ids.stopped!}`;
  const old = await fire(await app('old'), 'app_down', 0);
  await pg`UPDATE app_alert_events SET notify_at = NULL WHERE id = ${old}`;
  await pass(MIN);
  expect(await Promise.all(['ended', 'silent', 'nomail', 'stopped'].map((x) => why(e[x]!)))).toEqual(['over', 'off', 'off', 'stopped']);
  await over(old, 2 * MIN);
  await pass(2 * MIN);
  enabled = false;
  const none = await fire(await app('none'), 'app_down', 0);
  await pass(3 * MIN);
  expect(await why(none)).toBe('no_mail');
  expect((await rig.call('GET', `/${ids.ended}/alerts`)).body.channels).toEqual({ email: false, webhook: false });
  expect(got()).toEqual([]);
});

dbTest('a webhook gets both ends of every alert, once, however often it is told', async () => {
  const w = await hook('alerts', ['app.alert_fired', 'app.alert_resolved']), other = await hook('other', ['sandbox.created']);
  const a = await app('web'), e = await fire(a, 'app_down', 0), d = await fire(a, 'deploy_failed', 0);
  expect((await rig.call('GET', `/${a}/alerts`)).body.channels.webhook).toBe(true);
  await pass(0);
  // The process died before it wrote down that this one is done.
  await pg`UPDATE app_alert_events SET notices = '{}'::jsonb, notify_at = ${at(0)} WHERE id = ${e}`;
  await pass(S);
  // Mail waits for its half hour; webhooks do not, and hear of a deploy too.
  await over(e, 2 * MIN); await over(d, 2 * MIN);
  await pass(2 * MIN);
  await rig.until('the calls', async () => calls.length >= 4);
  expect(calls.map((c) => `${c.hook} ${c.event} ${c.data.kind}`).sort()).toEqual([
    '/alerts app.alert_fired app_down', '/alerts app.alert_fired deploy_failed', '/alerts app.alert_resolved app_down', '/alerts app.alert_resolved deploy_failed']);
  expect(calls.find((c) => c.event === 'app.alert_fired' && c.data.kind === 'app_down').data).toEqual({
    app_id: a, app_name: 'web', alert_id: e, kind: 'app_down', ref: null, value: null, limit: null, detail: '/ answered 500', fired_at: at(0).toISOString(), resolved_at: null, resolution: null });
  expect((await row(e)).notices.webhook.resolved).toMatchObject({ to: [w], sent: [w] });

  // A delivery that cannot be written is owed still, and the mail does not wait for it.
  got();
  const stuck = await fire(await app('stuck'), 'app_down', 2 * MIN);
  await pg`ALTER TABLE webhook_deliveries ADD CONSTRAINT an_refuses CHECK (payload->>'alert_id' IS DISTINCT FROM ${pg.unsafe(`'${stuck}'`)}) NOT VALID`;
  try { await pass(2 * MIN); } finally { await pg`ALTER TABLE webhook_deliveries DROP CONSTRAINT an_refuses`; }
  expect(got()).toEqual(['admin: stuck is down', 'owner: stuck is down']);
  expect((await row(stuck)).notices.webhook.fired).toMatchObject({ to: [w], sent: [] });
  await pass(3 * MIN);
  expect((await row(stuck)).notices.webhook.fired.sent).toEqual([w]);
  await rig.until('its call', async () => calls.some((c) => c.data.alert_id === stuck));
  await pg`DELETE FROM webhook_deliveries WHERE payload->>'alert_id' = ${stuck}`;

  // One that does not answer is the delivery loop's from then on: nothing is owed here.
  answers = 503;
  const f = await fire(await app('two'), 'deploy_failed', 0);
  await pass(4 * MIN);
  await rig.until('the refusal to be written', async () => (await pg`SELECT 1 FROM webhook_deliveries WHERE webhook_id = ${w} AND status = 'failed' AND next_retry_at IS NOT NULL`).length === 1);
  expect((await row(f)).notify_at).toBeNull();

  await rig.call('PUT', `/${a}/alerts/deploy_failed`, { webhook: false });
  const g = await fire(a, 'deploy_failed', 5 * MIN);
  await pass(5 * MIN);
  expect((await row(g)).notices.webhook.fired.skipped).toBe('off');

});

dbTest('the webhooks are chosen before the first is called: a crash in between neither doubles one nor adds one', async () => {
  await pg`DELETE FROM webhooks WHERE org_id = ${rig.org}`;
  calls = []; answers = 204;
  const both = ['app.alert_fired', 'app.alert_resolved'], [w1, w2] = [await hook('one', both), await hook('two', both)];
  const e = await fire(await app('web'), 'app_down', 0);
  // The second cannot be written, and the process is gone before it hears of that.
  await pg`ALTER TABLE webhook_deliveries ADD CONSTRAINT an_half CHECK (webhook_id <> ${pg.unsafe(`'${w2}'`)}) NOT VALID`;
  try { await pass(0); } finally { await pg`ALTER TABLE webhook_deliveries DROP CONSTRAINT an_half`; }
  await rig.until('the first call', async () => calls.length === 1);
  expect((await row(e)).notices.webhook.fired).toMatchObject({ sent: [] });
  expect((await row(e)).notices.webhook.fired.to.sort()).toEqual([w1, w2].sort());
  // Meanwhile a third is made, and the alert ends. Who was chosen gets both ends, who was not gets neither.
  await hook('three', both);
  await over(e, 30 * S);
  await pass(MIN);
  await rig.until('the calls', async () => calls.length >= 4);
  await Bun.sleep(200);
  expect(calls.map((c) => `${c.hook} ${c.event}`).sort()).toEqual(['/one app.alert_fired', '/one app.alert_resolved', '/two app.alert_fired', '/two app.alert_resolved']);
  // As any delivery's, the id begins with the time: that is how old ones are found and deleted.
  const { decodeTime } = await import('ulid');
  expect((await pg`SELECT id FROM webhook_deliveries WHERE webhook_id = ${w1} ORDER BY id`).map((x) => decodeTime(x.id.slice(4)))).toEqual([at(0).getTime(), at(30 * S).getTime()]);
});

dbTest('an app deleted between choosing whom to tell of the end and telling them: they are told', async () => {
  await pg`DELETE FROM webhooks WHERE org_id = ${rig.org}`;
  calls = []; answers = 204;
  const w = await hook('end', ['app.alert_fired', 'app.alert_resolved']);
  const a = await app('web'), e = await fire(a, 'app_down', 0);
  await pass(0);
  await over(e, MIN);
  await pg`ALTER TABLE webhook_deliveries ADD CONSTRAINT an_end CHECK (event <> 'app.alert_resolved') NOT VALID`;
  try { await pass(MIN); } finally { await pg`ALTER TABLE webhook_deliveries DROP CONSTRAINT an_end`; }
  expect((await row(e)).notices.webhook.resolved).toMatchObject({ to: [w], sent: [] });
  expect((await rig.call('DELETE', `/${a}`)).status).toBeLessThan(300);
  await pg`UPDATE app_alert_events SET notify_at = ${at(MIN)} WHERE id = ${e}`; // of now, and these passes are in the past
  await pass(2 * MIN);
  await rig.until('the end', async () => calls.some((c) => c.event === 'app.alert_resolved'));
  expect(calls.map((c) => [c.event, c.data.resolution])).toEqual([['app.alert_fired', null], ['app.alert_resolved', 'recovered']]);
});

dbTest('a webhook that heard of an alert hears of its end, however it ends, and why; nobody is mailed of an end the owner chose', async () => {
  await pg`DELETE FROM webhooks WHERE org_id = ${rig.org}`;
  calls = []; answers = 204;
  await hook('ends', ['*']);
  const ids = Object.fromEntries(await Promise.all(['recovered', 'asleep', 'stopped', 'off', 'deleted', 'gone'].map(async (x) => [x, await app(x)] as const)));
  const e = Object.fromEntries(await Promise.all(Object.entries(ids).filter(([x]) => x !== 'gone').map(async ([x, id]) => [x, await fire(id, 'app_down', 0)] as const)));
  await pass(0); got();
  await rig.call('PUT', `/${ids.off}/alerts/app_down`, { on: false });
  await pg`UPDATE apps SET stopped_at = now() WHERE id = ${ids.stopped!}`;
  for (const x of ['asleep', 'stopped', 'off']) await over(e[x]!, MIN, x);
  await over(e.recovered!, MIN);
  // One that was deleted before anybody heard of its alert leaves nothing.
  const unheard = await fire(ids.gone!, 'app_down', 0);
  for (const x of ['deleted', 'gone']) expect((await rig.call('DELETE', `/${ids[x]}`)).status).toBeLessThan(300);
  expect(await row(unheard)).toBeUndefined();
  await pg`UPDATE app_alert_events SET notify_at = ${at(MIN)} WHERE id = ${e.deleted!}`; // of now, and these passes are in the past
  await pass(MIN);
  await rig.until('the ends', async () => calls.filter((c) => c.event === 'app.alert_resolved').length >= 5);
  expect(calls.filter((c) => c.event === 'app.alert_resolved').map((c) => [c.data.app_name, c.data.resolution]).sort()).toEqual(['asleep', 'deleted', 'off', 'recovered', 'stopped'].map((x) => [x, x]));
  await pass(40 * MIN);
  expect(got()).toEqual(['admin: recovered is up again', 'owner: recovered is up again']);
  const { pruneAlerts } = await import('./alerts');
  await pruneAlerts();
  expect(await row(e.deleted!)).toBeUndefined();
});
