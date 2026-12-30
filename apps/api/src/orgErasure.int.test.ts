// The DPA 90-day erasure of archived orgs (orgErasure.ts), against a real Postgres.
//
// Four orgs share the database: A archived 31 days ago (due), B live, C archived
// 10 days ago (inside the return window) and I, an INTERNAL org archived 31
// days ago (due too: archived is the only test). Each holds the same set of
// rows and objects. The suite proves that `off` and `dry_run` touch nothing but
// the evidence row, that `on` takes A and I to nothing (rows and objects) while
// keeping the billing and audit records, that B and C are never touched, that a
// second pass and a concurrent pass change nothing more, and that an org whose
// tombstone goes away is left alone.
//
// Run: `bun test src/orgErasure.int.test.ts` (Postgres 16, bun 1.4.2, the CI migration recipe)
import { expect, afterAll, beforeAll, describe } from 'bun:test';
import { DB_READY, dbTest, intPg } from './test/integration';
import { cleanupOrg, makeHost, makeOrg, makeSandbox, makeTemplate } from './test/factories';
import { loadConfig, K, __setConfigValueForTest } from './config';
import { flushAudit } from './audit';
import { siteHome } from './apps/siteStore';
import {
  orgErasurePass, orgErasureInventory, orgErasurePlan, rowlessSandboxSweep, orphanTemplateCopySweep,
  __setOrgErasureStoreForTest, type ErasureStore,
} from './orgErasure';

const pg = intPg(2);
const BUCKET = 'pt-int-erasure';
const PREFIX = 'prod';

// ── a bucket in memory ───────────────────────────────────────────────────────
const objects = new Set<string>();
const store: ErasureStore = {
  own: { bucket: BUCKET, prefix: PREFIX },
  canDelete: (b) => b === BUCKET,
  async list(b, p, max) {
    const keys = [...objects].filter((k) => b === BUCKET && k.startsWith(p)).sort();
    return { keys: keys.slice(0, max), more: keys.length > max };
  },
  async delete(b, keys) { if (b === BUCKET) for (const k of keys) objects.delete(k); return []; },
};

type Seeded = { orgId: string; sandboxes: string[]; keys: string[]; hostId: string; templateId: string; userId: string };
const seeded: Seeded[] = [];
const hosts: string[] = [];
const extraTemplates: string[] = [];

/** A sign-in client that is no org's, and somebody of an org that is not here. */
const OURS = `ocl_ours_${process.pid}`, STRANGER = `usr_stranger_${process.pid}`;
const SIGN_INS = ['bauth_oauth_consent', 'bauth_oauth_refresh_token', 'bauth_oauth_access_token'];
/** Somebody signed in through a client, for an org. */
async function signIn(client: string, user: string, org: string): Promise<void> {
  const id = `${client}:${user}`;
  await pg`INSERT INTO bauth_oauth_consent (id, client_id, user_id, reference_id, scopes) VALUES (${id}, ${client}, ${user}, ${org}, '{openid}')`;
  await pg`INSERT INTO bauth_oauth_refresh_token (id, token, client_id, user_id, reference_id, expires_at, scopes)
           VALUES (${id}, ${id}, ${client}, ${user}, ${org}, now() + interval '30 days', '{openid}')`;
  await pg`INSERT INTO bauth_oauth_access_token (id, token, client_id, user_id, reference_id, refresh_id, expires_at, scopes)
           VALUES (${id}, ${id}, ${client}, ${user}, ${org}, ${id}, now() + interval '15 minutes', '{openid}')`;
}

/** How many rows, table by table, are for the org or through its client. */
const signInsOf = (org: string) => Promise.all(SIGN_INS.map(async (t) =>
  (await pg.unsafe(`SELECT 1 FROM ${t} WHERE reference_id = $1 OR client_id = $2`, [org, 'ocl_' + org])).length));

