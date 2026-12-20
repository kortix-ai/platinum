// lookupAppRoute (apps/api/src/sandboxProxy.ts:103-133) — CROSS-ORG SLUG HIJACK.
//
// The uniqueness index on `apps` is PER-ORG:
//   apps/api/src/apps/schema.ts:65
//     uniqueIndex('apps_org_slug_uniq').on(t.orgId, t.slug).where(deleted_at is null)
//
// The slug -> route resolver is NOT org-scoped and has no ORDER BY:
//   apps/api/src/sandboxProxy.ts:116-117
//     WHERE a.slug = lower(${slug}) AND a.deleted_at IS NULL
//     LIMIT 1
//
// So two orgs may each own the slug `myapp`, and `myapp.apps.<PT_SBX_DOMAIN>`
// resolves to ONE of them. Which one is not "the owner" — it is whatever the
// scan reaches first. On PostgreSQL 16 the planner serves this from
// apps_org_slug_uniq itself (Index Scan, Index Cond: slug = ...), and that index
// is ordered by (org_id, slug) — so LIMIT 1 returns the LOWEST org_id.
//
// Org ids are `org_<ULID>` (lexicographically time-ordered), which makes the
// winner deterministic and attacker-chosen: the OLDER org wins. An attacker
// registers a slug in an org older than the victim's and permanently captures
// every request to that hostname. Neither side is told: the 23505 `slug_taken`
// guard (apps/api/src/api/apps.ts:288) only fires WITHIN one org, and the victim
// is still handed `https://<slug>.apps.<domain>/` as its own URL
// (apps/api/src/api/apps.ts:145-152).
//
// The slug is caller-chosen (apps/api/src/api/apps.ts:238 CreateBody.slug), and
// app routes are forced public:true (sandboxProxy.ts:128), so the hijacked
// hostname needs no preview token and receives the visitor's Cookie header.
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
     WHERE a.slug = lower(${SLUG}) AND a.deleted_at IS NULL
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

// ── 1. the index permits the cross-org collision ──────────────────────────
dbTest('apps_org_slug_uniq is PER-ORG — a second org may take the same slug', async () => {
  // The VICTIM registers first, and legitimately owns the name.
  expect(await registerSlug(VICTIM, 'victim app')).toBeNull();

  // The same org cannot duplicate it — proving the constraint exists and simply
  // has the wrong scope for a globally-routed hostname.
  const sameOrg = await pg!`INSERT INTO apps (id, org_id, slug, source, port, state)
      VALUES (${'app_dup_' + P}, ${VICTIM.org}, ${SLUG}, ${pg!.json({ kind: 'image', image: 'x:1' })}, 1, 'created')`
    .then(() => null).catch((e: any) => e.code);
  expect(sameOrg).toBe('23505');

  // A DIFFERENT org takes the identical slug with no error at all.
  expect(await registerSlug(ATTACKER, 'squatted')).toBeNull();

  const rows = await pg!`SELECT id, org_id FROM apps WHERE slug = ${SLUG} ORDER BY org_id` as any[];
  expect(rows.length).toBe(2);
  console.log(`  same-org duplicate -> 23505 slug_taken; cross-org duplicate -> accepted silently`);
  console.log(`  live rows: ${rows.map((r: any) => `${r.id} (${who(r.org_id)})`).join('  |  ')}`);
});

// ── 2. the unscoped LIMIT 1 silently awards the hostname to ONE of them ───
dbTest('the old unscoped query silently picks a winner from two claimants', async () => {
  const plan = await pg!`EXPLAIN (COSTS OFF) SELECT id FROM apps WHERE slug = lower(${SLUG}) AND deleted_at IS NULL LIMIT 1` as any[];
  console.log('  plan: ' + plan.map((r: any) => r['QUERY PLAN'].trim()).join(' / '));

  // Deliberately NOT asserting WHICH org wins. When this was first reproduced
  // the planner served the LIMIT 1 out of apps_org_slug_uniq, which is ordered
  // by (org_id, slug), so the lowest org_id won 20/20 — and org ids are
  // time-ordered ULIDs, so the older org captured a newer org's hostname
  // deterministically. After an unrelated merge changed the table's stats the
  // planner switched to a Seq Scan and the other org started winning.
  //
  // That instability is the point, and pinning either outcome makes this test
  // fail on a query-plan change rather than on a behaviour change. What is
  // stable and worth asserting: two orgs hold the slug, and the unscoped query
  // hands the hostname to exactly one of them without saying so.
  const w = await resolverSql();
  expect(w).not.toBeNull();
  expect([ATTACKER.org, VICTIM.org]).toContain(w!.org_id);
  console.log(`  resolver -> sbx=${w!.sbx_id} org=${who(w!.org_id)}  (planner's choice, not the owner's)`);

  // Whoever it picks, it picks consistently — so the loser's hostname is
  // captured for as long as the plan holds. Not a flaky race the victim could
  // wait out; a stable, silent misdirection.
  const seen = new Set<string>();
  for (let i = 0; i < 20; i++) seen.add((await resolverSql())!.org_id);
  expect(seen.size).toBe(1);
  console.log(`  20/20 resolutions went to ${who([...seen][0])} — stable capture, not a coin flip`);

  // And the query genuinely cannot tell them apart: both rows match its filter.
  const all = await pg!`SELECT org_id FROM apps WHERE slug = lower(${SLUG}) AND deleted_at IS NULL` as any[];
  expect(all.length).toBe(2);
});

