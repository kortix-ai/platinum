// lookupAppRoute (apps/api/src/sandboxProxy.ts) — CROSS-ORG SLUG HIJACK.
//
// An app's URL `<slug>.apps.<PT_SBX_DOMAIN>` carries no org. The first unique
// index on `apps` was per org (apps_org_slug_uniq), so two orgs could each own
// the slug `myapp`, and the resolver (no org, LIMIT 1) handed the hostname to
// whichever row its plan reached first: with the plan served out of
// apps_org_slug_uniq, the OLDER org, deterministically. An attacker registered a
// slug in an org older than the victim's and captured every request to it; app
// routes are public, so it received the visitor's Cookie header too.
//
// Fixed in three layers: the create route refuses a slug another org holds
// (api/apps.ts), the resolver refuses to route a slug two orgs claim (LIMIT 2),
// and apps_live_slug_uniq (migrations/2026-12-21) makes a second live claimant
// impossible in the database. This file proves the last, and that the one live
// claimant routes to its owner.
//
// Run: bun test src/appRoute.orgscope.int.test.ts

import { expect, beforeAll, beforeEach, afterAll } from 'bun:test';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeOrg, makeTemplate, makeHost, makeSandbox, cleanupOrg } from './test/factories';

// sandboxProxy needs PT_SBX_DOMAIN / EDGE_HINT_SECRET before it is imported.
process.env.PT_SBX_DOMAIN = 'orgscope.test';
process.env.EDGE_HINT_SECRET = 'orgscope-int-test-secret';
const { matchAppHost, matchProxyHost, resolveSandboxWebSocketUpgrade, __resetSbxDomainForTests } =
  await import('./sandboxProxy');

// Re-assert at RUN time. This suite HARD-ASSIGNS the domain (it must — the
// assertions below are written against `orgscope.test`), which means whichever
// of these two suites imported last used to win for both. That is how this file
// silently broke four assertions in preview-url-region.test.ts, whose hosts are
// under `sbx.platinum.dev`: it set its domain with `??=`, saw ours already
// there, and every one of its lookups returned null.
//
// Now each suite states its own requirement per test and clears the memo, so
// neither depends on collection order.
beforeEach(() => {
  process.env.PT_SBX_DOMAIN = 'orgscope.test';
  __resetSbxDomainForTests();
});

const SLUG = 'collide';
const APP_PORT = 8080;
const DOMAIN = 'orgscope.test';
const P = process.pid;

// Two orgs whose ids bracket a realistic `org_<ULID>` pair. ULIDs are
// lexicographically time-ordered, so `org_01A...` is simply an org created
// before `org_01Z...`.
const OLDER_ORG = `org_01A_attacker_${P}`;
const NEWER_ORG = `org_01Z_victim_${P}`;

let pg: ReturnType<typeof postgres> | null = null;
const made = { orgs: [] as string[], hosts: [] as string[], tpls: [] as string[], sbxs: [] as string[] };

type Party = { org: string; sbx: string; app: string; ip: string };

async function seedParty(orgId: string, label: string, publicIp: string, ipSuffix: number): Promise<Party> {
  const org = await makeOrg(pg!, { id: orgId });
  const host = await makeHost(pg!, { state: 'ready' });
  await pg!`UPDATE hosts SET public_ip = ${publicIp} WHERE id = ${host}`;
  const tpl = await makeTemplate(pg!);
  const sbx = await makeSandbox(pg!, { orgId: org, templateId: tpl, hostId: host }, { state: 'running' });
  await pg!`UPDATE sandboxes SET internal_ip = ${'10.99.0.' + ipSuffix} WHERE id = ${sbx}`;
  made.orgs.push(org); made.hosts.push(host); made.tpls.push(tpl); made.sbxs.push(sbx);
  return { org, sbx, app: `app_${label}_${P}`, ip: publicIp };
}

