// The script as an operator runs it, on a control plane of a region: app_log_targets is a global table, and the role there
// may not write its local copy (scripts/regional-grants.ts). Run: bun test scripts/rekey-log-targets.int.test.ts
import { afterAll, beforeAll, beforeEach, expect } from 'bun:test';
import { url } from '../src/db/client';
import { cleanupOrg, makeOrg } from '../src/test/factories';
import { DB_READY, dbTest, intPg } from '../src/test/integration';

const OLD = 'ab'.repeat(32), NEW = 'cd'.repeat(32), rotating = { PT_SECRETS_KEY: NEW, PT_SECRETS_PREVIOUS_KEY: OLD };
process.env.PT_SECRETS_KEY = OLD;   // this process seals the rows
const pg = intPg(3), role = `pt_regional_rekey_${process.pid}`, password = 'regional-rekey-test';
const regional = new URL(url);
regional.username = role; regional.password = password;
const to = (n: number) => ({ url: `https://logs.example.test/in?key=in-the-url-${n}`, headers: { authorization: `Bearer the-token-${n}` } });
let x: typeof import('../src/apps/logTargets'), org = '';

async function child(args: string[], keys: Record<string, string>) {
  const { PT_SECRETS_KEY: _, PT_SECRETS_PREVIOUS_KEY: __, ...env } = process.env;
  const c = Bun.spawn([process.execPath, ...args], { cwd: `${import.meta.dir}/..`, stdout: 'pipe', stderr: 'pipe', env: { ...env, DATABASE_URL: regional.toString(), PT_DATABASE_URL_GLOBAL: url, PT_REGION: 'us-east', PT_HOME_REGION: 'eu-west', ...keys } });
  const [out, err, code] = await Promise.all([new Response(c.stdout).text(), new Response(c.stderr).text(), c.exited]);
  return { code, err, out, said: out.trim().split('\n').filter((l) => !l.startsWith('[db] ')) };
}
const rekey = (keys: Record<string, string> = rotating) => child(['scripts/rekey-log-targets.ts'], keys);
/** What a control plane with only these keys opens: the address of each row, or null. */
async function opens(keys: Record<string, string>): Promise<Record<string, unknown>> {
  const { out, err } = await child(['-e', `
    const { openTo } = await import('./src/apps/logTargets'), { appLogTargets } = await import('./src/apps/schema'), { dbGlobal } = await import('./src/db/global');
    console.log('OPENS' + JSON.stringify(Object.fromEntries((await dbGlobal.select().from(appLogTargets)).map((t) => [t.id, openTo(t)]))));
    process.exit(0);`], keys);
  const line = out.split('\n').find((l) => l.startsWith('OPENS'));
  if (!line) throw new Error(err.slice(-500));
  return JSON.parse(line.slice(5));
}
const COUNTS = ([current, raced, failed, unreadable]: [number, number, number, number]) => `rekeyed, ${current} were under PT_SECRETS_KEY, ${raced} raced, ${failed} failed, ${unreadable} that neither key opens`;
const DONE = 'PT_SECRETS_KEY opens every log target. This says nothing of what else is sealed under the previous key';
const KEEP = (n: number) => `KEEP EVERY OLD KEY: ${n} cannot be read here. Is PT_SECRETS_PREVIOUS_KEY the key that was there before? If it is, only their owners can set these again`;
const rows = () => pg`SELECT id, rev, updated_at, secret_enc FROM app_log_targets WHERE org_id = ${org} ORDER BY id`;
const add = (id: string, slot: number, sealed: object) => pg`INSERT INTO app_log_targets (id, org_id, slot, format, host, header_names, secret_enc) VALUES (${id}, ${org}, ${slot}, 'jsonl', 'logs.example.test', '["authorization"]'::jsonb, ${pg.json(sealed as any)})`;

