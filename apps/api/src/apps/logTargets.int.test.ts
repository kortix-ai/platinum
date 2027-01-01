// What the telemetry process is told of log targets, and what is kept of what it says, over a real Postgres and with the
// real sender on the other end. Run: bun test src/apps/logTargets.int.test.ts
import { afterAll, beforeAll, beforeEach, expect, setDefaultTimeout } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cleanupOrg, makeHost, makeOrg } from '../test/factories';
import { DB_READY, dbTest, intPg } from '../test/integration';
import { LOG_TARGETS, LOG_TARGET_SECRETS, LogExport, type TargetList, type TargetSecrets } from '../telemetry/logExport';
import type { LogRow } from '../telemetry/rows';

process.env.PT_SECRETS_KEY ||= '0'.repeat(64);
setDefaultTimeout(30_000);
const pg = intPg(2), MIN = 60_000, DAY = 24 * 60 * MIN;
let x: typeof import('./logTargets');
let org = '', other = '', host = '';
const made: (() => unknown)[] = [];
beforeAll(async () => {
  if (!DB_READY) return;
  x = await import('./logTargets');
  org = await makeOrg(pg); other = await makeOrg(pg); host = await makeHost(pg);
  await pg`UPDATE hosts SET public_ip = '203.0.113.8', internal_ip = '10.9.8.7' WHERE id = ${host}`;
  delete process.env.PT_APPS_DOMAIN; delete process.env.PT_SBX_DOMAIN;
});
const clear = async () => { for (const o of [org, other]) { await pg`DELETE FROM app_log_targets WHERE org_id = ${o}`; await pg`DELETE FROM app_log_target_state WHERE org_id = ${o}`; await pg`DELETE FROM apps WHERE org_id = ${o}`; } };
beforeEach(async () => { if (DB_READY) { await clear(); x.__forgetWrittenForTests(); x.__forgetOurAddressesForTests(); } });
afterAll(async () => { for (const f of made) await f(); if (DB_READY) { await clear(); for (const o of [org, other]) await cleanupOrg(pg, o); await pg`DELETE FROM hosts WHERE id = ${host}`; } await pg.end(); });

let n = 0;
/** Made a month ago, so that it can be off for some days. */
async function target(o: { org?: string; app?: string; slot?: number; headers?: Record<string, string>; url?: string } = {}) {
  const id = `alt_feed_${++n}_${process.pid}`, orgId = o.org ?? org, to = { url: o.url ?? 'https://logs.example.test/in?key=in-the-url', headers: o.headers ?? { authorization: 'Bearer the-token' } };
  await pg`INSERT INTO app_log_targets (id, org_id, slot, app_id, format, host, header_names, secret_enc, updated_at) VALUES (${id}, ${orgId}, ${o.slot ?? 1}, ${o.app ?? null}, 'jsonl', 'logs.example.test', ${pg.json(Object.keys(to.headers))}, ${pg.json(x.sealTo(to, { id, orgId }) as any)}, now() - interval '30 days')`;
  return { id, to };
}
async function app(slug: string, deletedDaysAgo?: number) {
  const id = `app_alt_${++n}_${process.pid}`;
  await pg`INSERT INTO apps (id, org_id, slug, source, port, deleted_at) VALUES (${id}, ${org}, ${slug}, ${pg.json({ kind: 'image', image: 'web:1' })}, 80, ${deletedDaysAgo === undefined ? null : new Date(Date.now() - deletedDaysAgo * DAY)})`;
  return id;
}
/** The sender as the process runs it, with a receiver that answers `status`, and all that was said to it. */
function box(dir = mkdtempSync(join(tmpdir(), 'logtargets-'))) {
  const r = { status: 200, got: [] as { url: string; token: string | null }[], said: [] as [string, any][], now: Date.now() };
  const e = new LogExport({ dir: join(dir, 'export'), stateDir: dir, box: 'box1', now: () => r.now, queue: { free: async () => 1e12 }, post: async (url, init) => { r.got.push({ url, token: new Headers(init.headers).get('authorization') }); return new Response('', { status: r.status }); } });
  made.unshift(() => e.stop()); made.push(() => rmSync(dir, { recursive: true, force: true }));
  // Over JSON, as it goes over the socket.
  const say = async (route: string, what: object) => {
    const sent = JSON.parse(JSON.stringify(what));
    r.said.push([route, sent]);
    return JSON.parse(JSON.stringify(route === LOG_TARGETS ? await e.feed(sent as TargetList) : (e.told(sent as TargetSecrets), {})));
  };
  const line: LogRow = { org_id: org, app_id: 'app_1', ts: '2026-12-28T10:00:00.123Z', sandbox_id: 'sbx_1', boot: 'b1', pos: 0, release: 7, source: 'app', level: 'info', line: 'hello' };
  return { r, e, dir, say, feed: () => x.feedTargets(say as any), print: async () => { e.take([line]); await e.tick(); await Bun.sleep(50); } };
}
const kept = () => pg`SELECT target_id, box, rev, status, http_status, sent_lines::int, waiting_bytes::int, seen_at FROM app_log_target_state WHERE org_id = ${org} ORDER BY box`;