// ── 3. remove the collision and the sole claimant resolves normally ───────
dbTest('with one claimant the hostname resolves to its owner', async () => {
  await pg!`UPDATE apps SET deleted_at = now() WHERE id = ${ATTACKER.app}`;
  expect((await resolverSql())!.org_id).toBe(VICTIM.org);
  console.log('  attacker row soft-deleted -> resolver returns VICTIM (the real owner)');

  // Symmetric: the point is "one claimant resolves cleanly", not "the attacker
  // wins" — which claimant is left is irrelevant to the property.
  await pg!`UPDATE apps SET deleted_at = NULL WHERE id = ${ATTACKER.app}`;
  await pg!`UPDATE apps SET deleted_at = now() WHERE id = ${VICTIM.app}`;
  expect((await resolverSql())!.org_id).toBe(ATTACKER.org);
  console.log('  victim row soft-deleted instead -> resolver returns ATTACKER');

  await pg!`UPDATE apps SET deleted_at = NULL WHERE id = ${VICTIM.app}`;
});

// ── 4. end-to-end through the real CP entry point ─────────────────────────
dbTest('the CP REFUSES to route a slug two orgs claim — no silent hijack', async () => {
  expect(matchProxyHost(`${SLUG}.apps.${DOMAIN}`)).toBe(true);
  expect(matchAppHost(`${SLUG}.apps.${DOMAIN}`)).toEqual({ slug: SLUG, port: -1 });

  const r = await resolveViaCP({ cookie: 'better-auth.session_token=VICTIM_USER_SESSION' });

  // BEFORE the fix this returned kind:'upgrade' with a CP-SIGNED route hint
  // naming the ATTACKER's org, dialling ws://<attacker-ip>:80, with
  // exposures {public:true, has_token:false} (app routes skip the edge's HMAC
  // gate entirely) — and the visitor's Cookie header rode along into the
  // attacker's VM. The victim's own hostname, serving the squatter's code.
  //
  // Now the resolver detects that more than one org claims the slug and routes
  // nowhere. A clean 404 for both orgs is the correct failure: it is loud,
  // symmetric, and cannot be steered by whoever registered first.
  expect(r.refused).not.toBeNull();
  expect(r.refused!.status).toBe(404);
  console.log(`  ambiguous slug -> ${r.refused!.status}, no hint minted, no upstream dialled`);

  // And with the collision removed, the real owner routes normally again.
  // Past ROUTE_CACHE_TTL_MS first — the refusal is cached like any other route
  // result, so resolution does not flip back within the same second.
  await pg!`UPDATE apps SET deleted_at = now() WHERE id = ${ATTACKER.app}`;
  await Bun.sleep(1100);
  const ok = await resolveViaCP();
  expect(ok.refused).toBeNull();
  expect(ok.hint.orgId).toBe(VICTIM.org);
  console.log(`  collision removed -> resolves to ${who(ok.hint.orgId)} (the real owner)`);
  await pg!`UPDATE apps SET deleted_at = NULL WHERE id = ${ATTACKER.app}`;
});

// ── 5. the feature flag gates routing, not only the /v1/apps API ──────────
dbTest('with flags.apps_enabled off an app host routes nowhere, even with one live claimant', async () => {
  await pg!`UPDATE apps SET deleted_at = now() WHERE id = ${ATTACKER.app}`;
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
    await pg!`UPDATE apps SET deleted_at = NULL WHERE id = ${ATTACKER.app}`;
  }
});