/** Register `SLUG` for a party — exactly what POST /v1/apps inserts. */
async function registerSlug(p: Party, name: string): Promise<string | null> {
  try {
    await pg!`INSERT INTO apps (id, org_id, slug, name, source, port, health_path, state, current_sandbox_id, created_at, updated_at)
              VALUES (${p.app}, ${p.org}, ${SLUG}, ${name}, ${pg!.json({ kind: 'image', image: 'x:1.0' })},
                      ${APP_PORT}, '/', 'running', ${p.sbx}, now(), now())`;
    return null;
  } catch (e: any) { return e.code ?? String(e); }
}

let ATTACKER: Party, VICTIM: Party;

const { setConfig, resetConfig, patchOrgOverride, K } = await import('./config');
const CFG_ACTOR = 'test:approute-orgscope';

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  // App hosts route only while the apps feature is on (sandboxProxy.ts lookupAppRoute).
  await setConfig(K.APPS_ENABLED, true, CFG_ACTOR);
  // Isolation: an ambient row with this slug would make the test lie.
  await pg`DELETE FROM apps WHERE slug = ${SLUG}`;
  ATTACKER = await seedParty(OLDER_ORG, 'attacker', '203.0.113.66', 1);
  VICTIM   = await seedParty(NEWER_ORG, 'victim',   '203.0.113.10', 2);
  for (const org of made.orgs) await patchOrgOverride(org, { set: { apps: true } }, CFG_ACTOR);
});

afterAll(async () => {
  if (!pg) return;
  await resetConfig(K.APPS_ENABLED, CFG_ACTOR).catch(() => {});
  await pg`DELETE FROM apps WHERE slug = ${SLUG}`.catch(() => {});
  for (const s of made.sbxs) {
    await pg`DELETE FROM host_commands WHERE sandbox_id = ${s}`.catch(() => {});
    await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id = ${s}`.catch(() => {});
    await pg`DELETE FROM sandboxes WHERE id = ${s}`.catch(() => {});
  }
  for (const t of made.tpls)  await pg`DELETE FROM templates WHERE id = ${t}`.catch(() => {});
  for (const h of made.hosts) await pg`DELETE FROM hosts WHERE id = ${h}`.catch(() => {});
  for (const o of made.orgs)  await patchOrgOverride(o, { unset: ['apps'] }, CFG_ACTOR).catch(() => {});
  for (const o of made.orgs)  await cleanupOrg(pg, o).catch((e) => console.warn('[orgscope] cleanup:', e?.message));
  await pg.end();
});

/** The exact SQL from sandboxProxy.ts:108-118, run verbatim. */
async function resolverSql(): Promise<{ sbx_id: string; org_id: string; app_port: number } | null> {
  const rows = await pg!`
    SELECT s.id AS sbx_id, h.public_ip AS public_ip, s.state AS state,
           s.internal_ip AS internal_ip, s.org_id AS org_id,
           s.exposed_ports AS exposed_ports, s.metadata AS metadata,
           s.deleted_at AS deleted_at, a.port AS app_port
      FROM apps a
      JOIN sandboxes s ON s.id = a.current_sandbox_id
      LEFT JOIN hosts h ON h.id = s.host_id
     WHERE lower(a.slug) = lower(${SLUG}) AND a.deleted_at IS NULL
     LIMIT 1
  ` as any[];
  return rows[0] ? { sbx_id: rows[0].sbx_id, org_id: rows[0].org_id, app_port: rows[0].app_port } : null;
}

/** Resolve through the REAL CP entry point; report the org the hint names. */
async function resolveViaCP(extraHeaders: Record<string, string> = {}) {
  const req = new Request(`http://${SLUG}.apps.${DOMAIN}/`, {
    headers: { host: `${SLUG}.apps.${DOMAIN}`, upgrade: 'websocket', ...extraHeaders },
  });
  const r = await resolveSandboxWebSocketUpgrade(req);
  if (r.kind !== 'upgrade') return { refused: r.response as Response };
  const hint = JSON.parse(atob(r.data.upstreamHeaders['x-pt-route']));
  return { refused: null, hint, hdrs: r.data.upstreamHeaders, upstream: r.data.upstreamUrl };
}

