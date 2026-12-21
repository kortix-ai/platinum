import { afterAll, beforeAll, expect } from 'bun:test';
import { DB_READY, dbTest, intPg } from './test/integration';
import { cleanupOrg, makeOrg, makeSandbox, makeTemplate } from './test/factories';
import { desiredSnapshotNames, refreshStatefulTemplates, snapshotConfigForTemplate } from './seedBaker';
import { __setConfigValueForTest, K } from './config';
import { __setCurrentBrowserTemplatesForTest } from './browsers/currentTemplates';

let pg: ReturnType<typeof intPg>;
let orgId = '';
const templates: string[] = [], sandboxes: string[] = [];

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  orgId = await makeOrg(pg);
});
afterAll(async () => {
  if (!pg) return;
  for (const id of sandboxes) {
    await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id = ${id}`;
    await pg`DELETE FROM sandboxes WHERE id = ${id}`;
  }
  for (const id of templates) await pg`DELETE FROM templates WHERE id = ${id}`;
  await cleanupOrg(pg, orgId);
  await refreshStatefulTemplates();
  await pg.end();
});

async function template(days: number) {
  const id = await makeTemplate(pg);
  templates.push(id);
  await pg`UPDATE templates SET org_id = ${orgId}, capture = 'stateful',
    created_at = now() - make_interval(days => ${days}) WHERE id = ${id}`;
  return id;
}

async function wanted(id: string, yes: boolean) {
  await refreshStatefulTemplates();
  expect((await desiredSnapshotNames()).includes(`stateful-${id}`)).toBe(yes);
  // Stateful configs resolve by template ID now (templates.name is only per-org
  // unique; cross-org same-named templates must not alias) — pass the id. The
  // factory sets name === id, so the name arg is the id here too.
  expect(snapshotConfigForTemplate(id, id) !== undefined).toBe(yes);
}

dbTest('idle stateful templates lose warm files without losing the catalogue entry', async () => {
  const id = await template(8);
  await wanted(id, false);
  const [row] = await pg`SELECT state FROM templates WHERE id = ${id}`;
  expect(row.state).toBe('ready');
  await pg`UPDATE templates SET last_used_at = now() WHERE id = ${id}`;
  await wanted(id, true);
});

dbTest('new stateful templates stay warm before their first spawn', async () => {
  await wanted(await template(0), true);
  await wanted(await template(6), true);
});

dbTest('stopped sandboxes retain old warm templates; archived ones do not', async () => {
  const id = await template(30);
  const sbx = await makeSandbox(pg, { orgId, templateId: id }, { state: 'stopped' });
  sandboxes.push(sbx);
  await wanted(id, true);
  await pg`UPDATE sandboxes SET state = 'archived' WHERE id = ${sbx}`;
  await wanted(id, false);
});

dbTest('the pinned current browser templates stay warm however long they sit idle; another global template and an org copy age out', async () => {
  // Fake names through the hook: a ready global row under a real browser template name or prefix
  // would serve the creates of browser int files running in parallel on this database.
  const tag = `zz-pin-${Math.random().toString(36).slice(2, 10)}`;
  __setCurrentBrowserTemplatesForTest([`${tag}-current`]);
  try {
    const current = await makeTemplate(pg);
    const other = await makeTemplate(pg);
    templates.push(current, other);
    for (const [id, name] of [[current, `${tag}-current`], [other, `${tag}-other`]] as const) {
      await pg`UPDATE templates SET name = ${name}, capture = 'stateful', last_used_at = NULL,
        created_at = now() - make_interval(days => 30) WHERE id = ${id}`;
    }
    const orgCopy = await template(30);
    await pg`UPDATE templates SET name = ${`${tag}-current`} WHERE id = ${orgCopy}`;
    await refreshStatefulTemplates();
    const names = await desiredSnapshotNames();
    expect(names).toContain(`stateful-${current}`);
    expect(names).not.toContain(`stateful-${other}`);
    expect(names).not.toContain(`stateful-${orgCopy}`);
  } finally {
    __setCurrentBrowserTemplatesForTest(null);
  }
});

dbTest('a live browser template past browsers.live_image_max_age_hours is warmed nowhere, whatever paused browsers it has; within it, it is', async () => {
  const { K, __setConfigValueForTest } = await import('./config');
  const live = async (hours: number) => {
    const id = await makeTemplate(pg);
    templates.push(id);
    await pg`UPDATE templates SET org_id = NULL, capture = 'stateful', name = ${`live-browser-us-en-bare-zztest-${id.slice(-8).toLowerCase()}`},
      created_at = now() - make_interval(hours => ${hours}) WHERE id = ${id}`;
    // A paused browser on it (a stopped sandbox pins its template), as an old live template has.
    sandboxes.push(await makeSandbox(pg, { orgId, templateId: id }, { state: 'stopped' }));
    return id;
  };
  __setConfigValueForTest(K.BROWSERS_LIVE_IMAGE_MAX_AGE_HOURS, 24);
  try {
    await wanted(await live(30), false);
    await wanted(await live(2), true);
    // A regular template with the same paused sandbox stays warm, as before.
    const regular = await template(30);
    sandboxes.push(await makeSandbox(pg, { orgId, templateId: regular }, { state: 'stopped' }));
    await wanted(regular, true);
  } finally { __setConfigValueForTest(K.BROWSERS_LIVE_IMAGE_MAX_AGE_HOURS, undefined); }
});

dbTest('a fractional browsers.live_image_max_age_hours stored by hand never fails the warm set of every stateful template', async () => {
  const { K, loadConfig } = await import('./config');
  // What a write before the integer rule, or a hand edit, leaves: the query took it untyped and cast
  // "1.5" to int, which failed refreshStatefulTemplates for every template, the flag off or not.
  await pg`INSERT INTO app_config (key, value) VALUES (${K.BROWSERS_LIVE_IMAGE_MAX_AGE_HOURS}, ${pg.json(1.5)})
           ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`;
  try {
    await loadConfig();
    await wanted(await template(0), true);
    await wanted(await template(8), false);
  } finally {
    await pg`DELETE FROM app_config WHERE key = ${K.BROWSERS_LIVE_IMAGE_MAX_AGE_HOURS}`;
    await loadConfig();
  }
});

dbTest('an org\'s own template named live-browser-... is an ordinary template: a paused sandbox keeps it warm, whatever its age', async () => {
  const id = await makeTemplate(pg);
  templates.push(id);
  await pg`UPDATE templates SET org_id = ${orgId}, capture = 'stateful', name = ${`live-browser-org-own-${id.slice(-8).toLowerCase()}`},
    created_at = now() - interval '30 days' WHERE id = ${id}`;
  sandboxes.push(await makeSandbox(pg, { orgId, templateId: id }, { state: 'stopped' }));
  await wanted(id, true);
});

dbTest('refresh transfers warm-config fields, not a template build specification', async () => {
  const { egressMeter } = await import('./db/egressMeter');
  const id = await template(0);
  const condition = { cmd: 'test -f /ready', timeoutSec: 17 };
  const env = { SYNTHETIC_CAPTURE: 'kept' };
  await pg`UPDATE templates SET build_spec = ${pg.json({ dockerfile: 'x'.repeat(1_000_000) })},
    capture_condition = ${pg.json(condition)}, capture_env = ${pg.json(env)},
    default_cpu = 2, default_ram_mb = 768, default_disk_gb = 3 WHERE id = ${id}`;
  const bytes = () => egressMeter.totals().reduce((n, p) => n + p.bytes, 0);
  const before = bytes();
  await refreshStatefulTemplates();
  const received = bytes() - before;
  expect(snapshotConfigForTemplate(id, id)).toMatchObject({
    templateId: id, ownerOrgId: orgId, cpu: 2, ramMb: 768, diskGb: 3,
    readyCmd: condition.cmd, readyCmdTimeoutSec: 17, envVars: env,
  });
  console.log(JSON.stringify({ statefulRefreshReceivedBytes: received }));
  expect(received).toBeLessThan(100_000);
});

// Burst vCPUs (config.ts sandboxBurstVcpus): the burst capture of an org's stateful template is on the
// keep-list while the org holds the grant, so a host's evictor never takes it; once the grant goes, it leaves
// the list and is reclaimed. The plain capture is kept either way.
dbTest('a granted org\'s burst capture is kept while the grant lasts, and only then', async () => {
  const id = await template(0);
  try {
    __setConfigValueForTest(K.ORG_OVERRIDES, { [orgId]: { sandboxBurstVcpus: 4 } });
    await refreshStatefulTemplates();
    let names = await desiredSnapshotNames();
    expect([names.includes(`stateful-${id}`), names.includes(`stateful-${id}-vcpu4`)]).toEqual([true, true]);
    __setConfigValueForTest(K.ORG_OVERRIDES, { [orgId]: { sandboxBurstVcpus: 2 } });
    names = await desiredSnapshotNames();
    expect([names.includes(`stateful-${id}-vcpu4`), names.includes(`stateful-${id}-vcpu2`)]).toEqual([false, true]);
    __setConfigValueForTest(K.ORG_OVERRIDES, undefined);
    names = await desiredSnapshotNames();
    expect([names.includes(`stateful-${id}`), names.some((n) => n.startsWith(`stateful-${id}-vcpu`))]).toEqual([true, false]);
  } finally {
    __setConfigValueForTest(K.ORG_OVERRIDES, undefined);
  }
});
