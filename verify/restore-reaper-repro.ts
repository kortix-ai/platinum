// Live repro for the stuck in-place-restore data-loss bug (PR #27, fix #1).
//
// Seeds a real row set in the LOCAL Postgres that reproduces the exact prod
// scenario, runs the ACTUAL reconcileStuckTransitions(), and checks the outcome:
//   - a sandbox stuck in 'resuming' whose driving cmd is a FAILED (or done-but-
//     lost) 'sandbox.restore', with an OLDER 'done' lifecycle cmd in history.
//
// FIX expectation : row -> 'stopped', NO 'sandbox.delete' enqueued (data intact).
// BUG expectation : row -> 'failed-start' AND a 'sandbox.delete' enqueued (wipes
//                   the rootfs + snapshot). Run this same script on `main` to see it.
//
// Usage:  bun verify/restore-reaper-repro.ts [failed|lost]
// All rows are namespaced `*_ttest_restorereaper` and deleted on the way in+out.
import { db, sql as pg } from '../apps/api/src/db/client';
import { sandboxes, hosts, hostCommands } from '../apps/api/src/db/schema';
import { reconcileStuckTransitions } from '../apps/api/src/reconciler';
import { eq, and, sql } from 'drizzle-orm';

const MODE = (process.argv[2] ?? 'failed') as 'failed' | 'lost';
const TAG = 'ttest_restorereaper';
const hostId = `host_${TAG}`;
const sbxId = `sbx_${TAG}`;
const ago = (ms: number) => new Date(Date.now() - ms);

async function cleanup() {
  await db.delete(hostCommands).where(eq(hostCommands.sandboxId, sbxId));
  await db.delete(hostCommands).where(eq(hostCommands.hostId, hostId));
  await db.delete(sandboxes).where(eq(sandboxes.id, sbxId));
  await db.delete(hosts).where(eq(hosts.id, hostId));
}

async function main() {
  await cleanup();

  // Borrow a real (org_id, template_id) pair from an existing row so FKs hold.
  const [fk] = (await db.execute(sql`SELECT org_id, template_id FROM sandboxes LIMIT 1`)) as any[];
  if (!fk) throw new Error('no existing sandbox to borrow org/template FKs from');

  // Fresh-heartbeat test host so host_fresh=true is deterministic.
  await db.insert(hosts).values({
    id: hostId, region: 'ttest', zone: 'ttest', publicIp: '10.255.255.1',
    state: 'ready', cpuTotal: 64, ramTotalMb: 128000, diskTotalGb: 2000,
    lastHeartbeat: new Date(),
  } as any);

  // Sandbox stuck in 'resuming'; started_at set => it has previously run.
  await db.insert(sandboxes).values({
    id: sbxId, orgId: fk.org_id, templateId: fk.template_id, hostId,
    state: 'resuming', cpu: 2, ramMb: 2048, diskGb: 10, gpus: 0,
    startedAt: ago(3600_000),
  } as any);

  // History: an OLD 'done' sandbox.stop — this is what the OLD reaper matched on
  // (restore wasn't a lifecycle op), sending a failed restore down the delete path.
  await db.insert(hostCommands).values({
    id: `cmd_${TAG}_stop`, hostId, sandboxId: sbxId, op: 'sandbox.stop',
    payload: { sandboxId: sbxId }, status: 'done',
    createdAt: ago(86_400_000), finishedAt: ago(86_400_000),
  } as any);

  // The driving restore cmd. 'failed' = explicit failure; 'lost' = host finished
  // but the stateUpdate never landed (row still resuming). Settled > 3 min.
  await db.insert(hostCommands).values({
    id: `cmd_${TAG}_restore`, hostId, sandboxId: sbxId, op: 'sandbox.restore',
    payload: { sandboxId: sbxId }, status: MODE === 'failed' ? 'failed' : 'done',
    createdAt: ago(360_000), finishedAt: ago(300_000),
  } as any);

  console.log(`\n[repro] mode=${MODE}  seeded sandbox ${sbxId} in 'resuming' with a ${MODE} sandbox.restore + an old done sandbox.stop\n`);

  await reconcileStuckTransitions();

  // Outcome
  const [row] = await db.select().from(sandboxes).where(eq(sandboxes.id, sbxId));
  const delCmds = await db.select().from(hostCommands)
    .where(and(eq(hostCommands.sandboxId, sbxId), eq(hostCommands.op, 'sandbox.delete')));

  const state = row?.state;
  const deleteEnqueued = delCmds.length > 0;
  console.log(`[repro] after reconcile:  state=${state}  sandbox.delete enqueued=${deleteEnqueued}  error="${row?.errorMessage ?? ''}"`);

  const pass = state === 'stopped' && !deleteEnqueued;
  if (pass) {
    console.log(`\n✅ PASS — failed restore reverted to 'stopped', data intact, NO delete enqueued.\n`);
  } else if (state === 'failed-start' && deleteEnqueued) {
    console.log(`\n❌ BUG REPRODUCED — failed restore went to 'failed-start' AND enqueued sandbox.delete (destroys rootfs+snapshot).\n`);
  } else {
    console.log(`\n⚠️  UNEXPECTED — state=${state}, deleteEnqueued=${deleteEnqueued} (neither clean PASS nor the known BUG shape).\n`);
  }

  await cleanup();
  await pg.end({ timeout: 5 });
  process.exit(pass ? 0 : 1);
}

main().catch(async (e) => { console.error('[repro] error:', e); try { await cleanup(); await pg.end({ timeout: 5 }); } catch {} process.exit(2); });
