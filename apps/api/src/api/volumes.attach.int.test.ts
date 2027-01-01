// Hot attach is idempotent: the same attach asked again answers with the mount
// it already made.
//
// Prod E2E 2026-10-17 (40 sandboxes attaching at once): an attach whose mount
// had landed answered 503 when its connection dropped on a later read, and the
// client's retry then got 409 path_exists for the very mount it asked for.
// Drives the real route against real Postgres; a stand-in host agent completes
// each volume.mount command.

import { afterAll, beforeAll, expect } from 'bun:test';
import { Hono } from 'hono';
import { operationMetrics, operationStageSeconds, syncReliabilityMetrics } from '../reliabilityMetrics';
import { requestScope } from '../db/backgroundStatements';
import { dbTest, DB_READY, intPg } from '../test/integration';
import { cleanupOrg, makeHost, makeOrg, makeSandbox, makeTemplate } from '../test/factories';
import { newCommitId, newVolumeId } from '../vol/paths';
import { sandboxVolumesRoute } from './volumes';
import { objectStorageForFile } from '../test/objectStorage';
// Volumes follow object storage; a placeholder bucket turns them on.
objectStorageForFile();

const pg = intPg();
const sha = (c: string) => c.repeat(64).slice(0, 64);
const FP = 'a'.repeat(64);
let ORG = '', hostId = '', tpl = '', volId = '', volName = '';
const sbxIds: string[] = [];

const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', operationMetrics);
app.use('*', async (c, next) => {
  c.set('auth', { role: 'user', orgId: ORG, orgRole: 'owner', apiKeyId: null, userId: null });
  await next();
});
app.route('/v1/sandboxes', sandboxVolumesRoute);

const attach = (sbx: string, body: Record<string, unknown>) => app.request(`/v1/sandboxes/${sbx}/volumes/_`, {
  method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
});

// The stand-in host: completes every pending volume.mount the way the agent
// reports one (command done, mount row mounted).
let hostRunning = true;
const hostLoop = (async () => {
  while (hostRunning) {
    if (DB_READY && hostId) {
      const done = await pg`UPDATE host_commands SET status = 'done', result = '{}'::jsonb
                             WHERE host_id = ${hostId} AND op = 'volume.mount' AND status = 'pending' RETURNING id`;
      for (const r of done) await pg`UPDATE volume_mounts SET state = 'mounted' WHERE command_id = ${r.id} AND state = 'pending'`;
    }
    await Bun.sleep(30);
  }
})();

async function sandbox(): Promise<string> {
  const id = await makeSandbox(pg, { orgId: ORG, templateId: tpl, hostId }, { state: 'running' });
  sbxIds.push(id);
  return id;
}
const mountCommands = (sbx: string) => pg`SELECT count(*)::int AS n FROM host_commands WHERE sandbox_id = ${sbx} AND op = 'volume.mount'`.then((r) => r[0].n);
const liveMounts = (sbx: string) => pg`SELECT id FROM volume_mounts WHERE sandbox_id = ${sbx} AND unmounted_at IS NULL`;

beforeAll(async () => {
  if (!DB_READY) return;
  ORG = await makeOrg(pg);
  hostId = await makeHost(pg, { state: 'ready' });
  await pg`UPDATE hosts SET vol_v = 5, vol_config_fingerprint = ${FP} WHERE id = ${hostId}`;
  tpl = await makeTemplate(pg);
  volId = newVolumeId(); volName = volId.toLowerCase();
  const head = newCommitId();
  await pg`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, storage_config_fingerprint,
             gateway_host_id, vol_format, commit_seq, sync_mode)
           VALUES (${volId}, ${ORG}, ${volName}, 'vol', 'vold', 'volume', 'available', 1, 1073741824, ${FP}, ${hostId}, 1, 1, 'drive')`;
  await pg`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, author_kind, image_sha, index_sha, size_bytes, s3_written)
           VALUES (${head}, ${volId}, ${ORG}, 1, true, 'init', 'system', ${sha('1')}, ${sha('e')}, 1073741824, true)`;
  await pg`UPDATE volumes SET head_commit_id = ${head} WHERE id = ${volId}`;
});

