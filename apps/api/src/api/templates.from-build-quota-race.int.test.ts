import { afterAll, beforeAll, expect } from 'bun:test';
import { Hono } from 'hono';
import type postgres from 'postgres';
import type { AuthCtx } from '../auth';
import { flushAudit, stopAuditFlush } from '../audit';
import { orgLimits } from '../config';
import { cleanupOrg, makeHost, makeOrg } from '../test/factories';
import { DB_READY, dbTest, intPg } from '../test/integration';
import { db } from '../db/client';
import { InlineSpecRejectedError, resolveImageSpecToTemplate, templatesRoute } from './templates';

let pg: ReturnType<typeof postgres> | null = null;
const orgIds: string[] = [];
const hostIds: string[] = [];
let currentAuth: AuthCtx;

const app = new Hono<{ Variables: { auth: AuthCtx } }>();
app.use('*', async (c, next) => {
  c.set('auth', currentAuth);
  await next();
});
app.route('/', templatesRoute);

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg(12);
});

afterAll(async () => {
  if (!pg) return;
  // Route completion only enqueues audit rows. Join the real writer before
  // cleanupOrg removes them, or its timer can recreate the NO ACTION FK.
  stopAuditFlush();
  await flushAudit();
  if (orgIds.length > 0) {
    await pg`DELETE FROM host_commands
      WHERE payload->>'templateId' IN (
        SELECT id FROM templates WHERE org_id = ANY(${orgIds})
      )`;
    await pg`DELETE FROM templates WHERE org_id = ANY(${orgIds})`;
  }
  for (const orgId of orgIds) await cleanupOrg(pg, orgId);
  if (hostIds.length > 0) await pg`DELETE FROM hosts WHERE id = ANY(${hostIds})`;
  await pg.end();
});

async function fixture(): Promise<{ orgId: string; cap: number }> {
  const orgId = await makeOrg(pg!);
  const hostId = await makeHost(pg!, {
    state: 'ready',
    region: 'fr-par',
    lastHeartbeat: new Date(),
  });
  orgIds.push(orgId);
  hostIds.push(hostId);
  currentAuth = { role: 'org', orgId, apiKeyId: `key_${orgId}` } as AuthCtx;
  return { orgId, cap: orgLimits(orgId).templates };
}

async function seedTemplate(orgId: string, name: string, state = 'ready'): Promise<string> {
  const id = `tpl_${orgId}_${name}`;
  await pg!`INSERT INTO templates
    (id, org_id, name, version, kernel_path, rootfs_path,
     default_cpu, default_ram_mb, default_disk_gb, state, created_at)
    VALUES (${id}, ${orgId}, ${name}, '1.0.0', '/x/vmlinux', ${`/x/${name}.ext4`},
            1, 512, 2, ${state}, now())`;
  return id;
}

async function seedToOneBelowCap(orgId: string, cap: number): Promise<void> {
  for (let index = 0; index < cap - 1; index += 1) {
    await seedTemplate(orgId, `quota-seed-${index}`);
  }
}

async function seedDerivedTemplate(orgId: string, name: string): Promise<void> {
  const id = await seedTemplate(orgId, name);
  await pg!`UPDATE templates
    SET build_spec = '{"derived_from":"tpl_parent"}'::jsonb
    WHERE id = ${id}`;
}

async function fromBuild(name: string): Promise<{ status: number; body: any }> {
  const response = await app.request('/from-build', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      name,
      context_s3_key: `build-contexts/${name}.tar.gz`,
      dockerfile: 'Dockerfile',
      size_mb: 1024,
    }),
  });
  return { status: response.status, body: await response.json() };
}

async function fromSpec(name: string): Promise<{ status: number; body: any }> {
  const response = await app.request('/from-spec', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      name,
      base_image: 'alpine:3.20',
      steps: [],
      size_mb: 1024,
    }),
  });
  return { status: response.status, body: await response.json() };
}

async function fromImage(name: string): Promise<{ status: number; body: any }> {
  const response = await app.request('/from-image', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      name,
      image: 'alpine:3.20',
      size_mb: 1024,
    }),
  });
  return { status: response.status, body: await response.json() };
}