beforeAll(async () => {
  if (!DB_READY) return;
  x = await import('../src/apps/logTargets');
  org = await makeOrg(pg);
  await pg.unsafe(`CREATE ROLE ${role} LOGIN PASSWORD '${password}'; GRANT USAGE ON SCHEMA public TO ${role}; GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO ${role}`);
  const revoke = Bun.spawnSync([process.execPath, `${import.meta.dir}/regional-grants.ts`, 'revoke', role], { stdout: 'pipe', stderr: 'pipe' });
  if (revoke.exitCode) throw new Error(`regional-grants failed: ${revoke.stderr}`);
  await pg.unsafe(revoke.stdout.toString());
});
beforeEach(async () => {
  if (!DB_READY) return;
  await pg`DELETE FROM app_log_targets WHERE org_id = ${org}`;
  for (const n of [1, 2]) await add(`alt_${n}`, n, x.sealTo(to(n), { id: `alt_${n}`, orgId: org }));
});
afterAll(async () => {
  if (DB_READY) {
    await pg`DELETE FROM app_log_targets WHERE org_id = ${org}`;
    await cleanupOrg(pg, org);
    await pg.unsafe(`DROP OWNED BY ${role}; DROP ROLE ${role}`);
  }
  await pg.end();
});

dbTest('every address opens under the new key alone after one run, is the same, and is not said; a second run changes nothing', async () => {
  const before = await rows();
  // What it is for: without it no target has an address once the old key is gone.
  expect(await opens({ PT_SECRETS_KEY: NEW })).toEqual({ alt_1: null, alt_2: null });
  const first = await rekey();
  expect([first.code, first.err]).toEqual([0, '']);
  expect(first.said).toEqual(['rekeyed alt_1', 'rekeyed alt_2', `2 log targets: 2 ${COUNTS([0, 0, 0, 0])}`, DONE]);
  expect(await opens({ PT_SECRETS_KEY: NEW })).toEqual({ alt_1: to(1), alt_2: to(2) });
  const after = await rows();
  expect(after.map((r) => ({ ...r, secret_enc: 0 }))).toEqual(before.map((r) => ({ ...r, secret_enc: 0 })));
  const second = await rekey();
  expect([second.code, second.said]).toEqual([0, [`2 log targets: 0 ${COUNTS([2, 0, 0, 0])}`, DONE]]);
  expect(await rows()).toEqual(after);
}, 60_000);

dbTest('a row that neither key opens is told, left as it is, and fails the run, which says to keep the keys; the others are sealed again', async () => {
  // The ciphertext of another row, which is bound to that one.
  await add('alt_3', 3, x.sealTo(to(1), { id: 'alt_1', orgId: org }));
  const [, , was] = await rows(), r = await rekey();
  expect([r.code, r.said]).toEqual([1, ['rekeyed alt_1', 'rekeyed alt_2', 'UNREADABLE alt_3: neither key opens it', `3 log targets: 2 ${COUNTS([0, 0, 0, 1])}`, KEEP(1)]]);
  expect((await rows())[2]).toEqual(was);
}, 60_000);

dbTest('with a previous key that is not the one from before, or with none, nothing is changed, and it never says that a key may go', async () => {
  const before = await rows();
  const [wrong, none] = await Promise.all([rekey({ PT_SECRETS_KEY: NEW, PT_SECRETS_PREVIOUS_KEY: 'ef'.repeat(32) }), rekey({ PT_SECRETS_KEY: NEW })]);
  const says = ['UNREADABLE alt_1: neither key opens it', 'UNREADABLE alt_2: neither key opens it', `2 log targets: 0 ${COUNTS([0, 0, 0, 2])}`, KEEP(2)];
  expect([wrong.code, wrong.said]).toEqual([1, says]);
  expect([none.code, none.said]).toEqual([1, ['PT_SECRETS_PREVIOUS_KEY is not set: this only looks whether PT_SECRETS_KEY opens every row', ...says]]);
  expect(await rows()).toEqual(before);
}, 60_000);

dbTest('more rows than are read at once are all sealed again, each once', async () => {
  await add('alt_3', 3, x.sealTo(to(3), { id: 'alt_3', orgId: org }));
  for (const size of ['1', '2', '3']) {
    await pg`UPDATE app_log_targets SET secret_enc = CASE id WHEN 'alt_1' THEN ${pg.json(x.sealTo(to(1), { id: 'alt_1', orgId: org }) as any)} WHEN 'alt_2' THEN ${pg.json(x.sealTo(to(2), { id: 'alt_2', orgId: org }) as any)} ELSE ${pg.json(x.sealTo(to(3), { id: 'alt_3', orgId: org }) as any)} END WHERE org_id = ${org}`;
    const r = await rekey({ ...rotating, REKEY_PAGE: size });
    expect([size, r.said]).toEqual([size, ['rekeyed alt_1', 'rekeyed alt_2', 'rekeyed alt_3', `3 log targets: 3 ${COUNTS([0, 0, 0, 0])}`, DONE]]);
  }
}, 60_000);

