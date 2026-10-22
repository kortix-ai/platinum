import { afterAll, beforeAll, expect } from 'bun:test';
import type postgres from 'postgres';
import { url } from '../src/db/client';
import { DB_READY, dbTest, intPg } from '../src/test/integration';
import { makeOrg, cleanupOrg } from '../src/test/factories';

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
  await pg`DELETE FROM webhooks WHERE id = ${hook}`;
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
