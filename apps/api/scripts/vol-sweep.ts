// The volume block sweep, OUT of the API process.
//
// Run by platinum-vol-sweep.service (from platinum-vol-sweep.timer, every few
// minutes) on the control-plane box. A big org's sweep runs for days: on prod
// (2026-10-30) a 9,841-volume org's walk alone outlasted the gap between
// deploys, and the control plane is redeployed ~12 times a day, so the
// in-process run was killed mid-walk every time and never completed. A deploy
// does not touch this unit, and the control plane does not schedule the sweep
// where it is installed (gc.ts blockSweepOutOfProcess).
//
// Same code as the in-process tick (runBlockSweepIfDue): due by region_state,
// single holder by the sweep lease, finished shards saved per org. Not due:
// exits at once. SIGTERM (a stop, a reboot) stops the run at its next
// progress check, saves it and lets the lease go, as a control plane's
// shutdown does.
import { loadConfig, startConfigRefresh } from '../src/config';
import { blockSweepPaused, blockSweepPauseDetail, runBlockSweepIfDue, runPlatformSweepIfDue, stopBlockSweep } from '../src/vol/gc';
// Imported lazily on the sweep's path: loaded now, before a deploy can
// replace the tree under a run that lasts days.
import '../src/vol/nodeReplicas';
import { initObservability, flushSentry } from '../src/observability';

initObservability({ release: 'vol-sweep' });

let stopping = false;
const onSignal = (sig: string) => {
  if (stopping) return;
  stopping = true;
  console.log(`[vol-gc] ${sig}: stopping the block sweep`);
  // Within the unit's TimeoutStopSec (90 s).
  void stopBlockSweep(60_000).finally(async () => { await flushSentry(5000); process.exit(0); });
};
process.on('SIGTERM', () => onSignal('SIGTERM'));
process.on('SIGINT', () => onSignal('SIGINT'));

try {
  await loadConfig();
  // Kept fresh for the run's days: vol.gc.block_sweep_paused is read live and
  // must stop this run as it stops an in-process one.
  startConfigRefresh();
  const t0 = Date.now();
  // Stalled (no progress for an hour): the run's lease is released and it is
  // recorded interrupted before this runs, so the next tick resumes it at
  // once from its saved shards. Exit 1: OnFailure pages.
  const onStall = async () => {
    console.error('[vol-gc] out-of-process run stalled; exiting so the next tick resumes it');
    await flushSentry(5000);
    process.exit(1);
  };
  const out = await runBlockSweepIfDue({ onStall });
  // The _platform sweep (vol/platformSweep.ts), under the same lease, when
  // vol.gc.platform_sweep is not off and a run is due; null otherwise.
  const platform = await runPlatformSweepIfDue({ onStall });
  if (platform) console.log(`[vol-gc] out-of-process _platform sweep ${platform.reason ? 'stopped' : 'ended'} (${platform.dryRun ? 'dry run' : 'on'})`);
  if (out === null) {
    // Not due: silent (every few minutes). Paused: said on every tick, so
    // the unit's journal names the switch that holds the sweep.
    if (blockSweepPaused()) {
      const by = await blockSweepPauseDetail();
      console.log(`[vol-gc] block sweep paused by vol.gc.block_sweep_paused${by ? ` (${by})` : ''}; not running. Undo: DELETE /internal/admin/config/vol.gc.block_sweep_paused`);
    }
    process.exit(0);
  }
  console.log(`[vol-gc] out-of-process run ended after ${Math.round((Date.now() - t0) / 60_000)} min: ${out.length} org(s) finished`);
  await flushSentry(5000);
  process.exit(0);
} catch (e: any) {
  console.error(`[vol-gc] out-of-process run errored: ${e?.stack ?? e}`);
  await flushSentry(5000);
  process.exit(1);
}
