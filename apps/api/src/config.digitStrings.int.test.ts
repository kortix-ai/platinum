// A STRING CONFIG VALUE MUST COME BACK AS THE SAME STRING.
//
// app_config.value is jsonb. The postgres driver decodes jsonb itself, and the
// column used to JSON.parse the decoded value again, so a string that happened
// to look like JSON changed type on the way back: runners.github_app_id stored
// as "123456" loaded as the number 123456, was refused as "expected a string",
// and the key fell back to its empty default, leaving Runners off.

import { expect, afterAll } from 'bun:test';
import { sql, eq } from 'drizzle-orm';
import { dbTest, DB_READY } from './test/integration';
import { db } from './db/client';
import { appConfig } from './db/schema';
import { loadConfig, setConfig, cfgString, cfgNumber, rejectedConfigKeys, K } from './config';

const RUNNERS_APP_ID = 'runners.github_app_id';
const GITHUB_APP_ID = 'github.app_id';
const RATE = K.SPAWN_ORG_RATE_PER_S;
const KEYS = [RUNNERS_APP_ID, GITHUB_APP_ID, RATE];

async function clear() {
  await db.execute(sql`DELETE FROM app_config WHERE key IN (${RUNNERS_APP_ID}, ${GITHUB_APP_ID}, ${RATE})`);
  await loadConfig();
}

afterAll(async () => { if (DB_READY) await clear(); });

dbTest('a digits-only string key round-trips through setConfig and loadConfig', async () => {
  await clear();
  await setConfig(RUNNERS_APP_ID, '123456', 'cfg-digits-test');
  await setConfig(GITHUB_APP_ID, '0042', 'cfg-digits-test');
  await loadConfig();

  expect(cfgString(RUNNERS_APP_ID)).toBe('123456');
  expect(cfgString(GITHUB_APP_ID)).toBe('0042');
  expect(rejectedConfigKeys()).not.toContain(RUNNERS_APP_ID);
  expect(rejectedConfigKeys()).not.toContain(GITHUB_APP_ID);

  // The row itself is a jsonb string, and the typed read hands back a string.
  const [row] = await db.select().from(appConfig).where(eq(appConfig.key, RUNNERS_APP_ID));
  expect(row.value).toBe('123456');
  const [{ t }] = await db.execute<{ t: string }>(sql`SELECT jsonb_typeof(value) AS t FROM app_config WHERE key = ${RUNNERS_APP_ID}`);
  expect(t).toBe('string');
});

dbTest('a row written as a jsonb string by hand loads as that string', async () => {
  await clear();
  await db.execute(sql`
    INSERT INTO app_config (key, value, updated_by, updated_at)
    VALUES (${RUNNERS_APP_ID}, '"1"'::jsonb, 'cfg-digits-test', now())
  `);
  await loadConfig();
  expect(cfgString(RUNNERS_APP_ID)).toBe('1');
  expect(rejectedConfigKeys()).not.toContain(RUNNERS_APP_ID);
});

dbTest('non-numeric strings and real numbers still load', async () => {
  await clear();
  await setConfig(RUNNERS_APP_ID, 'Iv1.abc123', 'cfg-digits-test');
  await setConfig(RATE, 250, 'cfg-digits-test');
  await loadConfig();
  expect(cfgString(RUNNERS_APP_ID)).toBe('Iv1.abc123');
  expect(cfgNumber(RATE)).toBe(250);
  const [row] = await db.select().from(appConfig).where(eq(appConfig.key, RATE));
  expect(row.value).toBe(250);
  for (const k of KEYS) expect(rejectedConfigKeys()).not.toContain(k);
});

dbTest('number and boolean rows stored as jsonb strings still load as their type', async () => {
  // Rows written text-then-cast ('"250"'::jsonb) loaded only because the old
  // column parsed strings twice; they must keep loading.
  await clear();
  await db.execute(sql`
    INSERT INTO app_config (key, value, updated_by, updated_at)
    VALUES (${RATE}, '"250"'::jsonb, 'cfg-digits-test', now())
  `);
  await loadConfig();
  expect(cfgNumber(RATE)).toBe(250);
  expect(rejectedConfigKeys()).not.toContain(RATE);
});
