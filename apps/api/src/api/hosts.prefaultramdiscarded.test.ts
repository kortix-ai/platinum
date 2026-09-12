// Fence for the prefault-ram-discarded report.
//
// A stop of a UFFD-restored guest that cannot confirm its prefault in time
// degrades to a disk-only stop. That is the CORRECT outcome — the alternative is
// a memory image that restores a braindead guest — but it discards every process
// running in the guest, and until now it reported plain success, so the user met
// it as an unexplained cold boot.
//
// The trap this file exists for: the CP already has a host→CP channel for a
// FAILED teardown (no-stop-snapshot, PR #581), and reusing it here would be a
// disaster rather than a shortcut. That one writes an error_message containing
// 'stop-meta' precisely so restoreLostStopSnap() can find the sandbox and roll it
// back to a BACKUP. A prefault-degraded sandbox is fully resumable and its disk is
// intact, so being picked up by that sweep would discard the very state the
// degrade was performed to protect.
import { test, expect, describe } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const HOSTS_TS      = readFileSync(join(import.meta.dir, 'hosts.ts'), 'utf8');
const RECONCILER_TS = readFileSync(join(import.meta.dir, '../reconciler.ts'), 'utf8');
const EVENTS_TS     = readFileSync(join(import.meta.dir, '../hostEvents.ts'), 'utf8');
const PAUSE_GO      = readFileSync(join(import.meta.dir, '../../../../hosts/host-agent/cmd/host-agent/pause.go'), 'utf8');
const SNAPS3_GO     = readFileSync(join(import.meta.dir, '../../../../hosts/host-agent/cmd/host-agent/snapshot_s3.go'), 'utf8');

/** The route handler body, so assertions can't accidentally match a neighbour. */
function routeBody(): string {
  const i = HOSTS_TS.indexOf(`.post('/:id/sandboxes/:sbxId/prefault-ram-discarded'`);
  expect(i, 'the prefault-ram-discarded route is missing from hosts.ts').toBeGreaterThan(-1);
  const rest = HOSTS_TS.slice(i);
  const end = rest.indexOf("\n  .post('");
  return end > 0 ? rest.slice(0, end) : rest;
}

describe('the report reaches the control plane at all', () => {
  test('the host posts it from both unconfirmed outcomes', () => {
    expect(SNAPS3_GO).toContain('func postPrefaultRAMDiscarded(');
    expect(SNAPS3_GO).toContain('/prefault-ram-discarded');
    // reportPrefaultRAMLoss has two arms — an unpatched CH and a genuine timeout —
    // and BOTH discard the guest's RAM. Reporting only one would leave the other
    // exactly as silent as it was before.
    const fn = PAUSE_GO.slice(PAUSE_GO.indexOf('func reportPrefaultRAMLoss('));
    const body = fn.slice(0, fn.indexOf('\n}\n'));
    const posts = body.match(/postPrefaultRAMDiscarded\(/g) ?? [];
    expect(posts.length, 'both the unpatched-ch arm and the timeout arm must report').toBe(2);
    expect(body).toContain('"unpatched-ch"');
    expect(body).toContain('"prefault-timeout"');
  });

  test('a failed report never fails the stop', () => {
    // The stop has already succeeded by this point; the guest is down and the disk
    // is intact. Turning a completed teardown into a failed command because a
    // best-effort annotation could not be delivered would be strictly worse than
    // the silence this replaces.
    const fn = PAUSE_GO.slice(PAUSE_GO.indexOf('func reportPrefaultRAMLoss('));
    const body = fn.slice(0, fn.indexOf('\n}\n'));
    expect(body).toContain('if perr := postPrefaultRAMDiscarded(');
    expect(body).toContain('log.Printf');
    expect(body, 'the reporter returns nothing — it must not be able to abort a stop')
      .not.toContain('return perr');
  });
});

describe('it must NOT be mistaken for the unresumable case', () => {
  test('restoreLostStopSnap still keys on a stop-meta substring', () => {
    // If this assumption ever breaks, the collision test below is testing nothing.
    expect(RECONCILER_TS).toContain(`error_message LIKE '%stop-meta%'`);
  });

  test('the route writes no message that the lost-snapshot sweep would claim', () => {
    const body = routeBody();
    expect(body, 'a stop-meta message here would hand a healthy sandbox to the backup-restore sweep')
      .not.toContain('stop-meta');
  });

  test('the route never touches sandbox state or columns', () => {
    const body = routeBody();
    // The sandbox IS stopped, its disk IS intact, and it WILL start. There is no
    // column here that would be more true after this call than before it.
    expect(body).not.toContain('UPDATE');
    expect(body).not.toContain('error_message =');
    expect(body).not.toContain(`state =`);
    // The only write is the event.
    expect(body).toContain('recordHostEvent');
    expect(body).toContain(`kind: 'prefault_ram_discarded'`);
  });

  test('it is a distinct event kind from stop_without_snapshot', () => {
    expect(EVENTS_TS).toContain(`| 'prefault_ram_discarded'`);
    expect(EVENTS_TS).toContain(`| 'stop_without_snapshot'`);
    // …and the route for the OTHER one still does its own, different thing, so
    // this change cannot have quietly rewired it.
    const other = HOSTS_TS.slice(HOSTS_TS.indexOf(`.post('/:id/sandboxes/:sbxId/no-stop-snapshot'`));
    expect(other.slice(0, other.indexOf("\n  .post('"))).toContain('stop-meta');
  });

  test('severity is a warning, not an error', () => {
    // An error would page. This is a supported, correct degrade whose cost lands
    // on one sandbox — the user needs to see it; nobody needs waking for it.
    expect(routeBody()).toContain(`severity: 'warn'`);
  });
});

describe('authorization matches every other machine channel', () => {
  test('host or admin only, and pinned to the calling host', () => {
    const body = routeBody();
    expect(body).toContain(`auth?.role !== 'admin' && auth?.role !== 'host'`);
    expect(body).toContain('hostSelfGuard(c, hostId)');
  });

  test('a sandbox belonging to another host is not annotatable', () => {
    // hostSelfGuard pins the caller to its own host id; this pins the SANDBOX to
    // that host too, so a compromised host cannot write events onto sandboxes it
    // does not run.
    const body = routeBody();
    expect(body).toContain('host_id = ${hostId}');
    expect(body).toContain('deleted_at IS NULL');
  });
});

describe('the payload is not trusted', () => {
  test('cause is narrowed to the two the host can actually send', () => {
    const body = routeBody();
    expect(body).toContain(`body?.cause === 'unpatched-ch' ? 'unpatched-ch' : 'prefault-timeout'`);
  });

  test('numbers are coerced, so a malformed body cannot land NaN in the message', () => {
    const body = routeBody();
    for (const f of ['ramMb', 'budgetS', 'waitedS']) {
      expect(body).toContain(`Number.isFinite(Number(body?.${f}))`);
    }
  });
});
