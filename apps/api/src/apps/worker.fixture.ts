// A control plane that only deploys: run by deploy.int.test.ts in a process of
// its own so that it can be killed. argv[2], when given, is the point of a
// deploy to stop at: it says so on stdout and hangs there until it is killed.
// APPS_FIXTURE_RAN, when set, is a file each release command run is written to,
// in place of a guest: a line that outlives this process. `release:ran` is the
// point just after, before its VM has named it, and `release:named` the one after
// that. A command that was run before is over when it is asked for.
import { appendFileSync, readFileSync } from 'node:fs';
import { loadConfig } from '../config';
import { platform } from './platform';
import { TUNING, __setAppsPauseForTests, __setAppsPlatformForTests, kickApps } from './worker';

const stopAt = async (point: string) => {
  if (point !== process.argv[2]) return;
  console.log(`PAUSED ${point}`);
  await new Promise(() => {});
};
const ran = process.env.APPS_FIXTURE_RAN;
if (ran) {
  __setAppsPlatformForTests({ runReleaseCmd: async (id, cmd, _ms, run) => {
    // Whoever sent it is gone: its VM has it if it was run, and nothing is run for this.
    if (run.before) {
      const has = run.process || ((await platform.vmState(id)).state !== 'gone' && readFileSync(ran, 'utf8').includes(id));
      if (!has) return { exitCode: null, stdout: '', stderr: '', error: 'its VM does not say that it has it' };
      return { exitCode: 0, stdout: `${run.process ?? 'found by its name,'} ended meanwhile\n`, stderr: '', error: null };
    }
    appendFileSync(ran, `${id} ${cmd.join(' ')}\n`);
    await stopAt('release:ran');
    await run.started('p_fixture');
    await stopAt('release:named');
    return { exitCode: 0, stdout: 'fixture ran it\n', stderr: '', error: null };
  } });
}

Object.assign(TUNING, { pollMs: 60, drainMs: 500, healthMaxMs: 5000, leaseMs: 3000 });
// leaseMs: long enough that a process slow to get the CPU still renews in time. At 800 a live
// worker lost its lease in the middle of a release command, and the release failed as abandoned.
__setAppsPauseForTests(stopAt);
await loadConfig(); // flags.apps_enabled, which the rig turned on
setInterval(kickApps, 100);
kickApps();
