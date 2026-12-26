import { afterAll, beforeAll, beforeEach, expect } from 'bun:test';
import { Hono } from 'hono';
import type postgres from 'postgres';
import { hostsRoute } from './hosts';
import { DB_READY, dbTest, intPg } from '../test/integration';
import { makeHost, makeHostCommand } from '../test/factories';

let pg: ReturnType<typeof postgres> | null = null;
let hostId = '';
let currentAuth: any;

const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => {
  c.set('auth', currentAuth);
  await next();
});
app.onError((err: any, c) => c.json({ error: String(err?.message ?? err) }, 500));
app.route('/', hostsRoute);

const complete = (commandId: string, status: 'done' | 'failed') => app.request(
  `/${hostId}/commands/complete`,
  {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      commandId,
      status,
      ...(status === 'failed' ? { errorMessage: 'materialization failed' } : {}),
    }),
  },
);

const marker = async (templateId: string) => {
  const [row] = await pg!`
    SELECT (metadata->'recentMaterializations'->>${templateId})::bigint AS marker
      FROM hosts
     WHERE id = ${hostId}`;
  return row?.marker == null ? null : Number(row.marker);
};

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg(4);
  hostId = await makeHost(pg, { state: 'ready' });
  currentAuth = {
    orgId: 'org_admin',
    apiKeyId: 'host-key',
    role: 'host',
    hostId,
    scopes: ['host:*'],
  };
});

beforeEach(async () => {
  if (!pg) return;
  await pg`DELETE FROM host_commands WHERE host_id = ${hostId}`;
  await pg`UPDATE hosts SET metadata = '{}'::jsonb WHERE id = ${hostId}`;
});

afterAll(async () => {
  if (!pg) return;
  await pg`DELETE FROM host_commands WHERE host_id = ${hostId}`;
  await pg`DELETE FROM hosts WHERE id = ${hostId}`;
  await pg.end();
});

dbTest('successful materialization completion publishes exact host locality', async () => {
  const templateId = `tpl_materialized_${process.pid}`;
  const commandId = await makeHostCommand(pg!, { hostId, templateId }, {
    op: 'template.materialize',
    status: 'in_progress',
  });
  const before = Date.now();

  const response = await complete(commandId, 'done');

  expect(response.status, await response.clone().text()).toBe(200);
  const value = await marker(templateId);
  expect(value).toBeGreaterThanOrEqual(before);
  expect(value).toBeLessThanOrEqual(Date.now());
});

for (const metadata of ['[]', '[{"cordoned":true}]', 'null', 'true', '"legacy"', '42']) {
  dbTest(`materialization completion preserves non-object metadata ${metadata}`, async () => {
    if (metadata === 'null') {
      await pg!`UPDATE hosts SET metadata = 'null'::jsonb WHERE id = ${hostId}`;
    } else {
      await pg!`UPDATE hosts SET metadata = ${pg!.json(JSON.parse(metadata))} WHERE id = ${hostId}`;
    }
    const templateId = `tpl_legacy_${process.pid}`;
    const commandId = await makeHostCommand(pg!, { hostId, templateId }, {
      op: 'template.materialize', status: 'in_progress',
    });
    const response = await complete(commandId, 'done');

    expect(response.status, await response.clone().text()).toBe(200);
    expect(await marker(templateId)).toBeNull();
    const [row] = await pg!`SELECT status FROM host_commands WHERE id = ${commandId}`;
    expect(row.status).toBe('done');
    const [host] = await pg!`SELECT metadata::text AS metadata FROM hosts WHERE id = ${hostId}`;
    expect(JSON.parse(host.metadata)).toEqual(JSON.parse(metadata));
  });
}

dbTest('failed and duplicate completions cannot publish or refresh locality', async () => {
  const failed = await makeHostCommand(pg!, {
    hostId,
    templateId: `tpl_failed_${process.pid}`,
  }, {
    op: 'template.materialize',
    status: 'in_progress',
  });
  expect((await complete(failed, 'failed')).status).toBe(200);
  expect(await marker(`tpl_failed_${process.pid}`)).toBeNull();

  const templateId = `tpl_done_${process.pid}`;
  const done = await makeHostCommand(pg!, { hostId, templateId }, {
    op: 'template.materialize',
    status: 'in_progress',
  });
  const doneResponse = await complete(done, 'done');
  expect(doneResponse.status, await doneResponse.clone().text()).toBe(200);
  const otherTemplateId = `tpl_done_other_${process.pid}`;
  const other = await makeHostCommand(pg!, { hostId, templateId: otherTemplateId }, {
    op: 'template.materialize',
    status: 'in_progress',
  });
  expect((await complete(other, 'done')).status).toBe(200);
  expect(await marker(templateId)).not.toBeNull();
  expect(await marker(otherTemplateId)).not.toBeNull();

  await pg!`UPDATE hosts
               SET metadata = jsonb_set(
                 metadata,
                 ${['recentMaterializations', templateId]}::text[],
                 '123'::jsonb
               )
             WHERE id = ${hostId}`;

  const duplicate = await complete(done, 'done');

  expect(duplicate.status).toBe(200);
  expect(await duplicate.json()).toMatchObject({ duplicate: true });
  expect(await marker(templateId)).toBe(123);
});
