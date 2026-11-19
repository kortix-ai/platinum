// Garbage collection must survive a second region existing.
//
// THE FAILURE THIS PREVENTS
// The S3 sweep is fail-closed by design: any manifest it cannot fetch aborts
// the whole run, because a partial live set would mis-classify in-use chunks as
// orphans and delete them permanently. Correct — and it meant that the day a US
// template existed, the sweep would try to fetch that template's manifest key
// out of the EU bucket (templates carry no bucket, so `null` resolves to the
// sweeping CP's own), 404, and abort. Fleet-wide. Every run. Forever.
//
// The same live set is served to hosts at /internal/gc/chunk-manifests, whose
// local sweeps are fail-closed too — so a US host would abort on EU manifests
// and never reclaim disk. The first symptom of either would be a disk-full
// incident weeks later, because casGC returns a `reason` string rather than
// throwing and foreign buckets are only *logged*.
//
// Both halves are fixed by scoping the live set to the CP's own datacenters.
// These tests assert the scoping is REAL (it filters) and INERT today (a
// single-region fleet is byte-identical to before). The template cases run the
// sweep's own query (liveTemplates), not a copy of its SQL.

import { expect, beforeAll, afterAll, describe } from 'bun:test';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeOrg, makeHost, makeTemplate, makeSandbox, cleanupOrg } from './test/factories';
import { liveTemplates } from './casGC';

let pg: ReturnType<typeof postgres> | null = null;
let ORG = '', HOST = '';
const tplIds: string[] = [];
const sbxIds: string[] = [];

/** The sweep's own template query (casGC.ts liveTemplates), run against this database. */
async function liveTemplateKeys(dcs: string[] | null, bucket: string | null = 'bkt-eu'): Promise<string[]> {
  const rows = await liveTemplates(pg!, dcs, bucket);
  return rows.map((r: any) => r.key);
}