dbTest('a target in the database gets the lines of its org, at its address and with its token, which are said once and never in the list', async () => {
  const a = await target(), b = box();
  await b.feed();
  await b.print();
  expect(b.r.got).toEqual([{ url: a.to.url, token: 'Bearer the-token' }]);
  await b.feed(); await b.feed();
  expect(b.r.said.map(([route]) => route)).toEqual([LOG_TARGETS, LOG_TARGET_SECRETS, LOG_TARGETS, LOG_TARGETS]);
  const lists = JSON.stringify(b.r.said.filter(([route]) => route === LOG_TARGETS));
  expect(['the-token', 'in-the-url', 'logs.example.test'].filter((s) => lists.includes(s))).toEqual([]);
  // Changed: the new one, from the next line on.
  const to = { url: 'https://new.example.test/', headers: {} };
  await pg`UPDATE app_log_targets SET rev = rev + 1, secret_enc = ${pg.json(x.sealTo(to, { id: a.id, orgId: org }) as any)} WHERE id = ${a.id}`;
  await b.feed(); await b.print();
  expect(b.r.got.at(-1)).toEqual({ url: to.url, token: null });
  // Deleted: nothing more.
  await pg`DELETE FROM app_log_targets WHERE id = ${a.id}`;
  await b.feed(); await b.print();
  expect(b.r.got.length).toBe(2);
});

dbTest('a database that was put back: the same id with the same rev is another place, and the lines go there', async () => {
  const a = await target(), b = box(), rev2 = async (url: string) => { await pg`UPDATE app_log_targets SET rev = 2, secret_enc = ${pg.json(x.sealTo({ url, headers: {} }, { id: a.id, orgId: org }) as any)} WHERE id = ${a.id}`; };
  await rev2('https://later.example.test/');
  await b.feed(); await b.print();
  // Put back to rev 1, and changed again.
  await rev2('https://now.example.test/');
  await b.feed(); await b.print();
  expect(b.r.got.map((g) => g.url)).toEqual(['https://later.example.test/', 'https://now.example.test/']);
  // Each part of what says what goes where makes another version; what does not, does not.
  const seen = new Set<string>(), version = async () => (await x.targetList()).targets.find((t) => t.id === a.id)!.version, shop = await app('of-a-version');
  seen.add(await version());
  for (const [i, set] of [pg`rev = rev + 1`, pg`app_id = ${shop}`, pg`format = 'otlp'`].entries()) { await pg`UPDATE app_log_targets SET ${set} WHERE id = ${a.id}`; seen.add(await version()); expect(seen.size).toBe(i + 2); }
  await pg`UPDATE app_log_targets SET updated_at = now() WHERE id = ${a.id}`;
  expect(seen.has(await version())).toBe(true);
});

dbTest('the list has the targets of all organizations, the names of their apps, and our own addresses', async () => {
  const shop = await app('shop'), gone = await app('gone-today', 0.5), old = await app('gone-long', 3);
  const a = await target({ app: shop }), b = await target({ org: other });
  const list = await x.targetList(), mine = list.targets.filter((t) => [a.id, b.id].includes(t.id)).map(({ version, change, ...t }) => t);
  expect(mine).toEqual([{ id: a.id, org, app: shop, format: 'jsonl', rev: 1, off: null }, { id: b.id, org: other, app: null, format: 'jsonl', rev: 1, off: null }]);
  expect([shop, gone, old].map((id) => list.names[id])).toEqual(['shop', 'gone-today', undefined as any]);
  expect(['203.0.113.8', '10.9.8.7'].every((ip) => list.ours.includes(ip))).toBe(true);
});

