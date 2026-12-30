// What the database holds of log targets by itself, whatever the code does. Run: bun test src/apps/logTargetTables.int.test.ts
import { afterAll, beforeAll, expect, test } from 'bun:test';
import postgres from 'postgres';

const url = process.env.DATABASE_URL;
const pg = url ? postgres(url, { max: 1, onnotice: () => {} }) : null!;
const org = `org_alt_${Date.now()}`, app = `app_${org}`;
const t = test.skipIf(!url);
const target = (id: string, slot: number, more: { org?: string; app?: string | null; format?: string } = {}) =>
  pg`INSERT INTO app_log_targets (id, org_id, slot, app_id, format, host, secret_enc) VALUES (${`${id}_${org}`}, ${more.org ?? org}, ${slot}, ${more.app ?? null}, ${more.format ?? 'otlp'}, 'logs.example.test', '{"v": 2, "n": "x", "c": "x"}'::jsonb)`;
const code = (p: Promise<unknown>) => p.then(() => 'taken', (e) => e.constraint_name ?? e.code);
const clear = async () => { await pg`DELETE FROM app_log_targets WHERE org_id LIKE ${`${org}%`}`; await pg`DELETE FROM app_log_target_state WHERE org_id = ${org}`; await pg`DELETE FROM apps WHERE org_id = ${org}`; await pg`DELETE FROM bauth_organization WHERE id = ${org}`; };

beforeAll(async () => {
  if (!url) return;
  await pg`INSERT INTO bauth_organization (id, name, slug) VALUES (${org}, 'log targets', ${org})`;
  await pg`INSERT INTO apps (id, org_id, slug, source, port) VALUES (${app}, ${org}, ${app.toLowerCase().replaceAll('_', '-')}, '{"kind": "image", "image": "x"}'::jsonb, 80)`;
});
afterAll(async () => { if (url) { await clear(); await pg.end(); } });

t('an organization has three targets at most, and no limit is shared', async () => {
  for (const slot of [1, 2, 3]) expect(await code(target(`a${slot}`, slot))).toBe('taken');
  expect(await code(target('a4', 4))).toBe('app_log_targets_slot_check');
  expect(await code(target('a0', 0))).toBe('app_log_targets_slot_check');
  expect(await code(target('a5', 3))).toBe('app_log_targets_slot_uniq');
  expect(await code(target('b1', 1, { org: `${org}_other` }))).toBe('taken');
});

t('a target has a format that is known, and is of an app that is there or of all', async () => {
  await pg`DELETE FROM app_log_targets WHERE org_id = ${org}`;
  expect(await code(target('c1', 1, { format: 'syslog' }))).toBe('app_log_targets_format_check');
  expect(await code(target('c1', 1, { app: 'app_nobody' }))).toBe('app_log_targets_app_id_apps_id_fk');
  expect(await code(target('c1', 1, { app }))).toBe('taken');
  expect(await code(target('c2', 2))).toBe('taken');
  // It goes with its app, and one of all apps stays.
  await pg`DELETE FROM apps WHERE id = ${app}`;
  expect((await pg`SELECT id FROM app_log_targets WHERE org_id = ${org}`).map((r) => r.id)).toEqual([`c2_${org}`]);
});

t('a box has one row for a target, written over', async () => {
  const say = (box: string, status: string) => pg`INSERT INTO app_log_target_state (target_id, box, org_id, rev, status, since) VALUES (${`c2_${org}`}, ${box}, ${org}, 1, ${status}, now())
    ON CONFLICT (target_id, box) DO UPDATE SET status = excluded.status`;
  await say('one', 'ok'); await say('two', 'ok'); await say('one', 'failing');
  expect((await pg`SELECT box, status FROM app_log_target_state WHERE org_id = ${org} ORDER BY box`).map((r) => `${r.box} ${r.status}`)).toEqual(['one failing', 'two ok']);
});