async function fromGit(name: string): Promise<{ status: number; body: any }> {
  const response = await app.request('/from-git', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      name,
      repo: 'https://example.com/kortix/test.git',
      size_mb: 1024,
    }),
  });
  return { status: response.status, body: await response.json() };
}

async function fromPatch(name: string, sourceName: string): Promise<{ status: number; body: any }> {
  const response = await app.request('/from-patch', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      name,
      source_template_name: sourceName,
      files: [{
        s3_key: `build-contexts/${name}.gz`,
        guest_path: '/usr/local/bin/kortix-agent',
      }],
    }),
  });
  return { status: response.status, body: await response.json() };
}

async function baseTemplateCount(orgId: string): Promise<number> {
  const [row] = await pg!`SELECT count(*)::int AS count FROM templates
    WHERE org_id = ${orgId}
      AND state IN ('ready', 'building')
      AND build_spec->>'derived_from' IS NULL`;
  return Number(row.count);
}

async function buildCommandCount(orgId: string): Promise<number> {
  const [row] = await pg!`SELECT count(*)::int AS count
    FROM host_commands c
    JOIN templates t ON t.id = c.payload->>'templateId'
    WHERE t.org_id = ${orgId}
      AND c.op IN (
        'template.build_from_context',
        'template.build_from_spec',
        'template.build_from_image',
        'template.build_from_git',
        'template.patch'
      )`;
  return Number(row.count);
}

async function preparePatchSource(orgId: string, name: string): Promise<void> {
  await pg!`UPDATE templates
    SET manifest_s3_key = ${`templates/${orgId}/${name}/manifest.json`},
        total_size_bytes = 4096
    WHERE org_id = ${orgId} AND name = ${name}`;
}

/**
 * Outcomes as { status: count }, so a failed expectation prints what actually
 * came back instead of `expected true, received false`.
 *
 * This exists because of the flakes on 2026-09-03: this suite failed three
 * times in CI across unrelated PRs and once blocked a production deploy, and
 * every failure said only that a boolean was false. There was nothing to
 * diagnose from — not the status, not the body, not which of the fifteen
 * requests it was. A concurrency test that cannot describe its own failure
 * costs more than it protects: it gets re-run until green, which is exactly
 * how a real race would be laundered into a "known flake".
 *
 * Deliberately NOT loosened to accept 200-or-202. The route returns 200 only
 * when the adopted template is already `ready`, and nothing in this test moves
 * it there — so a 200 here would be a real finding, and widening the
 * expectation to make the red go away would bury it.
 */
function summarise(outcomes: Array<{ status: number; body?: any }>): Record<number, number> {
  const counts: Record<number, number> = {};
  for (const o of outcomes) counts[o.status] = (counts[o.status] ?? 0) + 1;
  return counts;
}

async function completeNextTemplateBuild(orgId: string): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    const rows = await pg!`UPDATE templates
      SET state = 'ready'
      WHERE org_id = ${orgId} AND state = 'building'
      RETURNING id`;
    if (rows.length > 0) return;
    await Bun.sleep(10);
  }
  throw new Error(`no building template appeared for ${orgId}`);
}

dbTest('parallel unique from-build requests cannot exceed the organization template cap', async () => {
  const { orgId, cap } = await fixture();
  await seedToOneBelowCap(orgId, cap);

  const outcomes = await Promise.all(
    Array.from({ length: 6 }, (_, index) => fromBuild(`parallel-unique-${index}`)),
  );

  expect(summarise(outcomes)).toEqual({ 202: 1, 429: 5 });
  expect(await baseTemplateCount(orgId)).toBe(cap);
  expect(await buildCommandCount(orgId)).toBe(1);
});

dbTest('parallel same-name from-build requests adopt one building template idempotently', async () => {
  const { orgId, cap } = await fixture();
  await seedToOneBelowCap(orgId, cap);

  const outcomes = await Promise.all(
    Array.from({ length: 6 }, () => fromBuild('parallel-same-name')),
  );

  expect(outcomes.every(({ status }) => status === 202)).toBe(true);
  expect(new Set(outcomes.map(({ body }) => body.id))).toHaveLength(1);
  expect(outcomes.filter(({ body }) => body.existing === true)).toHaveLength(5);
  expect(outcomes.filter(({ body }) => body.existing === undefined)).toHaveLength(1);
  expect(await baseTemplateCount(orgId)).toBe(cap);
  expect(await buildCommandCount(orgId)).toBe(1);
});