dbTest('the names of apps and sandboxes are resolved for it. While they cannot be, there is no list, and later the last answer holds', async () => {
  process.env.PT_APPS_DOMAIN = 'apps.example.test'; process.env.PT_SBX_DOMAIN = 'sbx.example.test';
  try {
    const now = Date.now(), asked: string[] = [], away = async () => { throw Object.assign(new Error('no answer'), { code: 'EAI_AGAIN' }); };
    await expect(x.ourAddresses(now, away)).rejects.toThrow('no answer');
    const ips = await x.ourAddresses(now, async (h) => { asked.push(h); if (h.endsWith('.sbx.example.test')) throw Object.assign(new Error(), { code: 'ENOTFOUND' }); return ['198.51.100.4']; });
    expect(asked.sort()).toEqual(['log-target.apps.example.test', 'log-target.sbx.example.test']);
    expect(ips).toContain('198.51.100.4');
    expect(await x.ourAddresses(now + 2 * MIN, away)).toEqual(ips);
  } finally { delete process.env.PT_APPS_DOMAIN; delete process.env.PT_SBX_DOMAIN; }
});

dbTest('a ciphertext copied into another row does not open, and that target fails while the others go on', async () => {
  const a = await target(), b = await target({ org: other });
  await pg`UPDATE app_log_targets SET secret_enc = (SELECT secret_enc FROM app_log_targets WHERE id = ${a.id}) WHERE id = ${b.id}`;
  const p = box(), { answer } = await p.feed();
  expect(answer.need.filter((id) => [a.id, b.id].includes(id)).sort()).toEqual([a.id, b.id].sort());
  const told = p.r.said.find(([route]) => route === LOG_TARGET_SECRETS)![1] as TargetSecrets;
  expect([told.targets[a.id]!.to, told.targets[b.id]!.to]).toEqual([a.to, null]);
});

dbTest('how a target does is kept: once a minute at most, not at all where there is nothing to say, and again while nothing changes', async () => {
  const a = await target(), b = box(), t0 = Date.now();
  await x.keepStates((await b.feed()).answer, t0);
  expect(await kept()).toHaveLength(0);
  await b.print();
  await x.keepStates((await b.feed()).answer, t0);
  expect((await kept())[0]).toMatchObject({ target_id: a.id, box: 'box1', rev: 1, status: 'ok', http_status: 200, sent_lines: 1 });
  await b.print();
  const { answer } = await b.feed();
  await x.keepStates(answer, t0 + 59_000);
  expect((await kept())[0]!.sent_lines).toBe(1);
  await x.keepStates(answer, t0 + MIN);
  expect((await kept())[0]!.sent_lines).toBe(2);
  expect(await x.keepStates(answer, t0 + 10 * MIN)).toBe(0);
  expect(await x.keepStates(answer, t0 + 11 * MIN)).toBe(1);
  expect((await kept()).map((r) => r.seen_at.getTime())).toEqual([t0 + 11 * MIN]);
});

dbTest('a target that a box switched off is off on every box, until it is changed', async () => {
  const a = await target(), b = box();
  b.r.status = 503;
  await b.feed(); await b.print();
  for (let i = 0; i < 7; i++) { b.r.now += DAY / 2; await b.feed(); await b.print(); }
  const { answer } = await b.feed();
  expect(answer.states.find((s) => s.target === a.id)!.status).toBe('off');
  await x.keepStates(answer);
  const off = async () => (await x.targetList()).targets.find((t) => t.id === a.id)!.off;
  expect(await off()).toBe(answer.states.find((s) => s.target === a.id)!.since);
  // Another box, which never tried it, does not either.
  const c = box();
  await c.feed(); await c.print();
  expect(c.r.got).toEqual([]);
  await pg`UPDATE app_log_targets SET rev = rev + 1 WHERE id = ${a.id}`;
  expect(await off()).toBeNull();
  await c.feed(); await c.print();
  expect(c.r.got).toHaveLength(1);
});

