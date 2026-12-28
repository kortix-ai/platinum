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
  expect(first.said).toEqual(['rekeyed alt_1', 'rekeyed alt_2', '2 rekeyed, 0 were under PT_SECRETS_KEY, 0 raced, 0 failed (of 2)', 'still sealed under PT_SECRETS_PREVIOUS_KEY: 0']);
  expect(await opens({ PT_SECRETS_KEY: NEW })).toEqual({ alt_1: to(1), alt_2: to(2) });
  const after = await rows();
  expect(after.map((r) => ({ ...r, secret_enc: 0 }))).toEqual(before.map((r) => ({ ...r, secret_enc: 0 })));
  const second = await rekey();
  expect([second.code, second.said[0]]).toEqual([0, '0 rekeyed, 2 were under PT_SECRETS_KEY, 0 raced, 0 failed (of 2)']);
  expect(await rows()).toEqual(after);
}, 60_000);

dbTest('a row that neither key opens is told, left as it is, and fails the run; the others are sealed again', async () => {
  // The ciphertext of another row, which is bound to that one.
  await add('alt_3', 3, x.sealTo(to(1), { id: 'alt_1', orgId: org }));
  const [, , was] = await rows(), r = await rekey();
  expect([r.code, r.said]).toEqual([1, ['rekeyed alt_1', 'rekeyed alt_2', 'FAILED alt_3: neither key opens it', '2 rekeyed, 0 were under PT_SECRETS_KEY, 0 raced, 1 failed (of 3)', 'still sealed under PT_SECRETS_PREVIOUS_KEY: 0']]);
  expect((await rows())[2]).toEqual(was);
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
  expect([r.code, r.said]).toEqual([0, ['raced alt_1: changed or deleted since it was read, left as it is', 'rekeyed alt_2', '1 rekeyed, 0 were under PT_SECRETS_KEY, 1 raced, 0 failed (of 2)', 'still sealed under PT_SECRETS_PREVIOUS_KEY: 1 (run it again before the key is removed)']]);
  await rekey();
  expect(await opens({ PT_SECRETS_KEY: NEW })).toEqual({ alt_1: to(9), alt_2: to(2) });
}, 60_000);
