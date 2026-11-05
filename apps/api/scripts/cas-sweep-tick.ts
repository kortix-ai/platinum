// The hourly decision: start the CAS chunk sweep, or do nothing.
//
// Run by platinum-cas-gc-tick.service, from platinum-cas-gc.timer. Its own unit
// and its own file rather than a check at the top of cas-sweep.ts, for two
// reasons that were measured:
//
//   - `systemctl start platinum-cas-gc.service` by hand has to keep meaning "sweep
//     now": it is how the 18:17 run on 2026-11-05 was started. Telling that from a
//     timer start inside the sweep's own unit takes $TRIGGER_UNIT, and the US
//     control plane's systemd 249 does not set it (read from /proc on its
//     timer-started units, 2026-11-05; prod EU's 255 does). A gate in cas-sweep.ts
//     would have read every firing there as a manual start: a full sweep an hour,
//     with every knob off.
//   - It breaks the safe way. A tick that cannot run starts nothing and OnFailure
//     pages. A gate that cannot run, sitting in the sweep, is a sweep.
//
// A firing that does nothing asks the least it can: is a run in progress, what
// hour is it, and one primary-key row of app_config, on one connection of its
// own. Not through db/client.ts: importing that opens a second connection for its
// pool probe and costs four statements a firing where this costs one. It loads no
// fill, no lease and no S3 client, and with the knob off it never loads casGC.ts.
//
// PT_CAS_GC_ENABLED=0 remains the kill switch.
import { readFileSync } from 'node:fs';
import { SWEEP_CATCHUP_KNOB, inSweepDailyHour, parseSweepRunState, sweepFiringDecision } from '../src/casSweepAutopilot';

const SWEEP_UNIT = 'platinum-cas-gc.service';
const STATE = process.env.PT_CAS_GC_STATE_FILE ?? '/var/lib/platinum-cas-gc/state.json';
const READ_BUDGET_MS = 15_000;
const say = (msg: string) => console.log(`[cas-gc-tick] ${msg}`);

if ((process.env.PT_CAS_GC_ENABLED ?? '1') === '0') {
  say('PT_CAS_GC_ENABLED=0 — not starting a sweep');
  process.exit(0);
}

// A oneshot reads "activating" for its whole run. The unit's own start would be
// a no-op anyway; asking first is what makes "started but never ended" in the
// state file mean the run died rather than that it is still going.
const unitState = Bun.spawnSync(['systemctl', 'is-active', SWEEP_UNIT]).stdout.toString().trim();
if (['active', 'activating', 'deactivating', 'reloading'].includes(unitState)) {
  say(`a run is in progress (${unitState})`);
  process.exit(0);
}

const nowMs = Date.now();
const readCatchup = async () => {
  const { default: postgres } = await import('postgres');
  // TLS comes from the URL (sslmode=verify-full on prod), as it does for db/client.
  const pg = postgres(process.env.DATABASE_URL!, {
    max: 1, connect_timeout: 5, prepare: false, fetch_types: false,
    connection: { application_name: 'platinum-cp-cas-tick' } as any,
  });
  const [row] = await pg<{ value: unknown }[]>`SELECT value FROM app_config WHERE key = ${SWEEP_CATCHUP_KNOB}`;
  if (row?.value !== true) return { catchup: false, passIncomplete: false };
  const { sweepPassIncomplete } = await import('../src/casGC');
  return { catchup: true, passIncomplete: await sweepPassIncomplete() };
};

let catchup = false;
let passIncomplete = false;
// The daily hour asks nothing: see sweepFiringDecision.
if (!inSweepDailyHour(nowMs)) {
  try {
    // connect_timeout only bounds connecting. A read that stalls after that would
    // run into the unit's TimeoutStartSec and page as a failed tick.
    ({ catchup, passIncomplete } = await Promise.race([
      readCatchup(),
      Bun.sleep(READ_BUDGET_MS).then(() => { throw new Error(`no answer in ${READ_BUDGET_MS / 1000} s`); }),
    ]));
  } catch (e: any) {
    // Exit 0: this hour's firing is a bonus, and a database blip at 14:00 must
    // not page as a failed sweep. The daily hour never comes through here.
    say(`could not read ${SWEEP_CATCHUP_KNOB}, treating it as off: ${e?.message ?? e}`);
  }
}

let stateText: string | null = null;
try { stateText = readFileSync(STATE, 'utf8'); } catch { /* no run has finished on this box yet */ }

const { run, why } = sweepFiringDecision({ nowMs, catchup, passIncomplete, state: parseSweepRunState(stateText) });
if (!run) {
  say(`not starting: ${why}`);
  process.exit(0);
}

const start = Bun.spawnSync(['systemctl', 'start', '--no-block', SWEEP_UNIT]);
if (start.exitCode !== 0) {
  console.error(`[cas-gc-tick] systemctl start ${SWEEP_UNIT} failed (exit ${start.exitCode}): ${start.stderr.toString().trim()}`);
  process.exit(1);
}
say(`started ${SWEEP_UNIT}: ${why}`);
process.exit(0);
