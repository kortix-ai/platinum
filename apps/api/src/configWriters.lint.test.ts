// EVERY WRITER OF app_config MUST GO THROUGH dbGlobal.
//
// app_config is a GLOBAL table (db/ownership.ts). On a regional control plane
// the local copy is REVOKEd by scripts/regional-grants.ts, so a write through
// the regional client dies with "permission denied for table app_config" — and
// the operator sees a table name rather than a reason.
//
// This was found FOUR times, one writer at a time: setConfig, editConfigDoc,
// resetConfig, and finally patchOrgOverride — which the ownership lint cannot
// see, because it greps for db.insert/update/delete and that one writes inside
// db.transaction(). The fourth surfaced only when a live grant was attempted.
// This test is the thing that would have found all four at once.
import { test, expect, describe } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const SRC = readFileSync(join(import.meta.dir, 'config.ts'), 'utf8');

/** Comments blanked, so prose about `db.` is not mistaken for a call. */
const code = SRC.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, (m) => m.replace(/[^\n]/g, ' '));

describe('config writers', () => {
  test('no writer of appConfig goes through the regional client', () => {
    // Every db.<writer>( that is NOT dbGlobal. The negative lookbehind keeps
    // dbGlobal.insert from matching as db.insert.
    const offenders = [...code.matchAll(/(?<!dbGlobal)(?<![A-Za-z])db\.(insert|update|delete|transaction)\(/g)]
      .map((m) => {
        const line = code.slice(0, m.index).split('\n').length;
        return `config.ts:${line} db.${m[1]}(`;
      });

    // The billing paired keys are the ONE allowed exception: their transaction
    // closes this region's open billing segments in the same commit as the
    // config write, and those segments are regional, so the two halves cannot
    // live in two databases. refuseCrossRegionPairedEdit() keeps that path in
    // the home region, where the two databases are the same one.
    // setBillingMode, the boot policy sync and the dual->accumulators promoter
    // take the same lock and write the same paired row, and are home-region only
    // for the same reason (refuseCrossRegionPairedEdit / isHomeRegion).
    const allowed = 5;   // setConfig's and resetConfig's paired branches, setBillingMode, syncBillingPolicyRows, promoteMeteringIfReady
    expect(offenders.length).toBeLessThanOrEqual(allowed);
  });

  test('the paired-key exception is guarded, not merely tolerated', () => {
    // If the exception exists, the refusal must exist with it — otherwise a
    // regional control plane reaches a write it cannot perform and fails on a
    // permission error instead of a sentence.
    expect(code).toContain('refuseCrossRegionPairedEdit');
    expect(SRC).toContain('can only be changed from the home region');
  });

  test('a region grant is patchable, or it cannot be granted at all', () => {
    // orgGrantedRegions reads limits.org_overrides[orgId].regions, but
    // patchOrgOverride refuses any field not on this list. Without it the only
    // way to grant a region is replacing the whole map — a read-modify-write
    // across every org's settings. Found by driving the flow: the API answered
    // {"error":"field \"regions\" is not patchable"}.
    const list = SRC.slice(SRC.indexOf('ORG_OVERRIDE_PATCH_FIELDS'));
    expect(list.slice(0, list.indexOf(']'))).toContain("'regions'");
  });
});

// A 'no dead flags' guard was written here and REMOVED: injecting a flag that
// nothing reads still passed it, so it asserted nothing. A vacuous test is worse
// than no test — it reports coverage that does not exist. The same mistake is
// pinned in billingWriteMode.test.ts, where an assertion on `db.insert` kept
// passing after the write moved to dbGlobal because indexOf returned -1.
//
// The real defect it was chasing is real: a merge restored
// flags.region_picker_fanout after the code reading it had been replaced by the
// per-org grant. Catching that needs a resolver that understands both K.CONST
// and literal-string access across every subdirectory; worth doing properly,
// not worth faking.
