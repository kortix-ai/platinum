// FOLLOW THE ORG: a regional control plane copies a new template into its
// region before any create asks, when the template's org boots sandboxes there.
//
// A self-host 2026-10-17: its template rebuilt at 19:00:33 (EU), the first
// us-east create came 4 s later and was refused `replicating` 7 times (79.6 s),
// because only a create or prepare started the copy.
process.env.PT_REGION = 'us-east';
process.env.PT_HOME_REGION = 'eu-west';
process.env.PT_S3_BUCKET = 'bkt-us-follow';
process.env.PT_S3_PEER_BUCKET = 'bkt-eu-follow';

import { afterAll, beforeAll, expect } from 'bun:test';
import { DB_READY, dbTest, intPg } from './test/integration';
import { makeOrg, makeSandbox, makeTemplate } from './test/factories';

const { followOrgsIntoRegion } = await import('./templateResidency');

let pg: ReturnType<typeof intPg> | null = null;
const ids = { follow: '', resident: '', euOnly: '', old: '' };

async function readyTemplate(orgId: string, ageHours = 0): Promise<string> {
  const id = await makeTemplate(pg!, { region: 'fr-par' });
  await pg!`UPDATE templates
               SET org_id = ${orgId}, manifest_s3_key = ${`templates/${id}/manifest.json`},
                   manifest_s3_bucket = 'bkt-eu-follow', created_at = now() - ${ageHours} * interval '1 hour'
             WHERE id = ${id}`;
  return id;
}

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  const usOrg = await makeOrg(pg);
  const euOrg = await makeOrg(pg);
  const anchor = await makeTemplate(pg);
  const usBox = await makeSandbox(pg, { orgId: usOrg, templateId: anchor });
  const euBox = await makeSandbox(pg, { orgId: euOrg, templateId: anchor });
  await pg`UPDATE sandboxes SET region = 'us-east' WHERE id = ${usBox}`;
  await pg`UPDATE sandboxes SET region = 'fr-par' WHERE id = ${euBox}`;

  ids.follow = await readyTemplate(usOrg);
  ids.resident = await readyTemplate(usOrg);
  await pg`INSERT INTO template_regions (template_id, region, bucket, manifest_key, state, started_at, updated_at)
           VALUES (${ids.resident}, 'us-east', 'bkt-us-follow', ${`templates/${ids.resident}/manifest.json`}, 'ready', now(), now())`;
  ids.euOnly = await readyTemplate(euOrg);
  ids.old = await readyTemplate(usOrg, 48);
});

afterAll(async () => {
  if (!pg) return;
  const all = Object.values(ids).filter(Boolean);
  await pg`DELETE FROM template_regions WHERE template_id IN ${pg(all)}`;
  await pg.end();
});

dbTest('a new template of an org that boots here is queued for copy; resident, other-region and old ones are not', async () => {
  const requested: Array<{ id: string; region: string; state: string }> = [];
  const queued = await followOrgsIntoRegion({
    request: (tpl, residency) => {
      requested.push({ id: tpl.id, region: residency.region, state: residency.state });
      return 'queued';
    },
  });
  const mine = requested.filter((r) => Object.values(ids).includes(r.id));
  expect(mine).toEqual([{ id: ids.follow, region: 'us-east', state: 'absent' }]);
  expect(queued).toBeGreaterThanOrEqual(1);
});