dbTest('a database that was put back: a change with the rev of an earlier one that was off is not off, and its lines go', async () => {
  const a = await target(), b = box(), url = 'https://works.example.test/', off = async () => (await x.targetList()).targets.find((t) => t.id === a.id)!.off;
  // The earlier one was ahead of the clock: what is changed after the restore counts to it again.
  await pg`UPDATE app_log_targets SET rev = 900, updated_at = now() - interval '9 days' WHERE id = ${a.id}`;
  b.r.status = 503;
  b.r.now -= 4 * DAY;
  await b.feed(); await b.print();
  for (let i = 0; i < 7; i++) { b.r.now += DAY / 2; await b.feed(); await b.print(); }
  await x.keepStates((await b.feed()).answer);
  expect([(await kept()).map((r) => [r.box, r.rev, r.status]), !!await off()]).toEqual([[['', 900, 'off'], ['box1', 900, 'off']], true]);
  await pg`UPDATE app_log_targets SET rev = 900, updated_at = now(), secret_enc = ${pg.json(x.sealTo({ url, headers: {} }, { id: a.id, orgId: org }) as any)} WHERE id = ${a.id}`;
  expect(await off()).toBeNull();
  b.r.status = 200;
  // A box that knows the earlier one, and one that knows nothing.
  for (const p of [b, box()]) { await p.feed(); await p.print(); await p.feed(); expect([p.r.got.at(-1)!.url, p.e.states().map((s) => [s.status, s.sent_lines > 0])]).toEqual([url, [['ok', true]]]); }
  // The row that says that the earlier one was off is nobody's now, and goes with the others.
  await pg`UPDATE app_log_target_state SET seen_at = now() - interval '3 days' WHERE target_id = ${a.id}`;
  await x.forgetStates(await x.targetList());
  expect(await kept()).toHaveLength(0);
});

dbTest('two control planes at once, and one of them read that a target is off a moment before the other: no line goes there', async () => {
  const a = await target(), first = box(), dir = first.dir;
  await first.feed(); first.r.status = 503; await first.print(); await first.e.stop();
  rmSync(join(dir, 'log-export.json'));
  // What the first reads, as its list takes long on its way. The second reads the same targets, and what was found out since: that is another database.
  const b = box(dir), early = await x.targetList();
  await pg`INSERT INTO app_log_target_state (target_id, box, org_id, rev, status, since) VALUES (${a.id}, '', ${org}, 1, 'off', now())`;
  const list = { ...await x.targetList(), read: early.read }, tell = async (ticket: string, need: string[]) => { await b.say(LOG_TARGET_SECRETS, { ticket, targets: await x.secretsOf(need) }); };
  expect([early, list].map((l) => !!l.targets.find((t) => t.id === a.id)!.off)).toEqual([false, true]);
  const second = await b.say(LOG_TARGETS, list), late = await b.say(LOG_TARGETS, early);
  await tell(late.ticket, late.need); await b.print();
  await tell(second.ticket, second.need); await b.print(); await b.feed(); await b.print();
  expect([b.r.got, b.e.states().map((s) => [s.status, s.waiting_bytes, s.dropped_lines])]).toEqual([[], [['off', 0, 1]]]);
});

dbTest('a control plane read the targets, another one all there is, and then it was found out that one is off, which the first read last: no line goes there, though its list is the older one', async () => {
  const a = await target(), b = box(), early = await x.targetList();
  await target({ slot: 2, url: 'https://other.example.test/' });
  await b.feed(); await b.print();
  expect([b.r.got.length, b.r.got[0]!.url]).toEqual([2, a.to.url]);
  await pg`INSERT INTO app_log_target_state (target_id, box, org_id, rev, status, since) VALUES (${a.id}, '', ${org}, 1, 'off', now())`;
  // The first reads what was found out only now.
  const said = (await x.targetList()).targets.find((t) => t.id === a.id)!.off;
  await b.say(LOG_TARGETS, { ...early, targets: early.targets.map((t) => (t.id === a.id ? { ...t, off: said } : t)) });
  await b.print();
  expect([b.r.got.slice(2).map((g) => g.url), b.e.states().find((s) => s.target === a.id)!.status]).toEqual([['https://other.example.test/'], 'off']);
});