dbTest('a target that its owner changes meanwhile keeps the change', async () => {
  const change = await pg.reserve();
  let running: ReturnType<typeof rekey> | undefined;
  try {
    await change`BEGIN`;
    await change`UPDATE app_log_targets SET rev = rev + 1, secret_enc = ${pg.json(x.sealTo(to(9), { id: 'alt_1', orgId: org }) as any)} WHERE id = 'alt_1'`;
    running = rekey();
    // The script has read the row as it was, and waits to write it.
    for (let i = 0; ; i++) {
      const [{ n }] = await pg`SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND query ILIKE 'update "app_log_targets"%'` as any;
      if (n) break;
      if (i > 200) throw new Error('the script never came to write the row');
      await Bun.sleep(100);
    }
    await change`COMMIT`;
  } catch (e) { await change`ROLLBACK`; throw e; } finally { change.release(); }
  const r = await running;
  expect([r.code, r.said]).toEqual([1, ['raced alt_1: changed or deleted since it was read, left as it is', 'rekeyed alt_2', `2 log targets: 1 ${COUNTS([0, 1, 0, 0])}`, 'KEEP THE PREVIOUS KEY: 1 may still be sealed under it. Run this again']]);
  await rekey();
  expect(await opens({ PT_SECRETS_KEY: NEW })).toEqual({ alt_1: to(9), alt_2: to(2) });
}, 60_000);

dbTest('an error of the database is told by its code, never by its message, which can have the row in it', async () => {
  const name = `rekey_quotes_${process.pid}`, before = await rows();
  await pg.unsafe(`CREATE FUNCTION ${name}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'row: % %', OLD.secret_enc, NEW.secret_enc USING ERRCODE = '57014'; END $$;
    CREATE TRIGGER ${name} BEFORE UPDATE ON app_log_targets FOR EACH ROW WHEN (NEW.id = 'alt_1') EXECUTE FUNCTION ${name}()`);
  try {
    const r = await rekey();
    expect([r.code, r.said]).toEqual([1, ['FAILED alt_1: an error with the code 57014. Its message can quote the row, so it is not shown', 'rekeyed alt_2', `2 log targets: 1 ${COUNTS([0, 0, 1, 0])}`, 'KEEP THE PREVIOUS KEY: 1 may still be sealed under it. Run this again']]);
    expect(['row: ', '"n"', (before[0]!.secret_enc as any).c].filter((s) => `${r.out}${r.err}`.includes(s))).toEqual([]);
  } finally { await pg.unsafe(`DROP FUNCTION ${name} CASCADE`); }
  // Nor is one that nobody catches, or a key that is none.
  const away = await rekey({ ...rotating, PT_DATABASE_URL_GLOBAL: 'postgres://someone:a-password@127.0.0.1:1/x' });
  expect([away.code, away.err.trim().split('\n').at(-1), `${away.out}${away.err}`.includes('a-password')]).toEqual([3, 'STOPPED: an error with the code ECONNREFUSED. Its message can quote the row, so it is not shown', false]);
  for (const which of ['PT_DATABASE_URL_GLOBAL', 'DATABASE_URL']) {
    const wrong = await rekey({ ...rotating, [which]: 'postgres://someone:a-password@127.0.0.1:not-a-port/x' });
    expect([which, wrong.code, wrong.err.startsWith('STOPPED: an error'), `${wrong.out}${wrong.err}`.includes('a-password')]).toEqual([which, 3, true, false]);
  }
  const none = await rekey({ PT_SECRETS_KEY: 'short' });
  expect([none.code, none.err.trim()]).toEqual([2, 'PT_SECRETS_KEY is missing, or one of the two keys is not 64 hex digits, or both are the same']);
}, 60_000);
