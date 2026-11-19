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
// Credentials for both, so this control plane can copy between them (canCopy).
// Nothing here reaches S3: every test stubs the request.
process.env.PT_S3_ENDPOINT = 'http://127.0.0.1:9';
process.env.PT_S3_ACCESS_KEY = 'follow-test';
process.env.PT_S3_SECRET_KEY = 'follow-test';
process.env.PT_S3_PEER_ENDPOINT = 'http://127.0.0.1:9';
process.env.PT_S3_PEER_ACCESS_KEY = 'follow-test';
process.env.PT_S3_PEER_SECRET_KEY = 'follow-test';

import { afterAll, beforeAll, expect } from 'bun:test';
import { DB_READY, dbTest, intPg } from './test/integration';
import { makeOrg, makeSandbox, makeTemplate } from './test/factories';

const { followOrgsIntoRegion } = await import('./templateResidency');

let pg: ReturnType<typeof intPg> | null = null;
const ids = { follow: '', resident: '', euOnly: '', old: '' };
/** Newer than ids.follow, in a bucket this control plane holds no credentials for. */
const elsewhere: string[] = [];

async function readyTemplate(orgId: string, ageHours = 0, bucket = 'bkt-eu-follow'): Promise<string> {
  const id = await makeTemplate(pg!, { region: 'fr-par' });
  await pg!`UPDATE templates
               SET org_id = ${orgId}, manifest_s3_key = ${`templates/${id}/manifest.json`},
                   manifest_s3_bucket = ${bucket}, created_at = now() - ${ageHours} * interval '1 hour'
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
  // More than the pass's LIMIT of 20, all newer than ids.follow.
  for (let i = 0; i < 21; i++) elsewhere.push(await readyTemplate(usOrg, -(i + 1) / 60, 'bkt-elsewhere'));
});

afterAll(async () => {
  if (!pg) return;
  const all = [...Object.values(ids), ...elsewhere].filter(Boolean);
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

// Prod EU 2026-11-05: five us-east templates of orgs that boot in EU came back
// every pass, requestResidency answered 'unavailable' for each (EU holds no
// credentials for the us-east bucket), and they filled the LIMIT ahead of any
// template EU could copy.
dbTest('a template in a bucket this control plane cannot copy from is never read, and newer ones do not crowd out one it can', async () => {
  const requested: string[] = [];
  await followOrgsIntoRegion({ request: (tpl) => { requested.push(tpl.id); return 'queued'; } });
  expect(requested.filter((id) => elsewhere.includes(id))).toEqual([]);
  expect(requested).toContain(ids.follow);
});

dbTest('with nothing to copy from, the pass asks for nothing', async () => {
  const saved = process.env.PT_S3_PEER_ENDPOINT;
  delete process.env.PT_S3_PEER_ENDPOINT; // the peer bucket has no credentials here
  try {
    const requested: string[] = [];
    const queued = await followOrgsIntoRegion({ request: (tpl) => { requested.push(tpl.id); return 'queued'; } });
    expect(requested).toEqual([]);
    expect(queued).toBe(0);
  } finally {
    process.env.PT_S3_PEER_ENDPOINT = saved;
  }
});
