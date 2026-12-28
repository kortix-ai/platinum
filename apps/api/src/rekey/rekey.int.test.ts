// scripts/rekey-secrets.ts over a real Postgres, by the secrets that open apps. Run: bun test src/rekey/rekey.int.test.ts
import { afterAll, beforeAll, beforeEach, expect } from 'bun:test';
import { encrypt } from '../secrets';
import { DB_READY, dbTest } from '../test/integration';
import { KEYS, RekeyRig, opens } from './testRig';

const rig = new RekeyRig('app-access'), { pg } = rig, id = (n: number) => `app_rk${n}_${process.pid}`;
const add = (n: number, enc: object | null = encrypt(`secret-${n}`)) => pg`INSERT INTO apps (id, org_id, slug, source, port, access_mode, access_secret_enc) VALUES (${id(n)}, ${rig.org}, ${`rk${n}-${process.pid}`}, ${pg.json({ kind: 'image', image: 'x' })}, 80, 'token', ${enc && pg.json(enc as any)})`;
const rows = () => pg`SELECT * FROM apps WHERE org_id = ${rig.org} ORDER BY id`;
const readable = async (keys: Record<string, string> = KEYS.settled) => (await rows()).map((r) => r.access_secret_enc && opens(r.access_secret_enc, null, keys));
const own = (lines: string[]) => lines.filter((l) => l.includes(`_${process.pid}`));

let before: Awaited<ReturnType<RekeyRig['run']>>;
beforeAll(async () => { if (DB_READY) await rig.up(); }, 30_000);
beforeEach(async () => { if (DB_READY) { await pg`DELETE FROM apps WHERE org_id = ${rig.org}`; before ??= await rig.run(['--dry-run']); for (const n of [1, 2, 3]) await add(n); await add(4, null); } }, 30_000);
afterAll(async () => { if (DB_READY) { await pg`DELETE FROM apps WHERE org_id = ${rig.org}`; await rig.down(); } });
/** What there is beside what other tests left. */
const more = ({ n }: typeof before) => [n.current - before.n.current, n.previous - before.n.previous, n.unreadable - before.n.unreadable];

dbTest('one run seals all again, the new key alone opens them, nothing else of a row changes, and a second run does nothing', async () => {
  const was = await rows();
  expect(await readable()).toEqual([null, null, null, null]);
  const dry = await rig.run(['--dry-run']);
  expect([more(dry), dry.code, await rows()]).toEqual([[0, 3, 0], 1, was]);
  const first = await rig.run([], KEYS.rotating, 2);
  expect([more(first), first.code, first.err, own(first.lines)]).toEqual([[3, 0, 0], before.code, '', []]);
  expect(await readable()).toEqual(['secret-1', 'secret-2', 'secret-3', null]);
  const now = await rows(), rest = (r: any) => ({ ...r, access_secret_enc: 0 });
  expect(now.map(rest)).toEqual(was.map(rest));
  const second = await rig.run();
  expect([more(second), await rows()]).toEqual([[3, 0, 0], now]);
  // It never says that the key may go for more than it looked at.
  expect(second.lines.filter((l) => /may go/.test(l)).every((l) => l.includes('only when that is true of all of the above too'))).toBe(true);
  expect(second.lines).toContain('  webhooks.secret_enc: run scripts/backfill-webhook-enc.ts');
}, 30_000);

dbTest('what neither key opens is named, left as it is and counted; with a wrong previous key that is everything', async () => {
  const [w, none] = await Promise.all([rig.run([], KEYS.wrong), rig.run([], KEYS.settled)]), was = await rows();
  for (const r of [w, none]) {
    expect([r.code, r.n.previous, own(r.lines)]).toEqual([1, 0, [1, 2, 3].map((n) => `UNREADABLE app-access ${id(n)}: neither key opens it`)]);
    expect([r.lines.some((l) => l.startsWith('KEEP EVERY OLD KEY')), r.lines.some((l) => l.includes('may go'))]).toEqual([true, false]);
  }
  expect(await readable(KEYS.old)).toEqual(['secret-1', 'secret-2', 'secret-3', null]);
  await pg`UPDATE apps SET access_secret_enc = ${pg.json({ n: 'AAAA', c: 'x' })} WHERE id = ${id(2)}`;
  const r = await rig.run();
  expect([r.code, more(r)]).toEqual([1, [2, 0, 1]]);
  expect((await rows())[3]).toEqual(was[3]);
  expect((await rows())[1]!.access_secret_enc).toEqual({ n: 'AAAA', c: 'x' });
}, 30_000);

dbTest('an owner who changes a secret at that moment keeps the change, and a row made meanwhile of an old one is done too', async () => {
  const change = await pg.reserve();
  try {
    await change`BEGIN`;
    await change`UPDATE apps SET access_secret_enc = ${pg.json(encrypt('changed') as any)} WHERE id = ${id(3)}`;
    const running = rig.ended(rig.start());
    await rig.waits('apps');
    // It has gone past where this one is, and what it is sealed with is the old key.
    await add(0);
    await change`COMMIT`;
    const r = await running;
    expect([more(r), own(r.lines)]).toEqual([[4, 0, 0], []]);
  } catch (e) { await change`ROLLBACK`; throw e; } finally { change.release(); }
  expect(await readable()).toEqual(['secret-0', 'secret-1', 'secret-2', 'changed', null]);
}, 30_000);

dbTest('killed halfway, it leaves whole rows, and the next run does the rest', async () => {
  const hold = await pg.reserve();
  try {
    await hold`BEGIN`;
    await hold`SELECT 1 FROM apps WHERE id = ${id(2)} FOR UPDATE`;
    const c = rig.start([], KEYS.rotating, 1);
    await rig.waits('apps');
    c.kill('SIGKILL');
    await c.exited;
  } finally { await hold`ROLLBACK`; hold.release(); }
  // The one it waited for may be done or not: its statement was under way.
  const all = await readable(KEYS.rotating);
  expect([(await readable())[0], all]).toEqual(['secret-1', ['secret-1', 'secret-2', 'secret-3', null]]);
  expect((await readable())[2]).toBe(null);
  expect(more(await rig.run())).toEqual([3, 0, 0]);
  expect(await readable()).toEqual(['secret-1', 'secret-2', 'secret-3', null]);
}, 30_000);

dbTest('a kind that is not there is refused before anything is done', async () => {
  const r = await rig.run(['app-access', 'nothing']);
  expect([r.code, r.err.trim().startsWith('no such kind: nothing. There are: ')]).toEqual([2, true]);
  expect(await readable()).toEqual([null, null, null, null]);
}, 30_000);
