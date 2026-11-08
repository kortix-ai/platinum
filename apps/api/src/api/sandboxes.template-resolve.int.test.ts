// Regression guard for the prod-down incident (2026-07-08): #88 made template
// NAMES per-org unique (two orgs can each own a live `kortix-default-<hash>` row),
// but the by-name spawn resolver (`lookupTemplate` in sandboxes.ts) still queried
// by name with NO org filter, ordered by created_at DESC. So when the kortix org
// built its own `kortix-default-ccb374fbbeb3` AFTER kortix-dev already had one,
// every kortix-dev spawn resolved the kortix org's newer row → the downstream org-
// isolation check (`tpl.orgId !== auth.orgId`) 404'd it → "Platinum not working".
//
// The fix org-scopes the resolver: by-name resolves to the CALLER's own-org row or
// a global (org_id IS NULL) one, own-org ranked ahead of global, and NEVER a
// different org's same-named row.
//
// This asserts the EXACT resolver query shape against a real Postgres (row-level
// LOWER/CASE ordering + the org filter can't be faithfully exercised by a DB mock),
// on a throwaway templates-shaped table so no prod data is touched. Skipped when no
// DB is reachable (dev box); runs on the CP. Run:
//   bun test src/api/sandboxes.template-resolve.test.ts
import { test, expect, beforeAll, afterAll } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from '../test/integration';

const TABLE = `_pt_tplresolve_test_${process.pid}`; // throwaway table mirroring the resolver's by-name query shape
let pg: ReturnType<typeof postgres> | null = null;

const ORG_A = 'org_AAAAAAAAAAAAAAAAAAAAAAAAAA'; // caller (e.g. kortix-dev)
const ORG_B = 'org_BBBBBBBBBBBBBBBBBBBBBBBBBB'; // other org (e.g. kortix), owns a newer dup
const NAME = 'kortix-default-ccb374fbbeb3';

beforeAll(async () => {
  if (!DB_READY) return; // local/opt-out skip — dbTest() skips too; don't connect
  pg = intPg();
  await pg.unsafe(`CREATE TABLE IF NOT EXISTS ${TABLE} (
    id text PRIMARY KEY, org_id text, name text NOT NULL, state text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now()
  )`);
  await pg.unsafe(`TRUNCATE ${TABLE}`);
  // ORG_A's row is OLDER; ORG_B's same-named row is NEWER (the incident shape:
  // the other org built the same content-addressed template afterwards).
  await pg.unsafe(
    `INSERT INTO ${TABLE}(id, org_id, name, state, created_at) VALUES
      ('tpl_a_owned', $1, $3, 'ready', now() - interval '1 hour'),
      ('tpl_b_owned', $2, $3, 'ready', now())`,
    [ORG_A, ORG_B, NAME],
  );
  // A GLOBAL (admin/vendor) row under a DIFFERENT name, plus an org-A override of it.
  await pg.unsafe(
    `INSERT INTO ${TABLE}(id, org_id, name, state, created_at) VALUES
      ('tpl_global', NULL, 'pt-base', 'ready', now() - interval '2 hours'),
      ('tpl_a_override', $1, 'pt-base', 'ready', now() - interval '1 hour')`,
    [ORG_A],
  );
});
afterAll(async () => {
  if (pg) { await pg.unsafe(`DROP TABLE IF EXISTS ${TABLE}`); await pg.end(); }
});

// Mirror the EXACT by-name resolver query from lookupTemplate (org-scoped variant):
// (LOWER(name)=LOWER($k) OR id=$k) AND state IN (ready,building) AND (org=$org OR org IS NULL)
// ordered by [own-org first], [ready before building], [created_at DESC].
async function resolveByName(key: string, org: string, crossOrg = false): Promise<any | null> {
  const orgFilter = crossOrg ? 'true' : `(org_id = '${org}' OR org_id IS NULL)`;
  // Mirror lookupTemplate: crossOrg OMITS the org-rank term entirely — Postgres
  // reads a bare integer in ORDER BY as a column position ('ORDER BY 0' → 42P10).
  const orgRank = crossOrg ? '' : `CASE WHEN org_id = '${org}' THEN 0 ELSE 1 END, `;
  const rows = (await pg!.unsafe(
    `SELECT * FROM ${TABLE}
      WHERE (LOWER(name) = LOWER('${key}') OR id = '${key}') AND state IN ('ready','building') AND ${orgFilter}
      ORDER BY ${orgRank}CASE state WHEN 'ready' THEN 0 WHEN 'building' THEN 1 ELSE 2 END, created_at DESC
      LIMIT 1`,
  )) as unknown as any[];
  return rows[0] ?? null;
}

dbTest('by-name resolves the CALLER org row, not another org\'s newer same-named dup (the #88 404)', async () => {
  const row = await resolveByName(NAME, ORG_A);
  expect(row).toBeTruthy();
  expect(row.id).toBe('tpl_a_owned');
  expect(row.org_id).toBe(ORG_A);
});

dbTest('each org resolves its OWN same-named template', async () => {
  const a = await resolveByName(NAME, ORG_A);
  const b = await resolveByName(NAME, ORG_B);
  expect(a.id).toBe('tpl_a_owned');
  expect(b.id).toBe('tpl_b_owned');
});

dbTest('an org with no own-name row does NOT see another org\'s template (404, not cross-tenant)', async () => {
  const ORG_C = 'org_CCCCCCCCCCCCCCCCCCCCCCCCCC';
  const row = await resolveByName(NAME, ORG_C);
  expect(row).toBeNull();
});

dbTest('own-org override ranks ahead of a global (org_id NULL) row of the same name', async () => {
  const row = await resolveByName('pt-base', ORG_A);
  expect(row.id).toBe('tpl_a_override');
});

dbTest('a global template is resolvable by an org that has no override', async () => {
  const ORG_C = 'org_CCCCCCCCCCCCCCCCCCCCCCCCCC';
  const row = await resolveByName('pt-base', ORG_C);
  expect(row.id).toBe('tpl_global');
});

dbTest('bare-admin cross-org resolution still sees every org (no isolation)', async () => {
  // crossOrg picks the newest same-named row regardless of org (created_at DESC).
  const row = await resolveByName(NAME, ORG_A, /* crossOrg */ true);
  expect(row.id).toBe('tpl_b_owned');
});

// Cheap source guard: the resolver must take auth + filter by org, so this class
// of bug can't silently regress if someone drops the org scope again.
test('source guard: lookupTemplate is org-scoped (takes auth + org filter)', () => {
  const src = readFileSync(join(import.meta.dir, 'sandboxes.ts'), 'utf8');
  const resolver = readFileSync(join(import.meta.dir, '../templateLookup.ts'), 'utf8');
  expect(resolver).toMatch(/async function lookupTemplate\(key: string, auth: AuthCtx\)/);
  // The shared by-name query must still scope to the caller's org OR globals.
  expect(resolver).toMatch(/org_id = \$\{auth\.orgId\} OR org_id IS NULL/);
  expect(src).toMatch(/import \{ lookupTemplate \} from '\.\.\/templateLookup'/);
  // The fallback call site must pass auth through; the opening uses its validated org.
  expect(src).toMatch(/lookupTemplate\(raw\.template, auth\)/);
});