/** One org with a row or an object in every store the erasure covers, plus the records it keeps. */
async function seedOrg(opts: { archivedDaysAgo?: number; internal?: boolean } = {}): Promise<Seeded> {
  const orgId = await makeOrg(pg, { internal: opts.internal });
  const s: Seeded = { orgId, sandboxes: [], keys: [], hostId: '', templateId: '', userId: `usr_${orgId.slice(-12)}` };
  seeded.push(s);
  await pg`UPDATE bauth_organization SET logo = 'https://example.test/logo.png',
             metadata = COALESCE(metadata, '{}'::jsonb) || '{"tenantNote": "acme", "system": {"x": 1}}'::jsonb
            WHERE id = ${orgId}`;
  const hostId = await makeHost(pg, { state: 'ready' });
  hosts.push(hostId);
  const templateId = await makeTemplate(pg, { hostId });
  await pg`UPDATE templates SET org_id = ${orgId}, build_logs = 'secret build output' WHERE id = ${templateId}`;
  await pg`INSERT INTO template_regions (template_id, region, bucket, manifest_key, state)
           VALUES (${templateId}, 'test-dc', ${BUCKET}, ${`${PREFIX}/templates/${templateId}/rootfs.manifest`}, 'ready')`;
  const running = await makeSandbox(pg, { orgId, templateId, hostId }, { state: 'running' });
  const stopped = await makeSandbox(pg, { orgId, templateId, hostId }, { state: 'stopped' });
  const archived = await makeSandbox(pg, { orgId, templateId, hostId: null }, { state: 'archived' });
  Object.assign(s, { sandboxes: [running, stopped, archived], hostId, templateId });
  await pg`UPDATE sandboxes SET env_vars = '{"API_TOKEN": "s3cr3t"}'::jsonb WHERE id = ${running}`;
  const keys = [
    `${PREFIX}/backups/${stopped}.tar.zst`,
    `${PREFIX}/archives/${archived}.tar.zst`,
    `${PREFIX}/vms/${archived}/rootfs.manifest`,
    `${PREFIX}/vms/${archived}/generations/1700000000000-${'a'.repeat(32)}/rootfs.manifest`,
    `${PREFIX}/vms/${archived}/generations/1600000000000-${'b'.repeat(32)}/memory.manifest`,
    `${PREFIX}/vol/${orgId}/blocks/ab/abcdef`,
    `${PREFIX}/vol/${orgId}/vol_x/commits/c1/commit.json`,
    `${PREFIX}/templates/${templateId}/rootfs.manifest`,
    `${PREFIX}/backups/sbx_gone_${orgId.slice(-6)}.tar.zst`,
    `${PREFIX}/${await siteHome()}apps/sites/${orgId}/site_x/${'c'.repeat(64)}`,
    `${PREFIX}/${await siteHome()}static-bundles/${orgId}/01JTESTKEY0000000000000000.tar.gz`,
  ];
  for (const k of keys) objects.add(k);
  s.keys = keys;
  await pg`UPDATE sandboxes SET backup_s3_key = ${keys[0]}, backup_s3_bucket = ${BUCKET} WHERE id = ${stopped}`;
  await pg`UPDATE sandboxes SET archive_s3_key = ${keys[1]}, archive_s3_bucket = ${BUCKET},
             snap_refs_bucket = ${BUCKET}, snap_refs_rootfs_key = ${keys[2]} WHERE id = ${archived}`;
  await pg`INSERT INTO snapshots (id, sandbox_id, manifest_key, manifest_signature, size_bytes, unique_bytes, durable, host_id)
           VALUES (${'snap_' + stopped}, ${stopped}, 'local://x', 'sig', 1, 1, true, ${hostId})`;
  await pg`INSERT INTO sandbox_schedules (id, org_id, sandbox_id, cron, cmd, next_run_at)
           VALUES (${'sch_' + stopped}, ${orgId}, ${stopped}, '0 * * * *', '["echo","hi"]'::jsonb, now() + interval '1 hour')`;
  const vol = `vol_${orgId.slice(-12)}`;
  await pg`INSERT INTO volumes (id, org_id, name, size_gb, state, type, driver)
           VALUES (${vol}, ${orgId}, ${'data-' + orgId.slice(-6)}, 1, 'available', 'vol', 'vold')`;
  // An unflushed mount pins its volume (vol/volumeMountState.ts BUSY_MOUNT_STATES),
  // and the volume reaper never ends one.
  await pg`INSERT INTO volume_mounts (id, volume_id, org_id, sandbox_id, mount_path, state)
           VALUES (${'vm_' + vol}, ${vol}, ${orgId}, ${stopped}, '/data', 'unflushed')`;
  await pg`INSERT INTO browsers (id, org_id, sandbox_id) VALUES (${'brw_' + running}, ${orgId}, ${running})`;
  await pg`INSERT INTO browser_recordings (id, org_id, browser_id, guest_id, started_at, last_at, bucket, expires_at)
           VALUES (${'rec_' + running}, ${orgId}, ${'brw_' + running}, 'g1', now(), now(), ${BUCKET}, now() + interval '7 days')`;
  await pg`INSERT INTO api_keys (id, org_id, prefix, hash, scopes)
           VALUES (${'key_' + orgId}, ${orgId}, ${'pt_' + orgId.slice(-10)}, 'h', '["*"]'::jsonb)`;
  await pg`INSERT INTO webhooks (id, org_id, url) VALUES (${'wh_' + orgId}, ${orgId}, 'https://example.test/hook')`;
  await pg`INSERT INTO webhook_deliveries (id, webhook_id, org_id, event, payload)
           VALUES (${'whd_' + orgId}, ${'wh_' + orgId}, ${orgId}, 'sandbox.created', '{"name": "customer box"}'::jsonb)`;
  await pg`INSERT INTO org_secrets (id, org_id, name) VALUES (${'sec_' + orgId}, ${orgId}, 'DB_PASSWORD')`;
  await pg`INSERT INTO org_secret_versions (secret_id, gen, value_enc) VALUES (${'sec_' + orgId}, 1, '{"c": "x"}'::jsonb)`;
  await pg`INSERT INTO sandbox_secret_bindings (id, sandbox_id, org_id, secret_id, env_name, placeholder)
           VALUES (${'bnd_' + orgId}, ${stopped}, ${orgId}, ${'sec_' + orgId}, 'DB_PASSWORD', ${'ph_' + orgId})`;
  await pg`INSERT INTO agent_profiles (id, org_id, name, keys, deleted_at)
           VALUES (${'apf_' + orgId}, ${orgId}, 'ci', ${pg.json({ openai: 'sec_' + orgId })}, NULL), (${'apf_old_' + orgId}, ${orgId}, 'old', '{}'::jsonb, now())`;
  await pg`INSERT INTO oidc_trusts (id, org_id, issuer, audience, subject_pattern, scopes, ttl_seconds)
           VALUES (${'oidc_' + orgId}, ${orgId}, 'https://token.actions.githubusercontent.com', 'platinum', 'repo:acme/*', '["*"]'::jsonb, 600)`;
  await pg`INSERT INTO apps (id, org_id, slug, source, port) VALUES (${'app_' + orgId}, ${orgId}, ${'a' + orgId.slice(-8).toLowerCase()}, '{}'::jsonb, 3000)`;
  await pg`INSERT INTO app_deployments (id, app_id, org_id, seq, source, status, site_id)
           VALUES (${'dpl_' + orgId}, ${'app_' + orgId}, ${orgId}, 1, '{}'::jsonb, 'live', ${'site_' + orgId})`;
  await pg`INSERT INTO app_vms (id, app_id, deployment_id, sandbox_id, state) VALUES (${'avm_' + orgId}, ${'app_' + orgId}, ${'dpl_' + orgId}, ${running}, 'serving')`;
  await pg`INSERT INTO app_runtime (app_id, health, detail) VALUES (${'app_' + orgId}, 'unhealthy', 'GET /health answered 500')`;
  await pg`INSERT INTO app_sites (id, app_id, org_id) VALUES (${'site_' + orgId}, ${'app_' + orgId}, ${orgId})`;
  await pg`INSERT INTO app_alert_events (id, app_id, org_id, kind) VALUES (${'ale_' + orgId}, ${'app_' + orgId}, ${orgId}, 'app_down')`;
  await pg`INSERT INTO app_alert_state (app_id, org_id, kind, state, since) VALUES (${'app_' + orgId}, ${orgId}, 'app_down', 'bad', now())`;
  await pg`INSERT INTO app_crons (id, app_id, org_id, name, schedule, command) VALUES (${'crn_' + orgId}, ${'app_' + orgId}, ${orgId}, 'nightly', '0 0 * * *', '["true"]'::jsonb)`;
  await pg`INSERT INTO app_cron_runs (id, cron_id, app_id, org_id, status, scheduled_at, timeout_s, output) VALUES (${'crr_' + orgId}, ${'crn_' + orgId}, ${'app_' + orgId}, ${orgId}, 'succeeded', now(), 300, 'sent 12 mails')`;
  await pg`INSERT INTO app_pull_requests (org_id, repository_id, number, installation_id) VALUES (${orgId}, 700, 1, 90)`;
  await pg`INSERT INTO app_projects (id, org_id, name) VALUES (${'prj_' + orgId}, ${orgId}, 'shop')`;
  await pg`INSERT INTO app_log_targets (id, org_id, slot, format, host, secret_enc) VALUES (${'alt_' + orgId}, ${orgId}, 1, 'jsonl', 'logs.example.test', '{"v": 2, "n": "x", "c": "x"}'::jsonb)`;
  await pg`INSERT INTO app_log_target_state (target_id, box, org_id, rev, status, since) VALUES (${'alt_' + orgId}, 'box', ${orgId}, 1, 'ok', now())`;
  await pg`INSERT INTO git_connections (id, org_id, kind, token_enc) VALUES (${'gc_' + orgId}, ${orgId}, 'pat', '{"n": "x", "c": "x"}'::jsonb)`;
  await pg`INSERT INTO app_site_files (site_id, path, sha256, size_bytes, content_type) VALUES (${'site_' + orgId}, 'index.html', ${'c'.repeat(64)}, 1, 'text/html')`;
  await pg`INSERT INTO browser_profiles (id, org_id, name) VALUES (${'bp_' + orgId}, ${orgId}, 'shop login')`;
  const userId = s.userId;
  await pg`INSERT INTO bauth_user (id, email) VALUES (${userId}, ${userId + '@example.test'})`;
  await pg`INSERT INTO bauth_member (id, organization_id, user_id, role) VALUES (${'mem_' + orgId}, ${orgId}, ${userId}, 'owner')`;
  await pg`INSERT INTO bauth_invitation (id, organization_id, email, expires_at, inviter_id)
           VALUES (${'inv_' + orgId}, ${orgId}, 'friend@example.test', now() + interval '1 day', ${userId})`;
  await pg`INSERT INTO bauth_session (id, user_id, token, expires_at, active_organization_id)
           VALUES (${'ses_' + orgId}, ${userId}, ${'tok_' + orgId}, now() + interval '1 day', ${orgId})`;
  const client = 'ocl_' + orgId;
  await pg`INSERT INTO bauth_oauth_client (id, client_id, name, redirect_uris, reference_id) VALUES (${client}, ${client}, 'their tool', '{https://example.test/cb}', ${orgId})`;
  await signIn(OURS, userId, orgId);
  await signIn(client, STRANGER, 'org_elsewhere');
  await pg`INSERT INTO runner_installations (installation_id, org_id, account_login, link_method)
           VALUES (${Math.floor(Math.random() * 1e12)}, ${orgId}, 'acme', 'app')`;
  await pg`INSERT INTO orphan_backups (s3_key, sandbox_id, bucket, size_bytes, org_id)
           VALUES (${keys[8]}, ${'sbx_gone_' + orgId.slice(-6)}, ${BUCKET}, 10, ${orgId})`;
  // Kept: the money and the audit trail.
  await pg`INSERT INTO credit_ledger (id, org_id, amount_micros, balance_after_micros, type)
           VALUES (${'led_' + orgId}, ${orgId}, 5000000, 5000000, 'grant')`;
  await pg`INSERT INTO billing_events (id, org_id, event_type, quantity, unit_price_micros, ts)
           VALUES (${'be_' + orgId}, ${orgId}, 'compute', 60, 1, now())`;
  await pg`INSERT INTO audit_events (id, org_id, action, created_at) VALUES (${'aud_' + orgId}, ${orgId}, 'sandbox.create', now())`;
  if (opts.archivedDaysAgo !== undefined) {
    await pg`INSERT INTO org_tombstones (org_id, name, email, deleted_at, reason)
             VALUES (${orgId}, 'test org', 'billing@example.test', now() - make_interval(days => ${opts.archivedDaysAgo}), 'organization.delete')`;
  }
  return s;
}

