import { expect, test } from 'bun:test';
import { getTableColumns, getTableName, is } from 'drizzle-orm';
import { PgTable } from 'drizzle-orm/pg-core';
import * as agents from '../agents/schema';
import * as apps from '../apps/schema';
import * as browsers from '../browsers/schema';
import * as schema from '../db/schema';
import { ownerOf } from '../db/ownership';
import { SEALED, kinds } from './rekey';

/** Sealed with the keyring of organizations' secrets and not with PT_SECRETS_KEY: scripts/rewrap-secrets.ts. */
const KEYRING = ['org_secret_versions.value_enc', 'volume_sources.keys_enc', 'chatgpt_logins.device_enc', 'chatgpt_logins.refresh_enc'];

test('every column with something sealed is known, so that none is forgotten when the key is replaced', () => {
  const tables = [schema, agents, apps, browsers].flatMap((s) => Object.values(s).filter((t) => is(t, PgTable)) as PgTable[]);
  const sealed = new Set(tables.flatMap((t) => Object.values(getTableColumns(t)).filter((c) => c.name.endsWith('_enc')).map((c) => `${getTableName(t)}.${c.name}`)));
  expect(sealed.size).toBeGreaterThan(15);
  expect([...sealed].filter((c) => !(c in SEALED) && !KEYRING.includes(c))).toEqual([]);
});

/** Every call that seals something, by file, and where what it makes is stored. One more, or one elsewhere, has to be named here. */
const CALLS: Record<string, [calls: number, ...places: string[]]> = {
  'agents/service.ts': [4, 'agent_sessions.env_enc', 'agent_sessions.worker_token_enc', 'agent_sessions.worker_preview_token_enc'],
  'api/apps.ts': [5, 'apps.source', 'app_deployments.source', 'apps.access_secret_enc', 'git_connections.token_enc', 'apps.runtime_env', 'apps.build_env', 'app_deployments.env_snapshot', 'app_deployments.build_env'],
  // Read, and written by none yet.
  'api/appProjects.ts': [0, 'app_projects.runtime_env', 'app_projects.build_env'],
  'api/providers.ts': [1, 'cloud_providers.secrets_enc'],
  'api/webhooks.ts': [1, 'webhooks.secret_enc'],
  'apps/env.ts': [1, 'apps.previews'],
  'apps/imageLogin.ts': [1, 'apps.source'],
  'apps/logTargets.ts': [1, 'app_log_targets.secret_enc'],
  'buildToken.ts': [1, 'host_commands.payload'],
  'browsers/captcha.ts': [1, 'browser_captcha_solves.solution_enc'],
  'browsers/credentials.ts': [1, 'browser_credentials.secret_enc'],
  'browsers/profileArchive.ts': [1, 'browser_profiles.archives'],
  'browsers/profiles.ts': [2, 'browser_profiles.state_enc', 'browser_profiles.archives'],
  'browsers/proxy.ts': [1, 'browsers.proxy_enc'],
  'browsers/recordingSeal.ts': [1, 'browser_recordings.key_enc'],
  'browsers/recordingCollect.ts': [1, 'browser_recordings.key_enc'],
  'browsers/service.ts': [1, 'browsers.proxy_enc'],
  'browsers/signingKeys.ts': [2, 'browser_signing_keys.private_key_enc'],
  'webhookSecret.ts': [2, 'webhooks.secret_enc'],
};
test('so is every call that seals something, as what it makes can be inside of any JSON', async () => {
  const src = `${import.meta.dir}/..`, found: Record<string, number> = {};
  for (const f of new Bun.Glob('**/*.ts').scanSync(src)) {
    if (/\.test\.ts$|testRig|fixture|\.bench\.ts$/.test(f) || f === 'secrets.ts' || f.startsWith('rekey/')) continue;
    const code = (await Bun.file(`${src}/${f}`).text()).replace(/^\s*(\/\/|\*|\/\*).*$/gm, '');
    const calls = code.match(/(?<!function )\b(encrypt|encryptJson|encryptWithAad|sealEnv|sealDataKey|sealUpstream|sealWebhookSecret)\(/g)?.length;
    if (calls) found[f] = calls;
  }
  expect(found).toEqual(Object.fromEntries(Object.entries(CALLS).filter(([, [n]]) => n).map(([f, [n]]) => [f, n])));
  expect(new Set(Object.values(CALLS).flatMap(([, ...places]) => places))).toEqual(new Set(Object.keys(SEALED)));
});

test('each kind names places that are there and nobody else does, and writes where its table is owned', async () => {
  const all = await kinds(), places = all.flatMap((k) => k.places);
  expect(all.map((k) => k.name)).toContain('app-access');
  expect([new Set(all.map((k) => k.name)).size, new Set(places).size]).toEqual([all.length, places.length]);
  for (const k of all) {
    const table = getTableName(k.table);
    expect(k.sealed.map((c) => `${table}.${k.columns[c]!.name}`).sort()).toEqual([...k.places].sort());
    expect(k.places.filter((p) => SEALED[p] !== null)).toEqual([]);
    expect([k.name, k.scope]).toEqual([k.name, ownerOf(table)]);
  }
  // And every place that is this command's to do has one: a run says of none that it cannot do it.
  expect(Object.keys(SEALED).filter((p) => SEALED[p] === null && !places.includes(p))).toEqual([]);
});