const who = (orgId: string) => (orgId === ATTACKER.org ? 'ATTACKER' : orgId === VICTIM.org ? 'VICTIM' : orgId);

// ── 1. the database refuses the cross-org collision ───────────────────────
dbTest('apps_live_slug_uniq: a second org cannot take a live slug, in any case', async () => {
  // The VICTIM registers first, and legitimately owns the name.
  expect(await registerSlug(VICTIM, 'victim app')).toBeNull();

  const sameOrg = await pg!`INSERT INTO apps (id, org_id, slug, source, port, state)
      VALUES (${'app_dup_' + P}, ${VICTIM.org}, ${SLUG}, ${pg!.json({ kind: 'image', image: 'x:1' })}, 1, 'created')`
    .then(() => null).catch((e: any) => e.code);
  expect(sameOrg).toBe('23505');

  // A DIFFERENT org is refused too: the insert POST /v1/apps makes, raced past its check.
  expect(await registerSlug(ATTACKER, 'squatted')).toBe('23505');
  const upper = await pg!`INSERT INTO apps (id, org_id, slug, source, port, state)
      VALUES (${'app_upper_' + P}, ${ATTACKER.org}, ${SLUG.toUpperCase()}, ${pg!.json({ kind: 'image', image: 'x:1' })}, 1, 'created')`
    .then(() => null).catch((e: any) => e.constraint_name);
  expect(upper).toBe('apps_live_slug_uniq');

  const rows = await pg!`SELECT org_id FROM apps WHERE lower(slug) = ${SLUG} AND deleted_at IS NULL` as any[];
  expect(rows.map((r: any) => r.org_id)).toEqual([VICTIM.org]);
});

// ── 2. the one live claimant resolves, and a freed slug moves with its owner ─
dbTest('with one claimant the hostname resolves to its owner', async () => {
  expect((await resolverSql())!.org_id).toBe(VICTIM.org);

  // Deleted, the slug is free (to another org past the create route's hold),
  // and resolves to whoever holds it now.
  await pg!`UPDATE apps SET deleted_at = now() WHERE id = ${VICTIM.app}`;
  expect(await registerSlug(ATTACKER, 'next owner')).toBeNull();
  expect((await resolverSql())!.org_id).toBe(ATTACKER.org);

  await pg!`UPDATE apps SET deleted_at = now() WHERE id = ${ATTACKER.app}`;
  await pg!`UPDATE apps SET deleted_at = NULL WHERE id = ${VICTIM.app}`;
  expect((await resolverSql())!.org_id).toBe(VICTIM.org);
});

// ── 3. end-to-end through the real CP entry point ─────────────────────────
dbTest('the CP routes the hostname to its one live owner', async () => {
  expect(matchProxyHost(`${SLUG}.apps.${DOMAIN}`)).toBe(true);
  expect(matchAppHost(`${SLUG}.apps.${DOMAIN}`)).toEqual({ slug: SLUG });
  await Bun.sleep(1100); // past ROUTE_CACHE_TTL_MS
  const ok = await resolveViaCP({ cookie: 'better-auth.session_token=VICTIM_USER_SESSION' });
  expect(ok.refused).toBeNull();
  expect(ok.hint.orgId).toBe(VICTIM.org);
  console.log(`  resolves to ${who(ok.hint.orgId)} (the real owner)`);
});

dbTest('a slug kept in capitals routes: a host name has no case', async () => {
  await pg!`UPDATE apps SET slug = ${SLUG.toUpperCase()} WHERE id = ${VICTIM.app}`;
  try {
    await Bun.sleep(1100); // past ROUTE_CACHE_TTL_MS
    const ok = await resolveViaCP();
    expect(ok.refused).toBeNull();
    expect(ok.hint.orgId).toBe(VICTIM.org);
  } finally { await pg!`UPDATE apps SET slug = ${SLUG} WHERE id = ${VICTIM.app}`; }
});

