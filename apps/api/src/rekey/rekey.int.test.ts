// scripts/rekey-secrets.ts over a real Postgres, by the secrets that open apps. Run: bun test src/rekey/rekey.int.test.ts
import { afterAll, beforeAll, beforeEach, expect } from 'bun:test';
import { encrypt, parseSecretKeys, secretsKeyId } from '../secrets';
import { DB_READY, dbTest } from '../test/integration';
import { KEYS, NOT_SEALED, RekeyRig, opens } from './testRig';

const rig = new RekeyRig('app-access'), { pg } = rig, id = (n: number) => `app_rk${n}_${process.pid}`;
const add = (n: number, enc: object | null = encrypt(`secret-${n}`)) => pg`INSERT INTO apps (id, org_id, slug, source, port, access_mode, access_secret_enc) VALUES (${id(n)}, ${rig.org}, ${`rk${n}-${process.pid}`}, ${pg.json({ kind: 'image', image: 'x' })}, 80, 'token', ${enc && pg.json(enc as any)})`;
const rows = () => pg`SELECT * FROM apps WHERE org_id = ${rig.org} ORDER BY id`;
const readable = async (keys: Record<string, string> = KEYS.settled) => (await rows()).map((r) => r.access_secret_enc && opens(r.access_secret_enc, null, keys));
const own = (lines: string[]) => lines.filter((l) => l.includes(`_${process.pid}`));

let before: Awaited<ReturnType<RekeyRig['run']>>;
beforeAll(async () => { if (DB_READY) await rig.up(); }, 30_000);
beforeEach(async () => { if (DB_READY) { await pg`DELETE FROM apps WHERE org_id = ${rig.org}`; before ??= await rig.run(['--dry-run']); for (const n of [1, 2, 3]) await add(n); await add(4, null); } }, 30_000);
afterAll(async () => { if (DB_READY) { await pg`DELETE FROM apps WHERE org_id = ${rig.org}`; await rig.down(); } }, 30_000);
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
  // It says when it looked, and never that the key may go: it cannot know who still writes with it.
  expect(second.lines.filter((l) => /^Counted from \S+Z to \S+Z in region us-east\. What was written since is not in it/.test(l))).toHaveLength(1);
  expect(second.lines.filter((l) => /may go|can go|no longer/.test(l))).toEqual([]);
  expect(second.lines).toContain('  webhooks.secret_enc: run scripts/backfill-webhook-enc.ts');
}, 30_000);

dbTest('what neither key opens is named, left as it is and counted; with a wrong previous key that is everything', async () => {
  const [w, none] = await Promise.all([rig.run([], KEYS.wrong), rig.run([], KEYS.settled)]), was = await rows();
  for (const r of [w, none]) {
    expect([r.code, r.n.previous, own(r.lines)]).toEqual([1, 0, [1, 2, 3].map((n) => `UNREADABLE app-access ${id(n)}: neither key opens it`)]);
    expect(r.lines.some((l) => l.startsWith('KEEP EVERY OLD KEY'))).toBe(true);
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

dbTest('what is no sealed value counts as unreadable, a JSON null too, and stays as it is', async () => {
  const one = await rig.run();
  for (const [i, odd] of NOT_SEALED.entries()) await pg`INSERT INTO apps (id, org_id, slug, source, port, access_mode, access_secret_enc)
    VALUES (${id(10 + i)}, ${rig.org}, ${`rk${10 + i}-${process.pid}`}, ${pg.json({ kind: 'image', image: 'x' })}, 80, 'token', ${JSON.stringify(odd)}::text::jsonb)`;
  const was = await rows(), r = await rig.run();
  expect([r.code, r.n.unreadable - one.n.unreadable, own(r.lines).length, await rows()]).toEqual([1, NOT_SEALED.length, NOT_SEALED.length, was]);
}, 30_000);

dbTest('a row with a number that would come back as another one is left alone, named and counted, and the others are done', async () => {
  const text = (n: number) => pg`SELECT access_secret_enc::text AS enc FROM apps WHERE id = ${id(n)}`.then((r) => r[0]!.enc as string);
  await pg`UPDATE apps SET access_secret_enc = access_secret_enc || '{"beside": 9007199254740993}' WHERE id = ${id(2)}`;
  const was = await text(2), r = await rig.run();
  expect([r.code, more(r), await text(2)]).toEqual([1, [2, 1, 0], was]);
  expect(new Set(own(r.lines))).toEqual(new Set([`FAILED app-access ${id(2)}: something in it, like a number of more than 15 digits, would not be written as it is there, so nothing of the row was`]));
  expect(await readable()).toEqual(['secret-1', null, 'secret-3', null]);
}, 30_000);

dbTest('an error is told by what it is, never by its message, which can have the row in it', async () => {
  const name = `rk_quotes_${process.pid}`, sealed = (await rows())[1]!.access_secret_enc.c;
  await pg.unsafe(`CREATE FUNCTION ${name}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'row: % %', OLD.access_secret_enc, NEW.access_secret_enc USING ERRCODE = TG_ARGV[0]; END $$`);
  try {
    for (const [code, words] of [['P0001', 'an error that this command has no name for, so it does not show it'], ['57014', 'statement timeout (57014)']]) {
      await pg.unsafe(`CREATE OR REPLACE TRIGGER ${name} BEFORE UPDATE ON apps FOR EACH ROW WHEN (NEW.id = '${id(2)}') EXECUTE FUNCTION ${name}('${code}')`);
      const r = await rig.run();
      expect([r.code, new Set(own(r.lines)), `${r.lines}${r.err}`.includes(sealed)]).toEqual([1, new Set([`FAILED app-access ${id(2)}: ${words}`]), false]);
    }
  } finally { await pg.unsafe(`DROP FUNCTION ${name} CASCADE`); }
  // One that nobody catches: the database is not there.
  const r = await rig.run([], { ...KEYS.rotating, PT_DATABASE_URL_GLOBAL: 'postgres://someone:a-password@127.0.0.1:1/x' });
  expect([r.code, r.err.trim().split('\n').at(-1), `${r.lines}${r.err}`.includes('a-password')]).toEqual([3, 'STOPPED: connection refused (ECONNREFUSED)', false]);
  // Or its address is none.
  for (const which of ['PT_DATABASE_URL_GLOBAL', 'DATABASE_URL']) {
    const bad = await rig.run([], { ...KEYS.rotating, [which]: 'postgres://someone:a-password@127.0.0.1:not-a-port/x' });
    expect([which, bad.code, bad.err.trim(), `${bad.lines}${bad.err}`.includes('a-password')]).toEqual([which, 3, 'STOPPED: an error before anything was read. Is DATABASE_URL right?', false]);
  }
}, 60_000);

dbTest('it says which key is which first, so that two that were not swapped are seen', async () => {
  const fp = (key: string) => secretsKeyId(parseSecretKeys({ PT_SECRETS_KEY: key })), { PT_SECRETS_KEY: now, PT_SECRETS_PREVIOUS_KEY: before } = KEYS.rotating;
  const head = async (keys: Record<string, string>) => (await rig.run(['--dry-run'], keys)).lines[0];
  expect(await head(KEYS.rotating)).toBe(`PT_SECRETS_KEY is ${fp(now)}, PT_SECRETS_PREVIOUS_KEY is ${fp(before)}`);
  expect(await head({ PT_SECRETS_KEY: before, PT_SECRETS_PREVIOUS_KEY: now })).toBe(`PT_SECRETS_KEY is ${fp(before)}, PT_SECRETS_PREVIOUS_KEY is ${fp(now)}`);
}, 30_000);
