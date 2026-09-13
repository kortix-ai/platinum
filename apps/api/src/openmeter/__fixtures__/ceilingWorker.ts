// A REAL control-plane process, for ceiling.multiproc.int.test.ts.
//
// The backlog ceiling lives in module memory and is fed by a sampler. Whether
// that sampler runs is a property of a PROCESS, so the only test that can prove
// anything about it has to be more than one process: inside a single test
// runner every import shares one module registry, one set of module-level
// variables, and therefore one ceiling. A single-process test of "the follower
// also sheds" would be testing the leader's own state under a different name.
//
// So this is spawned as a separate `bun` process, three times, in three roles:
//
//   leader      the sampler AND the leader-gated exporter, as an elected
//               control plane runs them.
//   follower    the sampler ONLY, as every non-elected control plane runs it
//               after this change. This is the case that regressed.
//   no-sampler  neither, which is exactly what a follower was before this
//               change. It must CAPTURE past the ceiling -- not because that
//               is wanted, but because a test that cannot fail proves nothing,
//               and this is the arm that shows the assertion has teeth.
//
// It performs a real `settleRequestBucket` -- the native settlement path, with
// the shadow hook inside its transaction -- and reports what capture decided.
// Output is one line of JSON on stdout; everything else goes to stderr so the
// parent can parse without stripping log noise.
//
// This file lives under __fixtures__/ rather than beside the modules because
// guards.test.ts enumerates the directory and asserts properties of every
// source in it. A test fixture is not one of those sources.

import { loadConfig } from '../../config';
import { db } from '../../db/client';
import { settleRequestBucket, type RequestBatch } from '../../requestMeter';
import { backlogPending, backlogShedding, captureMode } from '../capture';
import { startBacklogSampler, startUsageExport } from '../runtime';

const [role, orgId, sandboxId, streamId, hour] = process.argv.slice(2);
if (!role || !orgId || !sandboxId || !streamId || !hour) {
  console.error('usage: ceilingWorker <role> <orgId> <sandboxId> <streamId> <hour>');
  process.exit(2);
}

const say = (o: unknown) => process.stdout.write(JSON.stringify(o) + '\n');

async function main() {
  await loadConfig();

  if (role !== 'no-sampler') {
    startBacklogSampler(db);
    if (role === 'leader') startUsageExport(db, `ceiling-worker:${process.pid}`);
    // Wait for this process's FIRST sample. The sampler jitters its start so a
    // restarted fleet does not probe in lockstep, so the wait is generous; a
    // timeout here is itself a result and is reported rather than thrown.
    const deadline = Date.now() + 15_000;
    while (backlogPending() === null && Date.now() < deadline) await Bun.sleep(50);
  }

  const mode = captureMode();
  const batch: RequestBatch = {
    id: streamId, org_id: orgId, sandbox_id: sandboxId, user_id: null,
    ts: hour!, unit: 0, rows_enabled: false, accumulators: false, enforced: false,
    from: 0, quantity: 4,
  };

  let settled: number | null = null;
  let error: string | null = null;
  try { settled = await settleRequestBucket(batch); }
  catch (e: any) { error = String(e?.message ?? e); }

  say({
    role, pid: process.pid, mode, settled, error,
    sampled: backlogPending(), shedding: backlogShedding(),
  });
  process.exit(0);
}

main().catch((e) => { console.error(e); process.exit(1); });