// ── 3b. what each claimant has does not decide who is seen ────────────────
dbTest('two live claimants route nowhere, however many VMs one of them has; a VM of another org is no VM of the app', async () => {
  await pg!`DROP INDEX apps_live_slug_uniq`;
  const extra: string[] = [];
  try {
    await pg!`UPDATE apps SET deleted_at = NULL, current_deployment_id = 'dpl_x' WHERE id = ${ATTACKER.app}`;
    const [tpl] = made.tpls, [host] = made.hosts;
    await pg!`INSERT INTO app_vms (id, app_id, deployment_id, sandbox_id, state) VALUES (${`avm_a0_${P}`}, ${ATTACKER.app}, 'dpl_x', ${ATTACKER.sbx}, 'serving')`;
    for (let i = 1; i < 45; i++) {
      const sbx = await makeSandbox(pg!, { orgId: ATTACKER.org, templateId: tpl!, hostId: host! }, { state: 'running' });
      extra.push(sbx); made.sbxs.push(sbx);
      await pg!`INSERT INTO app_vms (id, app_id, deployment_id, sandbox_id, state) VALUES (${`avm_a${i}_${P}`}, ${ATTACKER.app}, 'dpl_x', ${sbx}, 'serving')`;
    }
    await Bun.sleep(1100);
    expect((await resolveViaCP()).refused?.status).toBe(404);

    // One of them with nothing that runs is no claimant, though a release of it is live.
    await pg!`UPDATE sandboxes SET deleted_at = now() WHERE id = ANY(${[ATTACKER.sbx, ...extra]})`;
    await Bun.sleep(1100);
    expect((await resolveViaCP()).hint.orgId).toBe(VICTIM.org);
    await pg!`UPDATE sandboxes SET deleted_at = NULL WHERE id = ${ATTACKER.sbx}`;
    await pg!`UPDATE apps SET deleted_at = now() WHERE id = ${ATTACKER.app}`;

    // The app's row names a VM of somebody else.
    await pg!`UPDATE apps SET current_sandbox_id = ${ATTACKER.sbx} WHERE id = ${VICTIM.app}`;
    await Bun.sleep(1100);
    expect((await resolveViaCP()).refused?.status).toBe(404);
  } finally {
    await pg!`UPDATE apps SET deleted_at = now(), current_deployment_id = NULL WHERE id = ${ATTACKER.app}`;
    await pg!`UPDATE apps SET current_sandbox_id = ${VICTIM.sbx} WHERE id = ${VICTIM.app}`;
    await pg!`DELETE FROM app_vms WHERE app_id = ${ATTACKER.app}`;
    await pg!`CREATE UNIQUE INDEX apps_live_slug_uniq ON apps (lower(slug)) WHERE deleted_at IS NULL`;
    await Bun.sleep(1100);
  }
});

// ── 4. the feature flag gates routing, not only the /v1/apps API ──────────
dbTest('with flags.apps_enabled off an app host routes nowhere, even with one live claimant', async () => {
  try {
    await Bun.sleep(1100); // past the route cache
    expect((await resolveViaCP()).refused).toBeNull();
    // The flag on is not enough: the org's own grant gone, its app host is a 404 too.
    await patchOrgOverride(VICTIM.org, { unset: ['apps'] }, CFG_ACTOR);
    expect((await resolveViaCP()).refused?.status).toBe(404);
    await patchOrgOverride(VICTIM.org, { set: { apps: true } }, CFG_ACTOR);
    expect((await resolveViaCP()).refused).toBeNull();
    await resetConfig(K.APPS_ENABLED, CFG_ACTOR);
    const off = await resolveViaCP();
    expect(off.refused).not.toBeNull();
    expect(off.refused!.status).toBe(404);
  } finally {
    await setConfig(K.APPS_ENABLED, true, CFG_ACTOR);
  }
});