afterAll(async () => {
  hostRunning = false; await hostLoop;
  if (!DB_READY) return pg.end();
  await pg`DELETE FROM volume_mounts WHERE volume_id = ${volId}`;
  await pg`DELETE FROM host_commands WHERE host_id = ${hostId}`;
  await pg`DELETE FROM volume_commits WHERE volume_id = ${volId}`;
  await pg`DELETE FROM volumes WHERE id = ${volId}`;
  await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id IN ${pg(sbxIds)}`;
  await pg`DELETE FROM sandboxes WHERE id IN ${pg(sbxIds)}`;
  await cleanupOrg(pg, ORG);
  await pg.end();
});

dbTest('the same attach asked twice answers 200 with the first mount, and the host is told once', async () => {
  const sbx = await sandbox();
  const first = await attach(sbx, { mount_path: '/data', volume: volName });
  expect(first.status).toBe(201);
  const a = await first.json() as any;
  const again = await attach(sbx, { mount_path: '/data', volume: volName });
  expect(again.status).toBe(200);
  expect((await again.json() as any).id).toBe(a.id);
  expect(await mountCommands(sbx)).toBe(1);
  expect((await liveMounts(sbx)).length).toBe(1);
});

dbTest('a different attach at a used path is still a 409 path_exists', async () => {
  const sbx = await sandbox();
  expect((await attach(sbx, { mount_path: '/data', volume: volName })).status).toBe(201);
  for (const body of [
    { mount_path: '/data', volume: volName, read_only: true },
    { mount_path: '/data/inner', volume: volName },
  ]) {
    const r = await attach(sbx, body);
    expect(r.status).toBe(409);
    expect((await r.json() as any).code).toBe('path_exists');
  }
  expect((await liveMounts(sbx)).length).toBe(1);
});

dbTest('identical attaches racing each other make one mount, and neither gets a 409', async () => {
  const sbx = await sandbox();
  const rs = await Promise.all(Array.from({ length: 4 }, () => attach(sbx, { mount_path: '/race', volume: volName })));
  const bodies = await Promise.all(rs.map((r) => r.json() as Promise<any>));
  expect(rs.map((r) => r.status).sort()).toEqual([200, 200, 200, 201]);
  expect(new Set(bodies.map((b) => b.id)).size).toBe(1);
  expect(await mountCommands(sbx)).toBe(1);
});

// Read-only, so the leaving mount is not a departing writer the new attach
// would first wait out.
dbTest('a mount that is leaving is not replayed: the attach is refused until it has gone', async () => {
  const sbx = await sandbox();
  expect((await attach(sbx, { mount_path: '/gone', volume: volName, read_only: true })).status).toBe(201);
  await pg`UPDATE volume_mounts SET state = 'unmounting' WHERE sandbox_id = ${sbx}`;
  const r = await attach(sbx, { mount_path: '/gone', volume: volName, read_only: true });
  expect(r.status).toBe(409);
  expect((await r.json() as any).code).toBe('path_exists');
});

// Rig 2026-11-02: a host agent restarted mid-detach. The stuck-command reaper put
// the mount back to mounted ("the detach did not finish; detach again") and left
// the failed volume.unmount on the row, so a later detach's late report still
// ends it. A replay of the same attach then waited on THAT command and answered
// 503 "could not be attached; retry" for a mount that was attached all along.
dbTest('the same attach of a mount whose detach gave up answers 200 with it, not 503', async () => {
  const sbx = await sandbox();
  const first = await attach(sbx, { mount_path: '/kept', volume: volName });
  expect(first.status).toBe(201);
  const a = await first.json() as any;
  const [{ id: detach }] = await pg`INSERT INTO host_commands (id, host_id, sandbox_id, op, payload, status, error_message, finished_at)
    VALUES (${`cmd_detachgaveup_${a.id}`}, ${hostId}, ${sbx}, 'volume.unmount', ${pg.json({ sandboxId: sbx, mountId: a.id })}, 'failed',
            'host agent restarted while this was running', now()) RETURNING id`;
  await pg`UPDATE volume_mounts SET state = 'mounted', command_id = ${detach}, error = 'the detach did not finish; detach again' WHERE id = ${a.id}`;
  const again = await attach(sbx, { mount_path: '/kept', volume: volName });
  expect(again.status, await again.clone().text()).toBe(200);
  expect((await again.json() as any).id).toBe(a.id);
  expect(await mountCommands(sbx)).toBe(1);
});


dbTest('real attach observes DB and host completion wait, with no storage RPC when this path makes none', async () => {
  const sbx = await sandbox(); syncReliabilityMetrics(true); operationStageSeconds.reset();
  try {
    const response = await requestScope.run(true, () => attach(sbx, { mount_path: '/metrics', volume: volName }));
    expect(response.status).toBe(201);
    const labels = (stage: string) => ({ operation: 'volume_attach', stage, outcome: 'ok' });
    expect(operationStageSeconds.count(labels('api_total'))).toBe(1);
    expect(operationStageSeconds.count(labels('db_driver_wait'))).toBeGreaterThan(0);
    expect(operationStageSeconds.count(labels('db_assigned_round_trip'))).toBeGreaterThan(0);
    expect(operationStageSeconds.count(labels('host_command_wait'))).toBe(1);
    expect(operationStageSeconds.count(labels('storage_gateway_round_trip'))).toBe(0);
    expect(operationStageSeconds.render().join('\n')).not.toMatch(new RegExp([sbx, ORG, volId, hostId].join('|')));
  } finally { syncReliabilityMetrics(false); operationStageSeconds.reset(); }
});
