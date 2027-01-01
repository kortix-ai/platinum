// THE CONTROL PLANE DECIDES WHETHER A TARBALL IS WRITTEN AT ALL.
//
// Skipping the write leaves a sandbox restorable ONLY from refs — the same bet
// the reaper makes, so it needs the same proof. The host cannot see the fleet,
// so this decision is made here and the host only verifies what it was handed.
// Measured over the 7 days to 2026-09-25: 8,628 of 10,695 archives already had
// complete refs when the duplicate was written anyway, 17.77 TiB in one week
// against 21.5 TiB of total intake.
import { test, expect } from 'bun:test';
import { readFileSync } from 'node:fs';

const src = readFileSync(`${import.meta.dir}/archiveTarballReap.ts`, 'utf8');
const poll = readFileSync(`${import.meta.dir}/api/hosts.ts`, 'utf8');

test('refs are attached at DISPATCH, not at enqueue', () => {
  // A stop's refs upload is asynchronous, so a command queued at stop time can
  // be older than the refs describing it. Dispatch reads the freshest state and
  // is the one place all four archive enqueue sites pass through.
  // The claim and the attach are two timed steps now ([poll-timing]): the refs still go on the
  // rows the claim just returned, in the poll route, before they are answered.
  // The claim answers within hosts.poll_claim_deadline_ms (hostCommandClaim.ts claimHostCommandsWithin).
  expect(poll).toContain('const { rows: claimed, late } = await claimHostCommandsWithin(id, max, deadlineMs');
  expect(poll).toContain('const refs = await attachArchiveRefs(claimed);');
});

test('the skip is gated on the SAME fleet gate as the reaper', () => {
  const fn = src.slice(src.indexOf('export async function attachArchiveRefs'));
  expect(fn).toContain('fleetGateCached()');
  expect(fn).toContain('if (!gate.ok) return rows;');
  // Its OWN flag: the skip must be enableable without arming the reaper.
  expect(fn).toContain('cfgBool(K.ARCHIVE_SKIP_TAR)');
  expect(fn).not.toContain('cfgBool(K.ARCHIVE_REAP)');
});

test('it hands over only refs snapRefsPayloadFor allows', () => {
  const fn = src.slice(src.indexOf('export async function attachArchiveRefs'));
  expect(fn).toContain('snapRefsPayloadFor(');
  expect(fn).toContain('if (!refs) continue;');
});

test('a skipped tarball CLEARS the row pointers, it does not just omit them', () => {
  // The case that made this necessary: archived with a tarball, unarchived,
  // archived again without one. Leaving the old key means unarchive can fall
  // back to an object from a previous generation — a silent rollback.
  const blk = poll.slice(poll.indexOf("if (u.state === 'archived' && origCmd?.op === 'sandbox.archive')"));
  const body = blk.slice(0, blk.indexOf('\n        }') + 10);
  expect(body).toContain('r.tarballSkipped');
  expect(body).toContain('upd.archiveS3Key = null');
  expect(body).toContain('upd.archivedSizeBytes = 0');
});
