import { afterAll, beforeAll, expect } from 'bun:test';
import type postgres from 'postgres';
import { url } from '../src/db/client';
import { DB_READY, dbTest, intPg } from '../src/test/integration';
import { makeOrg, cleanupOrg } from '../src/test/factories';
import { encrypt, decrypt } from '../src/secrets';

// scripts/backfill-webhook-enc.ts says "run on the CP". webhooks is a GLOBAL
// table (src/db/ownership.ts): on a regional control plane its copy is
// read-only for the application role (scripts/regional-grants.ts), so the
// script's UPDATE through `db` died there with 42501 on the first row
// (security review: "backfill/verify-webhook-enc use db not dbGlobal"). The
// verifier only reads, and reads of a global table through `db` are the
// established pattern (src/db/global.ts), so it is left as it is.
//
// Same rig as src/requestMeter.regional.int.test.ts: the script runs in a
// child whose DATABASE_URL is a role carrying the real REVOKEs, with
// PT_DATABASE_URL_GLOBAL naming the owner URL.

let pg: ReturnType<typeof postgres> | null = null;
let org = '';
const role = `pt_regional_whenc_${process.pid}`;
const password = 'regional-whenc-test';
const hook = `wh_backfill_${process.pid}_${Date.now().toString(36)}`;
const SECRETS_KEY = 'ab'.repeat(32);
process.env.PT_SECRETS_KEY = SECRETS_KEY;   // this process seals the legacy fixtures below
const FLAG = 'flags.webhook_secret_aad';
const legacyHook = `${hook}_legacy`;
const otherHook = `${hook}_other`;
const LEGACY_FIXTURE = 'legacy-encrypted-secret-00001';

function regionalUrl(): string {
  const u = new URL(url);
  u.username = role;
  u.password = password;
  return u.toString();
}

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  org = await makeOrg(pg);
  // A legacy row: plaintext secret, nothing encrypted yet.
  await pg`INSERT INTO webhooks (id, org_id, url, secret, events)
           VALUES (${hook}, ${org}, 'https://example.test/hook', 'legacy-plaintext-secret-0001', '[]'::jsonb)`;
  await pg.unsafe(`DROP ROLE IF EXISTS ${role}`).catch(() => {});
  await pg.unsafe(`CREATE ROLE ${role} LOGIN PASSWORD '${password}'`);
  await pg.unsafe(`GRANT USAGE ON SCHEMA public TO ${role}`);
  await pg.unsafe(`GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO ${role}`);
  const grants = Bun.spawnSync([process.execPath, new URL('./regional-grants.ts', import.meta.url).pathname, 'revoke', role],
    { stdout: 'pipe', stderr: 'pipe' });
  if (grants.exitCode !== 0) throw new Error(`regional-grants failed: ${grants.stderr.toString()}`);
  await pg.unsafe(grants.stdout.toString());
});

afterAll(async () => {
  if (!pg) return;
  await pg`DELETE FROM app_config WHERE key = ${FLAG}`;
  await pg`DELETE FROM webhooks WHERE id IN (${hook}, ${legacyHook}, ${otherHook})`;
  await cleanupOrg(pg, org);
  await pg.unsafe(`DROP OWNED BY ${role}`).catch(() => {});
  await pg.unsafe(`DROP ROLE IF EXISTS ${role}`).catch(() => {});
  await pg.end();
});

dbTest('the backfill encrypts a legacy webhook secret when run on a regional control plane', async () => {
  const child = Bun.spawn([process.execPath, new URL('./backfill-webhook-enc.ts', import.meta.url).pathname], {
    env: {
      ...process.env,
      DATABASE_URL: regionalUrl(),
      PT_DATABASE_URL_GLOBAL: url,
      PT_REGION: 'us-east',
      PT_HOME_REGION: 'eu-west',
      PT_SECRETS_KEY: SECRETS_KEY,
    },
    stdout: 'pipe', stderr: 'pipe',
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited,
  ]);
  // On failure, show the database's own reason (42501 before the fix).
  const why = /(?:PostgresError|error): [^\n]*/.exec(stderr)?.[0] ?? stderr.slice(-300);
  expect({ code, why: code === 0 ? null : why }).toEqual({ code: 0, why: null });
  expect(stdout).toContain(`encrypted ${hook}`);
  const [row] = await pg!`SELECT secret, secret_enc FROM webhooks WHERE id = ${hook}`;
  expect(row.secret).toBeNull();
  expect(row.secret_enc).not.toBeNull();
}, 60_000);

// ── flags.webhook_secret_aad: legacy rows to the row-bound v2 format ─────────
//
// The webhook secret ciphertext had no AAD, so a DB writer could move one
// webhook's secret into another (api/webhooks.secretaad.int.test.ts). New rows
// are bound once the flag is on; rows written before stay `{n,c}` until this
// script re-encrypts them. Same regional rig: it must write through dbGlobal.
// Observed only through the scripts themselves and the previous build's
// decrypt(), so these run unchanged against a tree without the change.

