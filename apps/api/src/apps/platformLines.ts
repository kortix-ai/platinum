// Our own lines in an app's saved log: what happened to the app beside what it printed. They are stored with it
// (telemetry/client.ts offer) where an installation has a store, and are nothing anywhere else. Saying one takes no
// time, waits for nothing and cannot fail.
//
// Only the control plane writes them: `source` tells them from the app's, whatever an app prints. Every word of theirs
// is in this file. What a host, a build or our own code said of a failure goes to our own logs and, masked, on the
// release: it can name what is inside the platform, so an event has no field for it.
import { offer } from '../telemetry/client';
import type { DeployErrorCode } from './schema';

/** `unreachable`: the health check broke off on our side of the app. Whether the app had the request is not known. `ended`: its program did. */
export type Why = DeployErrorCode | 'unreachable' | 'ended';
const WHY: Record<Why, string> = {
  build_failed: 'the image could not be built or pulled',
  release_failed: 'the release command did not succeed',
  boot_failed: 'its VM did not start, or did not stay up',
  health_failed: 'the app did not pass its health check',
  unreachable: 'Platinum could not complete the health check',
  ended: 'its program ended',
  quota: 'a limit was reached, or credits have run out',
  cancelled: 'it was cancelled',
  internal: 'something went wrong on our side',
};
/** A code that is not on the list, as another release of ours can write one, says no more than that. */
const because = (why: Why): string => (Object.hasOwn(WHY, why) ? WHY[why] : WHY.internal);

/** What was wrong with a VM that serves: what its health check was answered with, or why there was no answer. `silent`: its
 *  VM does not answer either, which may as well be the network, so it is not said to be the app's. `exit`: its health command's. */
export type Wrong = number | { exit: number } | 'no_answer' | 'ended' | 'told_to_end' | 'not_running' | 'cmd_failed' | 'silent' | 'gone' | 'down' | 'host_lost';
const WRONG = { no_answer: 'the app did not answer its health check', silent: 'neither the app nor its VM answered the health check', ended: 'the program ended', told_to_end: 'its program was told to end', not_running: 'the program did not run', cmd_failed: 'the health command did not succeed', gone: 'the VM no longer exists', down: 'the VM was down', host_lost: 'the host of the VM was lost' };
const ASKED = { restart: 'a restart of its VM was requested', start: 'a start was requested', boot: 'a new one was requested' };
const REFUSED = { restart: 'its VM could not be restarted now', start: 'it could not be started now', boot: 'a new one could not be made now' };

type Try = { n: number; of: number };
export type AppEvent =
  | { what: 'release_live'; vms: number }
  | { what: 'release_failed'; why: Why } | { what: 'release_cancelled' } | { what: 'release_superseded' }
  | { what: 'vm_failed'; why: Why; try: Try }
  /** `asked`: the platform took it on. That the app works again is `recovered`, once it does. */
  | { what: 'recovery'; wrong: Wrong; by: keyof typeof ASKED; asked: boolean; try: Try }
  | { what: 'recovered' }
  | { what: 'asleep'; minutes: number } | { what: 'awake' };

export function lineOf(e: AppEvent, release: number): string {
  const tried = (t: Try) => `(try ${t.n} of ${t.of}${t.n === t.of ? ', the last one' : ''})`;
  switch (e.what) {
    case 'release_live': return `release ${release} is live${e.vms > 1 ? ` on ${e.vms} VMs` : ''}`;
    case 'release_failed': return `release ${release} failed: ${because(e.why)}`;
    case 'release_cancelled': return `release ${release} was cancelled`;
    case 'release_superseded': return `release ${release} was replaced by a newer one before it went live`;
    case 'vm_failed': return `a VM did not come up ${tried(e.try)}${e.why === 'boot_failed' ? '' : `: ${because(e.why)}`}`;
    case 'recovery': {
      const wrong = typeof e.wrong === 'number' ? `the app answered its health check with ${e.wrong}` : typeof e.wrong === 'object' ? `the health command exited ${e.wrong.exit}` : WRONG[e.wrong];
      return `${wrong}${e.asked ? `; ${ASKED[e.by]}` : `, and ${REFUSED[e.by]}`} ${tried(e.try)}`;
    }
    case 'recovered': return 'the health check passes again';
    case 'asleep': return `asleep after ${e.minutes} min without a request; the next one wakes it`;
    case 'awake': return 'awake again';
  }
}

const BAD = ['release_failed', 'vm_failed', 'recovery'];
/** `id`: which event of its kind it is, the same however often and by whoever it is said; a page shows each once. `vm`: the VM it is about, if it is about one. */
export function platformLine(app: { orgId: string; id: string }, id: string, event: AppEvent, o: { release: number; vm?: string | null }): void {
  offer('logs', [{
    org_id: app.orgId, app_id: app.id, ts: new Date().toISOString(), source: 'platform', event_key: `${event.what}:${id}`, level: BAD.includes(event.what) ? 'error' : 'info',
    ...(o.vm ? { sandbox_id: o.vm } : {}), release: o.release, line: `platinum: ${lineOf(event, o.release)}`,
  }]);
}