dbTest('same-name admission rechecks under its lock after a prelude collision miss', async () => {
  const { orgId, cap } = await fixture();
  await seedToOneBelowCap(orgId, cap);

  // Coordinate the real routes, not a mocked admission: request B has already
  // read no collision when it reaches its next DB operation. Commit request A
  // while B is paused there, then let B continue. The old prelude performed its
  // quota read at that point and returned 429; authoritative admission instead
  // takes the per-org lock, sees A's building row, and adopts it.
  const originalExecute = db.execute.bind(db);
  let releaseB!: () => void;
  const releaseBPromise = new Promise<void>((resolve) => { releaseB = resolve; });
  let bReachedNextDb!: () => void;
  const bReachedNextDbPromise = new Promise<void>((resolve) => { bReachedNextDb = resolve; });
  let pauseFirstExecute = true;
  (db as any).execute = async (...args: any[]) => {
    if (pauseFirstExecute) {
      pauseFirstExecute = false;
      bReachedNextDb();
      await releaseBPromise;
    }
    return (originalExecute as any)(...args);
  };

  const delayed = fromBuild('coordinated-same-name');
  try {
    await bReachedNextDbPromise;
    const creator = await fromSpec('coordinated-same-name');
    releaseB();
    const adopter = await delayed;

    expect(creator.status).toBe(202);
    expect(adopter.status).toBe(202);
    expect(adopter.body).toMatchObject({ id: creator.body.id, existing: true, state: 'building' });
    expect(await baseTemplateCount(orgId)).toBe(cap);
    expect(await buildCommandCount(orgId)).toBe(1);
  } finally {
    (db as any).execute = originalExecute;
    releaseB();
    await delayed;
  }
});

dbTest('same-name adoption succeeds when the existing template already fills the cap', async () => {
  const { orgId, cap } = await fixture();
  await seedToOneBelowCap(orgId, cap);
  const existingId = await seedTemplate(orgId, 'at-cap-existing');

  const outcome = await fromBuild('at-cap-existing');

  expect(outcome.status).toBe(200);
  expect(outcome.body).toMatchObject({ id: existingId, existing: true, state: 'ready' });
  expect(await baseTemplateCount(orgId)).toBe(cap);
  expect(await buildCommandCount(orgId)).toBe(0);
});

dbTest('parallel requests across build endpoints share one organization template cap', async () => {
  const { orgId, cap } = await fixture();
  await seedToOneBelowCap(orgId, cap);
  await preparePatchSource(orgId, 'quota-seed-0');

  const outcomes = await Promise.all([
    ...Array.from({ length: 3 }, (_, index) => fromBuild(`cross-context-${index}`)),
    ...Array.from({ length: 3 }, (_, index) => fromSpec(`cross-spec-${index}`)),
    ...Array.from({ length: 3 }, (_, index) => fromImage(`cross-image-${index}`)),
    ...Array.from({ length: 3 }, (_, index) => fromGit(`cross-git-${index}`)),
    ...Array.from({ length: 3 }, (_, index) => fromPatch(`cross-patch-${index}`, 'quota-seed-0')),
  ]);

  expect(summarise(outcomes)).toEqual({ 202: 1, 429: 14 });
  expect(await baseTemplateCount(orgId)).toBe(cap);
  expect(await buildCommandCount(orgId)).toBe(1);
});