const objectsOf = (s: Seeded) => s.keys.filter((k) => objects.has(k));

/** What the platform would do between passes: hosts finish their commands, the
 *  billing close-out finalizes deleted sandboxes, and time moves past the
 *  volume settle and the cross-region template delay. */
async function theWorldMovesOn(orgId: string): Promise<void> {
  await pg`UPDATE host_commands SET status = 'done', finished_at = now()
            WHERE status IN ('pending', 'in_progress') AND host_id IN (SELECT host_id FROM sandboxes WHERE org_id = ${orgId} AND host_id IS NOT NULL
                                                                        UNION SELECT unnest(${hosts}::text[]))`;
  await pg`UPDATE sandbox_billing_watermark SET finalized_at = now()
            WHERE finalized_at IS NULL AND sandbox_id IN (SELECT id FROM sandboxes WHERE org_id = ${orgId} AND deleted_at IS NOT NULL)`;
  await pg`UPDATE volumes SET deleted_at = deleted_at - interval '8 days' WHERE org_id = ${orgId} AND deleted_at IS NOT NULL`;
  await pg`UPDATE org_erasures SET started_at = started_at - interval '4 days' WHERE org_id = ${orgId} AND started_at IS NOT NULL`;
}

/** The measurement the evidence file quotes: rows (every inventory kind but the
 *  sandboxes_live subset) and objects the org still holds. */
async function leftOf(s: Seeded, home: boolean): Promise<{ rows: number; objects: number }> {
  const inv = await orgErasureInventory(s.orgId, { home });
  const rows = Object.entries(inv).filter(([k]) => k !== 'sandboxes_live').reduce((a, [, v]) => a + v, 0);
  return { rows, objects: objectsOf(s).length };
}