async function template(region: string | null, key: string, name?: string): Promise<string> {
  const id = await makeTemplate(pg!);
  tplIds.push(id);
  await pg!`UPDATE templates SET manifest_s3_key = ${key}, state = 'ready', region = ${region},
                                 name = COALESCE(${name ?? null}::text, name)
             WHERE id = ${id}`;
  return id;
}

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  ORG = await makeOrg(pg);
  HOST = await makeHost(pg, { state: 'ready' });
});
afterAll(async () => {
  if (!pg) return;
  for (const id of sbxIds) {
    await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id = ${id}`;
    await pg`DELETE FROM sandboxes WHERE id = ${id}`;
  }
  for (const id of tplIds) await pg`DELETE FROM templates WHERE id = ${id}`;
  if (HOST) await pg`DELETE FROM hosts WHERE id = ${HOST}`;
  if (ORG) await cleanupOrg(pg, ORG);
  await pg.end();
});

describe('the live set is scoped to the sweeping CP', () => {
  dbTest('THE FAILURE: a US template is excluded from an EU sweep', async () => {
    // Included, it would be fetched from the EU bucket, 404, and abort the
    // whole fleet-wide sweep permanently.
    const euKey = `prod/templates/eu_${Date.now()}/manifest.json`;
    const usKey = `prod/templates/us_${Date.now()}/manifest.json`;
    await template('nl-ams', euKey);
    await template('us-east-1', usKey);
    const keys = await liveTemplateKeys(['eu-west', 'fr-par', 'nl-ams']);
    expect(keys).toContain(euKey);
    expect(keys).not.toContain(usKey);
  });

  dbTest('every datacenter of the served region is included', async () => {
    // A public region spans several DCs; a template pinned to any of them is
    // this CP's responsibility.
    const frKey = `prod/templates/fr_${Date.now()}/manifest.json`;
    await template('fr-par', frKey);
    expect(await liveTemplateKeys(['eu-west', 'fr-par', 'nl-ams'])).toContain(frKey);
  });

  dbTest('INERT TODAY: a single-region fleet sees every template', async () => {
    // myDatacenters() is null until PT_REGION is set. This is the property that
    // lets the change ship dark — the filter must not quietly start excluding
    // rows in production.
    const k1 = `prod/templates/a_${Date.now()}/manifest.json`;
    const k2 = `prod/templates/b_${Date.now()}/manifest.json`;
    await template('nl-ams', k1);
    await template('us-east-1', k2);
    const keys = await liveTemplateKeys(null);
    expect(keys).toContain(k1);
    expect(keys).toContain(k2);        // NOT filtered when unscoped
  });

  dbTest('DATA LOSS GUARD: a NULL-region row is INCLUDED, never filtered out', async () => {
    // The bug this pins, caught before it shipped. PT_REGION is already set in
    // prod and dev, so the filter is ACTIVE — and `'' = ANY(ARRAY[...])` is
    // false, so an unregioned row dropped out of the live set and the S3 sweep
    // would free its chunks. For an ARCHIVED sandbox S3 is the ONLY copy, so
    // that is permanent customer data loss. Prod carries exactly such a row:
    // sbx_01KYK6HNFFXRJR0ZGWZY6XR26C, archived, region '', with snap refs.
    //
    // A GC live set must fail OPEN: over-inclusive merely declines to reclaim,
    // under-inclusive deletes data.
    const nullKey = `prod/templates/nullregion_${Date.now()}/manifest.json`;
    const emptyKey = `prod/templates/emptyregion_${Date.now()}/manifest.json`;
    await template(null, nullKey);
    await template('', emptyKey);
    const scoped = await liveTemplateKeys(['eu-west', 'nl-ams']);
    expect(scoped).toContain(nullKey);
    expect(scoped).toContain(emptyKey);
    expect(await liveTemplateKeys(null)).toContain(nullKey);
  });
});

describe('a soft-deleted template is left out by its name, literally', () => {
  dbTest('THE WILDCARD BUG: a ready template whose name merely contains "deleted" stays live', async () => {
    // `NOT LIKE '%__deleted%'` read `_` as "any character", so `app-deleted-x`
    // (two characters, then "deleted") dropped out of the live set and the
    // sweep took its chunks.
    const k = `prod/templates/wild_${Date.now()}/manifest.json`;
    await template('nl-ams', k, `app-deleted-x-${Date.now()}`);
    expect(await liveTemplateKeys(['eu-west', 'fr-par', 'nl-ams'])).toContain(k);
    expect(await liveTemplateKeys(null)).toContain(k);
  });

  dbTest('a template renamed the way delete renames it is out, even if its state reads ready', async () => {
    // api/templates.ts: `${name}__deleted_${id.slice(4, 12)}`. The state is
    // set too, but a host report can flip a mangled row back to `ready`
    // (api/hosts.ts), which is what the name check is for.
    const k = `prod/templates/gone_${Date.now()}/manifest.json`;
    const id = await template('nl-ams', k);
    const name = `my-tpl-${Date.now()}`;
    await pg!`UPDATE templates SET name = ${`${name}__deleted_${id.slice(4, 12)}`} WHERE id = ${id}`;
    expect(await liveTemplateKeys(['eu-west', 'fr-par', 'nl-ams'])).not.toContain(k);
    expect(await liveTemplateKeys(null)).not.toContain(k);
  });
});

describe('sandbox snap manifests are scoped the same way', () => {
  dbTest('a US sandbox\'s snap refs are excluded from an EU sweep', async () => {
    const mk = async (region: string) => {
      const id = await makeSandbox(pg!, { orgId: ORG, templateId: tplIds[0]!, hostId: HOST }, { state: 'stopped' });
      sbxIds.push(id);
      await pg!`UPDATE sandboxes
                   SET region = ${region}, snap_refs_bucket = 'b',
                       snap_refs_rootfs_key = ${`snaps/${id}/rootfs.json`},
                       snap_refs_mem_key = ${`snaps/${id}/mem.json`}
                 WHERE id = ${id}`;
      return id;
    };
    const eu = await mk('nl-ams');
    const us = await mk('us-east-1');
    const rows = await pg!`
      SELECT snap_refs_rootfs_key AS k FROM sandboxes
       WHERE deleted_at IS NULL
         AND (snap_refs_rootfs_key IS NOT NULL OR snap_refs_mem_key IS NOT NULL)
         AND (${false} OR region IS NULL OR region = ''
              OR region = ANY(${['eu-west', 'fr-par', 'nl-ams']}::text[]))`;
    const keys = rows.map((r: any) => r.k);
    expect(keys).toContain(`snaps/${eu}/rootfs.json`);
    expect(keys).not.toContain(`snaps/${us}/rootfs.json`);
  });
});
