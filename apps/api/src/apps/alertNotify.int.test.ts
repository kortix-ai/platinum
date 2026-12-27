// Who is mailed about an app's alert, when, and how often: over a real Postgres,
// with a mail sender that only writes down what it was given.
// Run: bun test src/apps/alertNotify.int.test.ts
import { afterAll, beforeAll, beforeEach, expect, setDefaultTimeout } from 'bun:test';
import { DB_READY, dbTest, intPg } from '../test/integration';
import { Rig } from './testRig';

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
const over = (id: string, ms: number, as = 'recovered') => pg`UPDATE app_alert_events SET resolved_at = ${at(ms)}, resolution = ${as}, notify_at = CASE WHEN ${as} = 'recovered' THEN ${at(ms)}::timestamptz ELSE notify_at END WHERE id = ${id}`;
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
afterAll(async () => { notify.__setMailForTests(null); if (DB_READY) { await rig.down(); await pg`DELETE FROM bauth_user WHERE id LIKE ${`usr_%_${process.pid}_${t0}`}`; } await pg.end(); });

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
  expect(seen.notices).toMatchObject([{ channel: 'email', of: 'fired', to: 2, sent: 2, skipped: null }, { channel: 'email', of: 'resolved', to: 2, sent: 2, skipped: null }]);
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

dbTest('a provider that gave no clear answer is asked first the next time, with the same key', async () => {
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
  expect(() => renderAppAlertEmail({ kind: 'too_many_hats' as any, step: 'fired', app: 'web', detail: null, firedAt: new Date(), resolvedAt: null, untold: 0, serves: true, url: '', recipientEmail: '' })).toThrow('too_many_hats');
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
  expect((await rig.call('GET', `/${ids.ended}/alerts`)).body.channels.email).toBe(false);
  expect(got()).toEqual([]);
});
