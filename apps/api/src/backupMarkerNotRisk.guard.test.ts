// A PUBLISHED QUERY MUST SAY WHICH QUESTION IT ANSWERS.
//
// THE INCIDENT (2026-08-14): LIVE_BACKUP_CMDS' doc block prints the query that
// found the #637 backup wedge. Someone ran it as the "which sandboxes are
// unbacked" monitor, which it is not — it keys on backup_state, and now that the
// claim self-heals that marker is set for a few seconds every time a backup is
// claimed. Measured on prod 2026-08-14 22:45:48-22:48:49 UTC, ten samples 20 s
// apart: the marker climbed 0 → 4 running rows while the wedge query itself
// stayed at 0 in all ten. A monitor built on the marker fires on healthy boxes.
//
// THE CLASS, and why this file exists rather than a fourth attempt at the query:
// the first repair for that was a `staleBackups` check whose comment claimed it
// measured RUNNING time accumulated since the newest copy. It did not — the term
// it summed recovered 1.4 % of real park time (hostCommandPolicy.ts, above
// LIVE_BACKUP_CMDS, has the full measurement). A comment asserting a property the
// code does not have is the same defect as a query published without its
// question, so both are fenced here: the sites must carry the warning, AND the
// warning must stay true of the code it describes.
//
// Run: cd apps/api && bun test src/backupMarkerNotRisk.guard.test.ts
import { test, expect, describe } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const POLICY = readFileSync(join(import.meta.dir, 'hostCommandPolicy.ts'), 'utf8');
const WEDGE = readFileSync(join(import.meta.dir, 'reconciler.backupwedge.int.test.ts'), 'utf8');
const ALERT = readFileSync(join(import.meta.dir, '..', 'scripts', 'alert-cron.ts'), 'utf8');

/** The doc block attached to LIVE_BACKUP_CMDS — the text a reader who copies the
 *  query actually reads. Sliced from the export back to its own `/**`, so a
 *  warning parked somewhere else in this 900-line file does not count (#646). */
function liveBackupCmdsDoc(): string {
  const decl = POLICY.indexOf('export const LIVE_BACKUP_CMDS');
  expect(decl, 'LIVE_BACKUP_CMDS not found').toBeGreaterThan(-1);
  return POLICY.slice(POLICY.lastIndexOf('/**', decl), decl);
}

/** alert-cron's backup_stale metric query, ['staleBackups', sql`…`]. */
function staleBackupsQuery(): string {
  const at = ALERT.indexOf("['staleBackups'");
  expect(at, "the staleBackups metric not found in alert-cron.ts").toBeGreaterThan(-1);
  const tail = ALERT.slice(at);
  return tail.slice(0, tail.indexOf('`]') + 2);
}

describe('the wedge marker is published as a diagnostic, never as a risk measure', () => {
  test('LIVE_BACKUP_CMDS says what its query is NOT for', () => {
    const doc = liveBackupCmdsDoc();
    expect(doc, 'the doc block must state the query is not a risk measure')
      .toMatch(/NOT A RISK MEASURE/i);
    expect(doc, 'and must name the question it gets mistaken for ("unbacked")')
      .toMatch(/unbacked/i);
  });

  test('the wedge test that prints the same query carries the same warning', () => {
    expect(WEDGE, 'reconciler.backupwedge.int.test.ts prints the query too and must warn beside it')
      .toMatch(/NOT UNBACKED SANDBOXES/i);
  });

  // The half that keeps the warning honest. Naming the better measure is only
  // useful if the site also records that the platform cannot compute it — an
  // unqualified "the answer is running time since the last copy" reads as a
  // description of a check that exists, and that is what got shipped and rejected.
  test('both sites record that the better measure is NOT AVAILABLE, with the evidence', () => {
    for (const [name, src] of [['hostCommandPolicy.ts', liveBackupCmdsDoc()], ['backupwedge int test', WEDGE]] as const) {
      expect(src, `${name}: must name the measure the outcome question actually needs`)
        .toMatch(/RUNNING time/i);
      // The counter that would answer it, and the config that proves it is off.
      // Identifiers, not adjectives: a comment citing these was written by someone
      // who looked, and it breaks loudly if the columns are ever renamed.
      expect(src, `${name}: must cite the absent running-seconds counter (life_cpu_secs)`)
        .toContain('life_cpu_secs');
      expect(src, `${name}: must cite billing.write_mode, which is why the counter is 0`)
        .toContain('billing.write_mode');
    }
  });

  // THE CROSS-FILE FENCE. Both blocks assert that backup_stale is still a copy-age
  // check. If someone lands an exposure formula and leaves those paragraphs
  // standing, this fails and points at them — which is the whole bug class: a
  // permanent comment that outlived the code it describes.
  test('and that claim is TRUE of alert-cron: backup_stale is still copy-age only', () => {
    const q = staleBackupsQuery();
    expect(q, 'backup_stale must compare the copy age')
      .toContain('COALESCE(last_backup_at, created_at)');
    expect(q, 'backup_stale must not read the claim marker — that is the mistake being fenced')
      .not.toContain('backup_state');
    expect(q, 'backup_stale does not reconstruct run history from the command queue; if it now does, the two comments above LIVE_BACKUP_CMDS and in reconciler.backupwedge.int.test.ts are stale and must be rewritten')
      .not.toContain('host_commands');
  });
});