dbTest('sealed again: a target that is off stays off, and one that is not stays so, on every box', async () => {
  const bad = await target({ url: 'https://bad.example.test/' }), good = await target({ slot: 2, url: 'https://good.example.test/' }), b = box();
  const states = async () => Object.fromEntries((await x.targetList()).targets.filter((t) => [bad.id, good.id].includes(t.id)).map((t) => [t.id, t]));
  await pg`INSERT INTO app_log_target_state (target_id, box, org_id, rev, status, since) VALUES (${bad.id}, '', ${org}, 1, 'off', now() - interval '2 days')`;
  const before = await states();
  await b.feed(); await b.print();
  for (const t of [bad, good]) await pg`UPDATE app_log_targets SET secret_enc = ${pg.json(x.sealTo(t.to, { id: t.id, orgId: org }) as any)} WHERE id = ${t.id}`;
  const after = await states();
  for (const t of [bad, good]) expect([after[t.id]!.version !== before[t.id]!.version, after[t.id]!.change === before[t.id]!.change, after[t.id]!.off]).toEqual([true, true, before[t.id]!.off]);
  expect([!!after[bad.id]!.off, !!after[good.id]!.off]).toEqual([true, false]);
  for (const p of [b, box()]) { await p.feed(); await p.print(); expect(p.e.states().map((s) => s.status)).toEqual(['off', 'ok']); expect(p.r.got.every((g) => g.url === good.to.url)).toBe(true); expect(p.r.got.length).toBe(p === b ? 2 : 1); }
});

dbTest('of two lists the one the database saw later says so, also where only a transaction ended in between', async () => {
  const later = (a: [number, number], b: [number, number]) => a[0] > b[0] || (a[0] === b[0] && a[1] > b[1]);
  const slow = await pg.reserve(), id = `alt_slow_${process.pid}`;
  try {
    await slow`BEGIN`;
    await slow`INSERT INTO app_log_targets (id, org_id, slot, format, host, secret_enc) VALUES (${id}, ${org}, 3, 'jsonl', 'x.test', '{}'::jsonb)`;
    // Begins and ends meanwhile.
    await target();
    const before = await x.targetList();
    await slow`COMMIT`;
    const after = await x.targetList();
    expect([before, after].map((l) => l.targets.some((t) => t.id === id))).toEqual([false, true]);
    expect([later(after.read, before.read), later(before.read, after.read)]).toEqual([true, false]);
  } finally { slow.release(); }
  expect([x.readAt('10:12:10,11'), x.readAt('10:12:10'), x.readAt('12:12:'), x.readAt('10:13:10,11,12')]).toEqual([[12, -2], [12, -1], [12, 0], [13, -3]]);
  // With no target at all there is a moment too.
  await clear();
  expect((await x.targetList()).read[0]).toBeGreaterThan(0);
});

dbTest('several control planes beside one process: a row is written once a minute by all of them, and never with what was before a change', async () => {
  const a = await target(), t0 = Date.now(), other = () => x.__forgetWrittenForTests();
  const says = (rev: number, sent_lines: number, status: 'ok' | 'off' = 'ok') => ({ box: 'box1', need: [], ticket: '', states: [{ target: a.id, org, rev, status, since: new Date(t0).toISOString(), http_status: 200, error: null, sent_at: null, sent_lines, sent_bytes: 1, dropped_lines: 0, waiting_bytes: 0, oldest_at: null }] });
  const row = async () => (await kept()).filter((r) => r.box).map((r) => [r.rev, r.sent_lines]);
  expect(await x.keepStates(says(2, 5), t0)).toBe(1);
  other(); expect(await x.keepStates(says(2, 6), t0 + 30_000)).toBe(0);
  // It asks again, as it was not written.
  expect(await x.keepStates(says(2, 6), t0 + 35_000)).toBe(0);
  other(); expect(await x.keepStates(says(1, 99, 'off'), t0 + 5 * MIN)).toBe(0);
  expect(await row()).toEqual([[2, 5]]);
  expect(await x.keepStates(says(2, 6), t0 + MIN)).toBe(1);
  // A change is news at once.
  other(); expect(await x.keepStates(says(3, 6), t0 + MIN + 1)).toBe(1);
  expect(await row()).toEqual([[3, 6]]);
  // Two at the same moment: one of them.
  expect((await Promise.all([7, 7].map((n) => { other(); return x.keepStates(says(3, n), t0 + 3 * MIN); }))).sort()).toEqual([0, 1]);
});