async function eraseToTheEnd(orgId: string, home = true, maxPasses = 12) {
  const s = seeded.find((x) => x.orgId === orgId)!;
  const start = await leftOf(s, home);
  for (let i = 0; i < maxPasses; i++) {
    const results = await orgErasurePass({ mode: 'on', limit: 50, home });
    const mine = results.find((r) => r.orgId === orgId);
    if (mine?.outcome === 'erased') {
      const end = await leftOf(s, home);
      console.log(`[org-erasure.int] ${orgId}: ${start.rows} rows + ${start.objects} objects before, ${end.rows} rows + ${end.objects} objects after ${i + 1} passes`);
      return { passes: i + 1, result: mine };
    }
    await theWorldMovesOn(orgId);
  }
  const end = await leftOf(s, home);
  console.log(`[org-erasure.int] ${orgId}: ${start.rows} rows + ${start.objects} objects before, ${end.rows} rows + ${end.objects} objects after ${maxPasses} passes`);
  const [row] = await pg`SELECT state, remaining, last_error FROM org_erasures WHERE org_id = ${orgId}`;
  throw new Error(`org ${orgId} not erased after ${maxPasses} passes: ${JSON.stringify(row)}`);
}

const nonZero = (m: Record<string, number>) => Object.fromEntries(Object.entries(m).filter(([, v]) => v > 0));

let A: Seeded, B: Seeded, C: Seeded, I: Seeded;
let before: Record<string, Record<string, number>> = {};

beforeAll(async () => {
  if (!DB_READY) return;
  await loadConfig();
  __setOrgErasureStoreForTest(store);
  await pg`INSERT INTO bauth_user (id, email) VALUES (${STRANGER}, ${STRANGER + '@example.test'})`;
  await pg`INSERT INTO bauth_oauth_client (id, client_id, redirect_uris) VALUES (${OURS}, ${OURS}, '{https://example.test/cb}')`;
  A = await seedOrg({ archivedDaysAgo: 31 });
  B = await seedOrg({});
  C = await seedOrg({ archivedDaysAgo: 10 });
  I = await seedOrg({ archivedDaysAgo: 31, internal: true });
  await pg`INSERT INTO regional_create_generations (org_id, operation_id, generation, closed_at, resource_id)
    VALUES (${A.orgId}, 'erasure-retained-fence', 1, now(), 'erased-resource')`;
  for (const s of [A, B, C, I]) before[s.orgId] = await orgErasureInventory(s.orgId, { home: true });
});