async function run(script: string, args: string[] = []): Promise<{ code: number; stdout: string; why: string | null }> {
  const child = Bun.spawn([process.execPath, new URL(script, import.meta.url).pathname, ...args], {
    env: {
      ...process.env,
      DATABASE_URL: regionalUrl(),
      PT_DATABASE_URL_GLOBAL: url,
      PT_REGION: 'us-east',
      PT_HOME_REGION: 'eu-west',
      PT_SECRETS_KEY: SECRETS_KEY,
    },
    stdout: 'pipe', stderr: 'pipe',
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited,
  ]);
  return { code, stdout, why: code === 0 ? null : (/(?:PostgresError|error): [^\n]*/.exec(stderr)?.[0] ?? (stderr || stdout).slice(-300)) };
}

async function setFlag(on: boolean | null): Promise<void> {
  if (on === null) await pg!`DELETE FROM app_config WHERE key = ${FLAG}`;
  else await pg!`INSERT INTO app_config (key, value, updated_by, updated_at)
                 VALUES (${FLAG}, ${pg!.json(on)}, 'backfill-webhook-enc.int', now())
                 ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`;
}

async function enc(id: string): Promise<any> {
  const [row] = await pg!`SELECT secret_enc FROM webhooks WHERE id = ${id}`;
  return row.secret_enc;
}

// verify-webhook-enc.ts's verdict for one row.
async function verified(id: string): Promise<any> {
  const r = await run('./verify-webhook-enc.ts');
  expect({ code: r.code, why: r.why }).toEqual({ code: 0, why: null });
  const line = r.stdout.split('\n').find((l) => l.includes(`"id":"${id}"`));
  return JSON.parse(line!);
}

dbTest('flag off: a legacy encrypted row is left exactly as the previous build reads it', async () => {
  await pg!`INSERT INTO webhooks (id, org_id, url, secret_enc, events)
            VALUES (${legacyHook}, ${org}, 'https://example.test/legacy', ${pg!.json(encrypt(LEGACY_FIXTURE))}, '[]'::jsonb)`;
  const before = await enc(legacyHook);
  await setFlag(null);
  const r = await run('./backfill-webhook-enc.ts');
  expect({ code: r.code, why: r.why }).toEqual({ code: 0, why: null });
  expect(r.stdout).not.toContain(legacyHook);
  expect(await enc(legacyHook)).toEqual(before);
}, 60_000);

dbTest('flag on: the backfill re-encrypts a legacy row to v2 through the global DB, once', async () => {
  await setFlag(true);
  const first = await run('./backfill-webhook-enc.ts');
  expect({ code: first.code, why: first.why }).toEqual({ code: 0, why: null });
  expect(first.stdout).toContain(`reencrypted ${legacyHook}`);
  const v2 = await enc(legacyHook);
  expect(Object.keys(v2).sort()).toEqual(['c', 'n', 'v']);
  expect(v2.v).toBe(2);
  // The previous build's context-free decrypt() cannot open it: this is why
  // the flag waits for every control plane to run the reader.
  expect(() => decrypt(v2)).toThrow();
  // The current reader opens it, for this row.
  expect(await verified(legacyHook)).toMatchObject({ format: 2, decryptOk: true, secretLen: LEGACY_FIXTURE.length });

  // Idempotent: nothing left to do, the row is not rewritten.
  const second = await run('./backfill-webhook-enc.ts');
  expect({ code: second.code, why: second.why }).toEqual({ code: 0, why: null });
  expect(second.stdout).not.toContain(legacyHook);
  expect(second.stdout).toContain('0 re-encrypted to v2');
  expect(await enc(legacyHook)).toEqual(v2);

  // And it is now bound: the same ciphertext in another webhook's row does not open.
  await pg!`INSERT INTO webhooks (id, org_id, url, secret_enc, events)
            VALUES (${otherHook}, ${org}, 'https://example.test/other', ${pg!.json(v2)}, '[]'::jsonb)`;
  expect(await verified(otherHook)).toMatchObject({ format: 2, decryptOk: false });
  await pg!`DELETE FROM webhooks WHERE id = ${otherHook}`;
}, 60_000);

dbTest('--downgrade is refused while the flag is on, and with it off returns v2 rows to the legacy shape', async () => {
  await setFlag(true);
  const v2 = await enc(legacyHook);
  expect(v2.v).toBe(2);   // left there by the test above
  const refused = await run('./backfill-webhook-enc.ts', ['--downgrade']);
  expect(refused.code).toBe(2);
  expect(await enc(legacyHook)).toEqual(v2);

  await setFlag(false);
  const r = await run('./backfill-webhook-enc.ts', ['--downgrade']);
  expect({ code: r.code, why: r.why }).toEqual({ code: 0, why: null });
  expect(r.stdout).toContain(`downgraded ${legacyHook}`);
  const legacy = await enc(legacyHook);
  expect(Object.keys(legacy).sort()).toEqual(['c', 'n']);
  // What a control plane built before v2 runs.
  expect(decrypt(legacy)).toBe(LEGACY_FIXTURE);
}, 60_000);