dbTest('a change shows at once, and changes in a loop cost one write for each round, of the same row', async () => {
  const a = await target(), b = box(), t0 = Date.now(), change = () => pg`UPDATE app_log_targets SET rev = rev + 1 WHERE id = ${a.id}`;
  await b.feed(); await b.print();
  expect(await x.keepStates((await b.feed()).answer, t0)).toBe(1);
  const written: number[] = [];
  for (let round = 1; round <= 5; round++) {
    for (let i = 0; i < 20; i++) await change();
    await b.feed(); await b.print();
    const { answer } = await b.feed();
    // A second control plane says the same of the same process.
    for (const other of [false, true]) { if (other) x.__forgetWrittenForTests(); written.push(await x.keepStates(answer, t0 + round * 5_000)); }
  }
  expect([written, (await kept()).map((r) => [r.rev, r.sent_lines])]).toEqual([[1, 0, 1, 0, 1, 0, 1, 0, 1, 0], [[101, 6]]]);
});

dbTest('a database that was put back: how a target does is said again, though its rev is a lower one', async () => {
  const a = await target(), t0 = Date.now();
  const says = (rev: number) => ({ box: 'box1', need: [], ticket: '', states: [{ target: a.id, org, rev, status: 'off' as const, since: new Date(t0).toISOString(), http_status: 503, error: null, sent_at: null, sent_lines: 1, sent_bytes: 1, dropped_lines: 0, waiting_bytes: 0, oldest_at: null }] });
  await x.keepStates(says(9), t0);
  // What is late is not taken for it.
  await x.keepStates(says(3), t0 + 19 * MIN);
  expect((await kept()).map((r) => [r.box, r.rev])).toEqual([['', 9], ['box1', 9]]);
  await x.keepStates(says(3), t0 + 20 * MIN);
  expect((await kept()).map((r) => [r.box, r.rev])).toEqual([['', 3], ['box1', 3]]);
});

dbTest('that a target is off is one row for the region, however many boxes come and go, and stays when they are gone', async () => {
  const a = await target(), long = Date.now() - 9 * DAY;
  const off = (box: string) => ({ box, need: [], ticket: '', states: [{ target: a.id, org, rev: 1, status: 'off' as const, since: new Date(long).toISOString(), http_status: 503, error: null, sent_at: null, sent_lines: 1, sent_bytes: 1, dropped_lines: 2, waiting_bytes: 0, oldest_at: null }] });
  for (let i = 0; i < 20; i++) { x.__forgetWrittenForTests(); await x.keepStates(off(`gone${i}`), long + i); }
  expect((await kept()).length).toBe(21);
  await x.forgetStates(await x.targetList());
  expect((await kept()).map((r) => [r.box, r.status, r.http_status])).toEqual([['', 'off', 503]]);
  expect((await x.targetList()).targets.find((t) => t.id === a.id)!.off).toBe(new Date(long).toISOString());
});

dbTest('rows nobody writes any more go after two days, but not the one that says that a living target is off', async () => {
  const off = await target(), changed = await target({ slot: 2 }), row = (id: string, box: string, status: string, days: number, rev = 1) =>
    pg`INSERT INTO app_log_target_state (target_id, box, org_id, rev, status, since, seen_at) VALUES (${id}, ${box}, ${org}, ${rev}, ${status}, now(), ${new Date(Date.now() - days * DAY)})`;
  await row(off.id, '', 'off', 9); await row(off.id, 'a', 'off', 9); await row(off.id, 'b', 'ok', 2.1); await row(off.id, 'c', 'ok', 1.9);
  await row(changed.id, '', 'off', 9); await row(changed.id, 'd', 'off', 9);
  await row('alt_deleted', '', 'off', 9); await row('alt_deleted', 'f', 'failing', 1);
  await pg`UPDATE app_log_targets SET rev = 2 WHERE id = ${changed.id}`;
  await x.forgetStates(await x.targetList());
  expect((await kept()).map((r) => r.box)).toEqual(['', 'c', 'f']);
  expect((await x.targetList()).targets.find((t) => t.id === off.id)!.off).not.toBeNull();
});