dbTest('parallel same-name requests across build endpoints adopt one template idempotently', async () => {
  const { orgId, cap } = await fixture();
  await seedToOneBelowCap(orgId, cap);
  await preparePatchSource(orgId, 'quota-seed-0');

  const outcomes = await Promise.all([
    ...Array.from({ length: 3 }, () => fromBuild('cross-same-name')),
    ...Array.from({ length: 3 }, () => fromSpec('cross-same-name')),
    ...Array.from({ length: 3 }, () => fromImage('cross-same-name')),
    ...Array.from({ length: 3 }, () => fromGit('cross-same-name')),
    ...Array.from({ length: 3 }, () => fromPatch('cross-same-name', 'quota-seed-0')),
  ]);

  // `.every(...).toBe(true)` reported only "expected true, received false",
  // which is why three CI flakes of this test on 2026-09-03 — one of which
  // blocked a production deploy — produced no usable evidence. Compare the
  // OUTCOMES themselves so a failure names the status and body that broke it.
  expect(summarise(outcomes)).toEqual({ 202: 15 });
  expect(new Set(outcomes.map(({ body }) => body.id))).toHaveLength(1);
  expect(outcomes.filter(({ body }) => body.existing === true)).toHaveLength(14);
  expect(outcomes.filter(({ body }) => body.existing === undefined)).toHaveLength(1);
  expect(await baseTemplateCount(orgId)).toBe(cap);
  expect(await buildCommandCount(orgId)).toBe(1);
});

dbTest('derived templates remain excluded from the base-template quota', async () => {
  const { orgId, cap } = await fixture();
  for (let index = 0; index < cap + 2; index += 1) {
    await seedDerivedTemplate(orgId, `derived-seed-${index}`);
  }

  const outcome = await fromBuild('base-after-derived');

  expect(outcome.status).toBe(202);
  expect(await baseTemplateCount(orgId)).toBe(1);
  expect(await buildCommandCount(orgId)).toBe(1);
});

dbTest('admin template builds remain exempt from the organization template cap', async () => {
  const { orgId, cap } = await fixture();
  for (let index = 0; index < cap; index += 1) {
    await seedTemplate(orgId, `admin-quota-seed-${index}`);
  }
  currentAuth = { role: 'admin', orgId, apiKeyId: `key_${orgId}` } as AuthCtx;

  const outcome = await fromBuild('admin-over-cap');

  expect(outcome.status).toBe(202);
  expect(await baseTemplateCount(orgId)).toBe(cap + 1);
  expect(await buildCommandCount(orgId)).toBe(1);
});

dbTest('parallel inline image builds adopt one template idempotently', async () => {
  const { orgId, cap } = await fixture();
  await seedToOneBelowCap(orgId, cap);
  const complete = completeNextTemplateBuild(orgId);

  const [, outcomes] = await Promise.all([
    complete,
    Promise.all(
      Array.from({ length: 6 }, () => resolveImageSpecToTemplate(
        { base_image: 'alpine:3.20', steps: [], size_mb: 1024 },
        currentAuth,
        { waitTimeoutMs: 5_000 },
      )),
    ),
  ]);

  expect(new Set(outcomes.map(({ templateId }) => templateId))).toHaveLength(1);
  expect(await baseTemplateCount(orgId)).toBe(cap);
  expect(await buildCommandCount(orgId)).toBe(1);
});

dbTest('parallel unique inline image builds cannot exceed the organization template cap', async () => {
  const { orgId, cap } = await fixture();
  await seedToOneBelowCap(orgId, cap);
  const complete = completeNextTemplateBuild(orgId);

  const [, outcomes] = await Promise.all([
    complete,
    Promise.allSettled(
      Array.from({ length: 6 }, (_, index) => resolveImageSpecToTemplate(
        {
          base_image: 'alpine:3.20',
          steps: [{ op: 'env', key: 'RACE_INDEX', value: String(index) }],
          size_mb: 1024,
        },
        currentAuth,
        { waitTimeoutMs: 5_000 },
      )),
    ),
  ]);

  expect(outcomes.filter(({ status }) => status === 'fulfilled')).toHaveLength(1);
  expect(outcomes.filter(({ status }) => status === 'rejected')).toHaveLength(5);
  // A refusal the create answers as 429 org_template_quota_exceeded, never its 502 catch-all.
  expect(outcomes.filter(({ status }) => status === 'rejected').every((outcome) => {
    const reason = (outcome as PromiseRejectedResult).reason;
    return reason instanceof InlineSpecRejectedError && reason.status === 429 && reason.body.code === 'org_template_quota_exceeded';
  })).toBe(true);
  expect(await baseTemplateCount(orgId)).toBe(cap);
  expect(await buildCommandCount(orgId)).toBe(1);
});
