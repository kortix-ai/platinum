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

type Mail = { to: string; subject: string; text?: string; idempotencyKey?: string };
let mails: Mail[] = [], refuses = new Set<string>(), enabled = true, slow = 0;
const sender = { enabled: () => enabled, send: async (m: Mail) => { await Bun.sleep(slow); if (refuses.has(m.to)) return { sent: false, status: 500 }; mails.push(m); return { sent: true }; } };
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
  await pg`INSERT INTO app_alert_events (id, app_id, org_id, kind, ref, detail, fired_at, notify_at, mailed_at, mails)
    VALUES (${id}, ${appId}, ${rig.org}, ${kind}, ${kind === 'deploy_failed' ? `dpl_${id}` : null}, '/ answered 500', ${at(ms)}, ${more.mails ? null : at(ms)}, ${more.mails ? at(ms) : null}, ${more.mails ?? 0})`;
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
  mails = []; refuses = new Set(); enabled = true; slow = 0;
  if (DB_READY) await pg`DELETE FROM app_alert_events WHERE org_id = ${rig.org}`;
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