afterAll(async () => {
  __setOrgErasureStoreForTest(undefined);
  __setConfigValueForTest(K.ORG_ERASURE, undefined);
  if (DB_READY) {
    await flushAudit();
    for (const s of seeded) {
      const ids = (await pg`SELECT id FROM sandboxes WHERE org_id = ${s.orgId}`).map((r: any) => r.id);
      await pg`DELETE FROM host_commands WHERE sandbox_id = ANY(${[...ids, ...s.sandboxes]})`;
      await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id = ANY(${s.sandboxes})`;
      for (const t of ['sandbox_secret_bindings', 'sandbox_schedules', 'browser_recordings', 'browsers', 'orphan_backups',
                       'runner_installations', 'api_keys', 'webhook_deliveries', 'webhooks', 'agent_profiles', 'oidc_trusts', 'apps',
                       'app_sites', 'app_alert_events', 'app_alert_state', 'app_crons', 'app_cron_runs', 'app_pull_requests', 'app_projects', 'app_log_targets', 'app_log_target_state', 'git_connections', 'browser_profiles', 'org_erasures', 'billing_events', 'volume_directory']) {
        await pg.unsafe(`DELETE FROM ${t} WHERE org_id = $1`, [s.orgId]);
      }
      for (const t of ['app_vms', 'app_runtime']) await pg.unsafe(`DELETE FROM ${t} WHERE app_id = $1`, ['app_' + s.orgId]);
      await pg`DELETE FROM snapshots WHERE sandbox_id = ANY(${s.sandboxes})`;
      await pg`DELETE FROM org_secrets WHERE org_id = ${s.orgId}`;
      await pg`DELETE FROM sandboxes WHERE org_id = ${s.orgId}`;
      await pg`DELETE FROM volume_mounts WHERE volume_id IN (SELECT id FROM volumes WHERE org_id = ${s.orgId})`;
      await pg`DELETE FROM volumes WHERE org_id = ${s.orgId}`;
      await pg`DELETE FROM templates WHERE org_id = ${s.orgId}`;
      await pg`DELETE FROM bauth_oauth_client WHERE reference_id = ${s.orgId}`;
      await pg`DELETE FROM bauth_session WHERE user_id = ${s.userId}`;
      await pg`DELETE FROM bauth_invitation WHERE organization_id = ${s.orgId}`;
      await pg`DELETE FROM bauth_member WHERE organization_id = ${s.orgId}`;
      await pg`DELETE FROM bauth_user WHERE id = ${s.userId}`;
      // Test participants have stopped; fixture-only removal is not a production cleanup.
      await pg`DELETE FROM regional_create_generations WHERE org_id = ${s.orgId}`;
      await cleanupOrg(pg, s.orgId);
    }
    await pg`DELETE FROM bauth_oauth_client WHERE client_id = ${OURS}`;
    await pg`DELETE FROM bauth_user WHERE id = ${STRANGER}`;
    for (const t of extraTemplates) await pg`DELETE FROM templates WHERE id = ${t}`;
    for (const h of hosts) { await pg`DELETE FROM host_commands WHERE host_id = ${h}`; await pg`DELETE FROM hosts WHERE id = ${h}`; }
  }
  await pg.end();
});

describe('org erasure (DPA Section 6)', () => {
  dbTest('the seeded orgs hold data in every store the erasure covers', async () => {
    for (const s of [A, B, C, I]) {
      const inv = before[s.orgId];
      for (const k of ['sandboxes', 'durable_snapshots', 'volumes', 'template_regions', 'browsers', 'browser_recordings',
                       'api_keys', 'webhooks', 'webhook_deliveries', 'org_secrets', 'sandbox_secret_bindings', 'agent_profiles', 'oidc_trusts',
                       'apps', 'app_deployments', 'app_vms', 'app_runtime', 'app_sites', 'app_alert_events', 'app_alert_state', 'app_crons', 'app_cron_runs', 'app_pull_requests', 'app_projects', 'app_log_targets', 'app_log_target_state', 'git_connections', 'browser_profiles', 'members', 'invitations', 'sessions_active_org', 'org_profile',
                       'bauth_oauth_client', ...SIGN_INS, 'templates', 'sandbox_schedules', 'runner_installations', 'orphan_backups']) {
        expect(inv[k], `${s.orgId} ${k}`).toBeGreaterThan(0);
      }
      expect(objectsOf(s).length).toBe(s.keys.length);
    }
  });

  dbTest('off does nothing at all, and is the default', async () => {
    __setConfigValueForTest(K.ORG_ERASURE, undefined);
    expect(await orgErasurePass({ home: true })).toEqual([]);
    const [r] = await pg`SELECT count(*)::int AS n FROM org_erasures WHERE org_id = ANY(${[A.orgId, B.orgId, C.orgId, I.orgId]})`;
    expect(r.n).toBe(0);
  });

  dbTest('dry_run reports what it would erase for the due orgs only, and erases nothing', async () => {
    __setConfigValueForTest(K.ORG_ERASURE, 'dry_run');
    const results = await orgErasurePass({ limit: 50, home: true });
    const due = results.map((r) => r.orgId).sort();
    expect(due).toEqual([A.orgId, I.orgId].sort());
    for (const r of results) {
      expect(r.outcome).toBe('planned');
      expect(r.remaining.sandboxes).toBe(3);
      expect(r.remaining.api_keys).toBe(1);
      expect(r.remaining.volume_objects).toBe(2);
      expect(r.remaining.static_site_objects).toBe(2);
    }
    for (const s of [A, B, C, I]) {
      expect(nonZero(await orgErasureInventory(s.orgId, { home: true }))).toEqual(nonZero(before[s.orgId]));
      expect(objectsOf(s).length).toBe(s.keys.length);
    }
    const rows = await pg`SELECT org_id, state, mode, remaining FROM org_erasures ORDER BY org_id`;
    expect(rows.map((r: any) => r.org_id).sort()).toEqual([A.orgId, I.orgId].sort());
    for (const r of rows) { expect(r.state).toBe('planned'); expect(r.mode).toBe('dry_run'); expect(r.remaining.sandboxes).toBe(3); }
    const [cmds] = await pg`SELECT count(*)::int AS n FROM host_commands WHERE sandbox_id = ANY(${A.sandboxes})`;
    expect(cmds.n).toBe(0);
  });

  dbTest('on erases a due org to nothing, keeps its money and audit records, and never touches a live or in-window org', async () => {
    __setConfigValueForTest(K.ORG_ERASURE, 'on');
    const { passes } = await eraseToTheEnd(A.orgId);
    expect(passes).toBeGreaterThan(1);       // the host, the bill and the settle are waited for, not skipped

    // Nothing of A is left: every row kind and every object.
    expect(nonZero(await orgErasureInventory(A.orgId, { home: true }))).toEqual({});
    expect(objectsOf(A)).toEqual([]);
    expect((await pg`SELECT 1 FROM app_site_files WHERE site_id = ${'site_' + A.orgId}`).length).toBe(0);
    expect((await pg`SELECT id FROM agent_profiles WHERE org_id = ${A.orgId}`).length).toBe(0);
    const [env] = await pg`SELECT count(*)::int AS n FROM sandboxes WHERE org_id = ${A.orgId}`;
    expect(env.n).toBe(0);
    const [tpl] = await pg`SELECT count(*)::int AS n FROM templates WHERE org_id = ${A.orgId}`;
    expect(tpl.n).toBe(0);
    // Its people signed in through our client, and a stranger through its own. The same two of B stay.
    expect(await signInsOf(A.orgId)).toEqual([0, 0, 0]);
    expect(await signInsOf(B.orgId)).toEqual([2, 2, 2]);
    const [org] = await pg`SELECT name, logo, metadata FROM bauth_organization WHERE id = ${A.orgId}`;
    expect(org.name).toBe('test org');       // the billing identity stays
    expect(org.logo).toBeNull();
    expect(org.metadata).toEqual({ system: { x: 1 } });
    // The host was told to delete the boxes and the durable snapshot dir.
    const ops = (await pg`SELECT op FROM host_commands WHERE sandbox_id = ANY(${A.sandboxes})`).map((r: any) => r.op).sort();
    expect(ops).toContain('sandbox.delete');
    expect(ops).toContain('snapshot.delete');

    // A paused old generation must remain fenced after org erasure, even though
    // its original resource has disappeared and public receipt retention ended.
    const [fence] = await pg`SELECT closed_at, resource_id FROM regional_create_generations
      WHERE org_id = ${A.orgId} AND operation_id = 'erasure-retained-fence' AND generation = 1`;
    expect(fence.closed_at).not.toBeNull();
    expect(fence.resource_id).toBe('erased-resource');

    // Kept: the ledger, billing events, the tombstone, the audit trail, and the evidence row.
    for (const t of ['credit_ledger', 'billing_events', 'org_tombstones', 'audit_events']) {
      const [k] = await pg.unsafe(`SELECT count(*)::int AS n FROM ${t} WHERE org_id = $1`, [A.orgId]);
      expect(k.n, t).toBeGreaterThan(0);
    }
    const [ev] = await pg`SELECT state, mode, started_at, erased_at, erased, remaining FROM org_erasures WHERE org_id = ${A.orgId}`;
    expect(ev.state).toBe('erased');
    expect(ev.erased_at).not.toBeNull();
    expect(ev.remaining).toEqual({});
    expect(ev.erased.sandboxes).toBe(3);
    await flushAudit();
    const audits = (await pg`SELECT action FROM audit_events WHERE org_id = ${A.orgId} AND action LIKE 'org.erasure_%'`).map((r: any) => r.action).sort();
    expect(audits).toEqual(['org.erasure_completed', 'org.erasure_started']);

    // The internal org, archived as long, is erased the same way: archived is the only test.
    await eraseToTheEnd(I.orgId);
    expect(nonZero(await orgErasureInventory(I.orgId, { home: true }))).toEqual({});
    expect(objectsOf(I)).toEqual([]);

    // Isolation: the live org and the org inside its return window are exactly as they were.
    for (const s of [B, C]) {
      expect(nonZero(await orgErasureInventory(s.orgId, { home: true }))).toEqual(nonZero(before[s.orgId]));
      expect(objectsOf(s).length).toBe(s.keys.length);
      const [st] = await pg`SELECT count(*)::int AS n FROM sandboxes WHERE org_id = ${s.orgId} AND deleted_at IS NULL`;
      expect(st.n).toBe(3);
      const [env2] = await pg`SELECT env_vars FROM sandboxes WHERE id = ${s.sandboxes[0]}`;
      expect(env2.env_vars).toEqual({ API_TOKEN: 's3cr3t' });
      const [o] = await pg`SELECT logo FROM bauth_organization WHERE id = ${s.orgId}`;
      expect(o.logo).not.toBeNull();
      const [e] = await pg`SELECT count(*)::int AS n FROM org_erasures WHERE org_id = ${s.orgId}`;
      expect(e.n).toBe(0);
    }
  });

  dbTest('a region that is not the home one erases its own git connections and sign-ins, and leaves the global rows to the home region', async () => {
    __setConfigValueForTest(K.ORG_ERASURE, 'on');
    const G = await seedOrg({ archivedDaysAgo: 33 });
    await eraseToTheEnd(G.orgId, false);
    expect((await pg`SELECT id FROM git_connections WHERE org_id = ${G.orgId}`).length).toBe(0);
    const left = nonZero(await orgErasureInventory(G.orgId, { home: true }));
    expect(left).toMatchObject({ api_keys: 1, apps: 1, org_secrets: 1, agent_profiles: 2, bauth_oauth_client: 1, members: 1 });
    expect(await signInsOf(G.orgId)).toEqual([0, 0, 0]);
    expect(objectsOf(G)).toEqual([]);
  });

  dbTest('there it finds the VMs and the health of an app by its row or by its releases, whichever is left', async () => {
    __setConfigValueForTest(K.ORG_ERASURE, 'on');
    // The home region was first, or the app had been deleted before. With replica role, as replication applies it: no cascade.
    for (const gone of ['apps', 'app_deployments']) {
      const J = await seedOrg({ archivedDaysAgo: 34 });
      await pg.begin(async (tx: any) => {
        await tx`SET LOCAL session_replication_role = replica`;
        await tx.unsafe(`DELETE FROM ${gone} WHERE org_id = $1`, [J.orgId]);
      });
      expect(await orgErasureInventory(J.orgId, { home: false }), `without ${gone}`).toMatchObject({ app_vms: 1, app_runtime: 1 });
      await eraseToTheEnd(J.orgId, false);
      for (const t of ['app_vms', 'app_runtime']) {
        expect((await pg.unsafe(`SELECT 1 FROM ${t} WHERE app_id = $1`, ['app_' + J.orgId])).length, `${t} without ${gone}`).toBe(0);
      }
    }
  });

  dbTest('an app keeps its rows while a sandbox of the org is still to be ended', async () => {
    __setConfigValueForTest(K.ORG_ERASURE, 'on');
    const L = await seedOrg({ archivedDaysAgo: 36 });
    // Three more than one pass ends.
    await pg`INSERT INTO sandboxes SELECT (jsonb_populate_record(s, jsonb_build_object('id', s.id || '_' || n))).*
               FROM sandboxes s, generate_series(1, 200) n WHERE s.id = ${L.sandboxes[2]}`;
    const [first] = (await orgErasurePass({ mode: 'on', limit: 50, home: true })).filter((r) => r.orgId === L.orgId);
    expect(first.blocked.apps_wait_for_sandboxes).toBe(3);
    expect(first.remaining).toMatchObject({ sandboxes_live: 3, app_vms: 1, app_runtime: 1, app_deployments: 1, apps: 1 });
    await eraseToTheEnd(L.orgId);
  });

  dbTest('the operator plan (GET /internal/admin/org-erasure/:orgId) says why each org is or is not due', async () => {
    const plans = Object.fromEntries(await Promise.all([A, B, C, I].map(async (s) => [s.orgId, await orgErasurePlan(s.orgId)] as const)));
    expect(plans[B.orgId]).toMatchObject({ eligible: false, reason: 'not_archived', archived_at: null });
    expect((plans[B.orgId].inventory as Record<string, number>).api_keys).toBe(1);
    expect(plans[C.orgId]).toMatchObject({ eligible: false, reason: 'in_return_window' });
    expect(plans[A.orgId]).toMatchObject({ eligible: false, reason: 'already_erased' });
    expect((plans[A.orgId].record as any).state).toBe('erased');
    const a = plans[A.orgId] as any;
    expect(new Date(a.deadline_at).getTime() - new Date(a.archived_at).getTime()).toBe(90 * 86_400_000);
  });

  dbTest('a second pass changes nothing and writes no second completion', async () => {
    __setConfigValueForTest(K.ORG_ERASURE, 'on');
    const results = await orgErasurePass({ limit: 50, home: true });
    expect(results.map((r) => r.orgId)).not.toContain(A.orgId);
    await flushAudit();
    const [n] = await pg`SELECT count(*)::int AS n FROM audit_events WHERE org_id = ${A.orgId} AND action = 'org.erasure_completed'`;
    expect(n.n).toBe(1);
  });

  dbTest('an org another control plane holds is skipped until its claim expires', async () => {
    __setConfigValueForTest(K.ORG_ERASURE, 'on');
    const D = await seedOrg({ archivedDaysAgo: 45 });
    await pg`INSERT INTO org_erasures (org_id, archived_at, mode, claimed_by, claim_expires_at)
             VALUES (${D.orgId}, now() - interval '45 days', 'on', 'other-cp', now() + interval '10 minutes')`;
    const held = await orgErasurePass({ mode: 'on', limit: 50, home: true });
    expect(held.map((r) => r.orgId)).not.toContain(D.orgId);
    const [st] = await pg`SELECT count(*)::int AS n FROM sandboxes WHERE org_id = ${D.orgId} AND deleted_at IS NULL`;
    expect(st.n).toBe(3);
    await pg`UPDATE org_erasures SET claim_expires_at = now() - interval '1 second' WHERE org_id = ${D.orgId}`;
    await eraseToTheEnd(D.orgId);
    expect(objectsOf(D)).toEqual([]);
  });

  dbTest('two control planes at once: at most one works the org, and it is erased once', async () => {
    __setConfigValueForTest(K.ORG_ERASURE, 'on');
    const E = await seedOrg({ archivedDaysAgo: 50 });
    const [r1, r2] = await Promise.all([
      orgErasurePass({ mode: 'on', limit: 50, home: true, claimer: 'cp-blue' }),
      orgErasurePass({ mode: 'on', limit: 50, home: true, claimer: 'cp-green' }),
    ]);
    const outcomes = [...r1, ...r2].filter((r) => r.orgId === E.orgId).map((r) => r.outcome);
    expect(outcomes.filter((o) => o === 'erasing' || o === 'erased').length).toBeLessThanOrEqual(1);
    await eraseToTheEnd(E.orgId);
    await flushAudit();
    const audits = (await pg`SELECT action FROM audit_events WHERE org_id = ${E.orgId} AND action LIKE 'org.erasure_%'`).map((r: any) => r.action).sort();
    expect(audits).toEqual(['org.erasure_completed', 'org.erasure_started']);
    expect(objectsOf(E)).toEqual([]);
  });

  dbTest('files another template still names are kept: a template derived across orgs keeps its manifest and its host dir', async () => {
    __setConfigValueForTest(K.ORG_ERASURE, 'on');
    const F = await seedOrg({ archivedDaysAgo: 40 });
    // A platform template P the erased org derived its own template from: F's
    // child names P's manifest and shares P's host dir (api/templates.ts /derive).
    const P = await makeTemplate(pg, { hostId: F.hostId });
    extraTemplates.push(P);
    const pManifest = `${PREFIX}/templates/${P}/rootfs.manifest`;
    objects.add(pManifest);
    await pg`UPDATE templates SET manifest_s3_key = ${pManifest}, rootfs_path = ${`/var/platinum/templates/pdir_${P.slice(-6)}/rootfs.ext4`} WHERE id = ${P}`;
    await pg`UPDATE templates SET manifest_s3_key = ${pManifest}, rootfs_path = ${`/var/platinum/templates/pdir_${P.slice(-6)}/rootfs.ext4`} WHERE id = ${F.templateId}`;
    // And a global template G derived FROM the erased org's template: it names a file under F's template dir.
    const G = await makeTemplate(pg, { hostId: F.hostId });
    extraTemplates.push(G);
    const sharedChild = `${PREFIX}/templates/${F.templateId}/shared.manifest`;
    objects.add(sharedChild);
    await pg`UPDATE templates SET manifest_s3_key = ${sharedChild} WHERE id = ${G}`;
    await eraseToTheEnd(F.orgId);
    expect(objects.has(pManifest)).toBe(true);                    // outside the erased template's dir: never touched
    expect(objects.has(sharedChild)).toBe(true);                  // inside it, but G names it: kept with G
    expect(objects.has(`${PREFIX}/templates/${F.templateId}/rootfs.manifest`)).toBe(false);
    const evicts = (await pg`SELECT payload FROM host_commands WHERE op = 'template.evict' AND host_id = ${F.hostId}`).map((r: any) => r.payload?.name);
    expect(evicts).not.toContain(`pdir_${P.slice(-6)}`);          // P still lives in that dir
    const [p] = await pg`SELECT state FROM templates WHERE id = ${P}`;
    expect(p.state).toBe('ready');
  });

  dbTest('a templates step that fails keeps the rows; the org\'s own base and derived templates still have their shared dir evicted', async () => {
    __setConfigValueForTest(K.ORG_ERASURE, 'on');
    const H = await seedOrg({ archivedDaysAgo: 35 });
    // A seed derived from H's own template: same host dir, both H's.
    const D = await makeTemplate(pg, { hostId: H.hostId });
    const dir = `hdir_${H.templateId.slice(-6)}`;
    await pg`UPDATE templates SET org_id = ${H.orgId}, rootfs_path = ${`/var/platinum/templates/${dir}/rootfs.ext4`} WHERE id = ANY(${[H.templateId, D]})`;
    // The object store fails every listing under templates/ for one pass.
    let failTemplates = true;
    __setOrgErasureStoreForTest({ ...store, async list(b, p, max) {
      if (failTemplates && p.includes('/templates/')) throw new Error('simulated S3 outage');
      return store.list(b, p, max);
    } });
    await orgErasurePass({ mode: 'on', limit: 50, home: true });
    const [rows] = await pg`SELECT count(*)::int AS n FROM templates WHERE org_id = ${H.orgId}`;
    expect(rows.n).toBe(2);                                        // the rows wait: their files were not erased
    const [rec] = await pg`SELECT templates, last_error FROM org_erasures WHERE org_id = ${H.orgId}`;
    expect(Object.keys(rec.templates).sort()).toEqual([H.templateId, D].sort());   // recorded before any delete
    expect(String(rec.last_error)).toContain('simulated S3 outage');
    failTemplates = false;
    __setOrgErasureStoreForTest(store);
    await eraseToTheEnd(H.orgId);
    const evicts = (await pg`SELECT payload FROM host_commands WHERE op = 'template.evict' AND host_id = ${H.hostId}`).map((r: any) => r.payload?.name);
    expect(evicts).toContain(dir);
    const [gone] = await pg`SELECT count(*)::int AS n FROM templates WHERE org_id = ${H.orgId}`;
    expect(gone.n).toBe(0);
  });

  dbTest('a sandbox hard-deleted 30+ days ago loses the objects left behind; a younger one, or one with a row again, keeps them', async () => {
    const s = await seedOrg({});
    const [old1, young, back] = s.sandboxes;
    // One more, whose objects sit in another region's bucket: skipped, never a stop.
    const far = await makeSandbox(pg, { orgId: s.orgId, templateId: s.templateId, hostId: null }, { state: 'stopped' });
    await pg`UPDATE sandboxes SET snap_refs_bucket = 'pt-other-region', snap_refs_rootfs_key = ${`${PREFIX}/vms/${far}/rootfs.manifest`} WHERE id = ${far}`;
    await pg`DELETE FROM sandboxes WHERE id = ${far}`;
    const keysOf = (id: string) => [`${PREFIX}/archives/${id}.tar.zst`, `${PREFIX}/vms/${id}/rootfs.manifest`,
      `${PREFIX}/vms/${id}/generations/1500000000000-${'c'.repeat(32)}/rootfs.manifest`];
    for (const id of [old1, young, back]) {
      for (const k of keysOf(id)) objects.add(k);
      await pg`UPDATE sandboxes SET archive_s3_key = ${keysOf(id)[0]}, archive_s3_bucket = ${BUCKET},
                 snap_refs_bucket = ${BUCKET}, snap_refs_rootfs_key = ${keysOf(id)[1]}, backup_s3_key = NULL WHERE id = ${id}`;
    }
    // Hard deletes, as the failed-start bound does: the ledger trigger records the keys.
    await pg`DELETE FROM snapshots WHERE sandbox_id = ANY(${s.sandboxes})`;
    await pg`DELETE FROM sandbox_secret_bindings WHERE sandbox_id = ANY(${s.sandboxes})`;
    await pg`DELETE FROM sandbox_schedules WHERE sandbox_id = ANY(${s.sandboxes})`;
    await pg`DELETE FROM browsers WHERE sandbox_id = ANY(${s.sandboxes})`.catch(() => {});
    await pg`DELETE FROM sandboxes WHERE id = ANY(${[old1, back]})`;
    // Everything in the ledger so far is 31 days old; then the young one is deleted now.
    await pg`UPDATE sandbox_deletions SET recorded_at = recorded_at - interval '31 days'`;
    await pg`DELETE FROM sandboxes WHERE id = ${young}`;
    // `back` has a row again (adopted): its objects are owned.
    await makeSandbox(pg, { orgId: s.orgId, templateId: s.templateId, hostId: null }, { id: back, state: 'stopped' });
    // dry_run lists what it would delete and deletes nothing.
    const dry = await rowlessSandboxSweep('dry_run', { limit: 100_000 });
    expect(dry.objects).toBeGreaterThanOrEqual(3);
    expect(dry.foreign).toBeGreaterThanOrEqual(1);
    for (const id of [old1, young, back]) for (const k of keysOf(id)) expect(objects.has(k)).toBe(true);
    // A cap of 1 object a pass stops at the first row and resumes there.
    const capped = await rowlessSandboxSweep('on', { limit: 100_000, maxObjects: 1 });
    expect(capped.objects).toBeLessThanOrEqual(3);
    const on = await rowlessSandboxSweep('on', { limit: 100_000, maxObjects: 100_000 });
    expect(capped.objects + on.objects).toBeGreaterThanOrEqual(3);
    for (const k of keysOf(old1)) expect(objects.has(k), k).toBe(false);
    for (const k of keysOf(young)) expect(objects.has(k), k).toBe(true);
    for (const k of keysOf(back)) expect(objects.has(k), k).toBe(true);
    // The cursor stopped before the young row: a second pass deletes nothing new.
    const again = await rowlessSandboxSweep('on', { limit: 100_000, maxObjects: 100_000 });
    expect(again.objects).toBe(0);
  });

  dbTest('a region\'s copy of a template whose row is gone (as a replica applies a delete) is erased', async () => {
    const s = await seedOrg({});
    const T = await makeTemplate(pg, { hostId: s.hostId });
    extraTemplates.push(T);
    const k = `${PREFIX}/templates/${T}/rootfs.manifest`;
    objects.add(k);
    await pg`INSERT INTO template_regions (template_id, region, bucket, manifest_key, state) VALUES (${T}, 'test-dc', ${BUCKET}, ${k}, 'ready')`;
    expect((await orphanTemplateCopySweep('on')).done).toBe(0);  // its row exists: nothing to do
    // Logical replication applies the home region's DELETE with replica role: no cascade.
    await pg.begin(async (tx: any) => {
      await tx`SET LOCAL session_replication_role = replica`;
      await tx`DELETE FROM templates WHERE id = ${T}`;
    });
    // A sandbox in this region still names it: kept.
    const user = await makeSandbox(pg, { orgId: s.orgId, templateId: s.templateId, hostId: null }, { state: 'stopped' });
    await pg`UPDATE sandboxes SET template_id = ${T} WHERE id = ${user}`.catch(async () => {
      await pg.begin(async (tx: any) => { await tx`SET LOCAL session_replication_role = replica`; await tx`UPDATE sandboxes SET template_id = ${T} WHERE id = ${user}`; });
    });
    expect((await orphanTemplateCopySweep('on')).done).toBe(0);
    expect(objects.has(k)).toBe(true);
    await pg`DELETE FROM sandboxes WHERE id = ${user}`;
    expect((await orphanTemplateCopySweep('dry_run')).orphans).toBeGreaterThanOrEqual(1);
    expect(objects.has(k)).toBe(true);
    await orphanTemplateCopySweep('on');
    expect(objects.has(k)).toBe(false);
    const [n] = await pg`SELECT count(*)::int AS n FROM template_regions WHERE template_id = ${T}`;
    expect(n.n).toBe(0);
  });

  dbTest('an org restored before or during its erasure is left alone', async () => {
    __setConfigValueForTest(K.ORG_ERASURE, 'on');
    const R = await seedOrg({ archivedDaysAgo: 40 });
    await pg`DELETE FROM org_tombstones WHERE org_id = ${R.orgId}`;
    const results = await orgErasurePass({ mode: 'on', limit: 50, home: true });
    expect(results.map((r) => r.orgId)).not.toContain(R.orgId);
    const [st] = await pg`SELECT count(*)::int AS n FROM sandboxes WHERE org_id = ${R.orgId} AND deleted_at IS NULL`;
    expect(st.n).toBe(3);
    expect(objectsOf(R).length).toBe(R.keys.length);
  });
});
