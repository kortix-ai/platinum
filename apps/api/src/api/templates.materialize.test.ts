import { beforeEach, expect, mock, test } from 'bun:test';
import { Hono } from 'hono';

const state = {
  template: null as any,
  result: {
    status: 'ready', queued: 1, hostId: 'host_fast', commandId: 'cmd_materialize',
  } as any,
  requests: [] as Array<{ templateId: string; target: any }>,
  audits: [] as Array<{ action: string; args: any }>,
};

const selectChain: any = {
  from() { return this; },
  where() { return this; },
  limit: async () => state.template ? [state.template] : [],
};

mock.module('../db/client', () => ({
  db: {
    select: () => selectChain,
  },
  sql: {},
  url: '',
}));

mock.module('../templatePrewarm', () => ({
  requestTemplateMaterialization: async (templateId: string, target: any) => {
    state.requests.push({ templateId, target });
    return state.result;
  },
}));

mock.module('../audit', () => ({
  deleteAuditTail: () => ({ token: 'delete-audit-test', query: {} as any, finish: async () => {} }),
  audit: async (_c: unknown, action: string, args: any) => {
    state.audits.push({ action, args });
  },
}));

const { templatesRoute } = await import('./templates');

let auth: any;
const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => {
  c.set('auth', auth);
  await next();
});
app.route('/templates', templatesRoute);

const READY_TEMPLATE = {
  id: 'tpl_exact',
  orgId: 'org_owner',
  name: 'kortix-exact',
  state: 'ready',
  rootfsPath: '/var/platinum/data/templates/org_owner__kortix-exact/rootfs.ext4',
  manifestS3Key: 'templates/tpl_exact/manifest.json',
  manifestS3Bucket: 'platinum-eu',
  defaultCpu: 2,
  defaultRamMb: 4096,
  defaultDiskGb: 20,
  totalSizeBytes: 21_474_836_480,
  region: 'eu-west',
};

beforeEach(() => {
  auth = { role: 'org', orgId: 'org_owner', apiKeyId: 'key_owner' };
  state.template = { ...READY_TEMPLATE };
  state.result = {
    status: 'ready', queued: 1, hostId: 'host_fast', commandId: 'cmd_materialize',
  };
  state.requests.length = 0;
  state.audits.length = 0;
});

async function materialize(id = 'tpl_exact') {
  return app.request(`/templates/${id}/materialize`, { method: 'POST' });
}

test('owner materializes one exact ready template without starting a sandbox', async () => {
  const response = await materialize();

  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({
    template_id: 'tpl_exact',
    status: 'ready',
    queued: 1,
    host_id: 'host_fast',
    command_id: 'cmd_materialize',
  });
  expect(state.requests).toEqual([{
    templateId: 'tpl_exact',
    target: {
      cpu: 2,
      ramMb: 4096,
      diskGb: 20,
      datacenters: ['eu-west', 'fr-par', 'nl-ams'],
    },
  }]);
  expect(state.audits).toEqual([{
    action: 'template.materialize_requested',
    args: {
      resourceType: 'template',
      resourceId: 'tpl_exact',
      metadata: {
        status: 'ready',
        queued: 1,
        host_id: 'host_fast',
        command_id: 'cmd_materialize',
      },
    },
  }]);
});

test('an already-present rootfs returns 200 and queues nothing', async () => {
  state.result = { status: 'ready', queued: 0 };

  const response = await materialize();

  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ status: 'ready', queued: 0 });
});

test('an in-flight materialization is idempotent and returns 202', async () => {
  state.result = {
    status: 'in_progress', queued: 0, hostId: 'host_fast', commandId: 'cmd_existing',
  };

  const response = await materialize();

  expect(response.status).toBe(202);
  expect(await response.json()).toMatchObject({ status: 'in_progress', queued: 0 });
});

test('a terminal materialization failure returns 502 with the host error', async () => {
  state.result = {
    status: 'failed',
    queued: 1,
    hostId: 'host_fast',
    commandId: 'cmd_materialize',
    error: 'S3 read denied',
  };

  const response = await materialize();

  expect(response.status).toBe(502);
  expect(await response.json()).toMatchObject({
    code: 'materialize_failed',
    error: 'S3 read denied',
  });
});

test('no eligible host returns 503 so the caller can retry', async () => {
  state.result = { status: 'unavailable', queued: 0 };

  const response = await materialize();

  expect(response.status).toBe(503);
  expect(await response.json()).toMatchObject({
    error: 'no eligible host can materialize this template',
    code: 'materialize_unavailable',
  });
});

test('foreign and global templates are hidden from an org caller', async () => {
  state.template = { ...READY_TEMPLATE, orgId: 'org_other' };
  expect((await materialize()).status).toBe(404);

  state.template = { ...READY_TEMPLATE, orgId: null };
  expect((await materialize()).status).toBe(404);
  expect(state.requests).toHaveLength(0);
});

test('an admin can materialize a global template', async () => {
  auth = { role: 'admin', orgId: 'org_admin', apiKeyId: 'key_admin' };
  state.template = {
    ...READY_TEMPLATE,
    orgId: null,
    rootfsPath: '/var/platinum/data/templates/kortix-exact/rootfs.ext4',
  };

  expect((await materialize()).status).toBe(200);
  expect(state.requests).toHaveLength(1);
});

test('missing and non-ready templates do not enqueue commands', async () => {
  state.template = null;
  expect((await materialize('tpl_missing')).status).toBe(404);

  state.template = { ...READY_TEMPLATE, state: 'building' };
  const response = await materialize();
  expect(response.status).toBe(409);
  expect(await response.json()).toMatchObject({ code: 'template_not_ready' });
  expect(state.requests).toHaveLength(0);
});

test('a ready template without CAS metadata is rejected', async () => {
  state.template = { ...READY_TEMPLATE, manifestS3Key: null };
  const response = await materialize();
  expect(response.status).toBe(409);
  expect(await response.json()).toMatchObject({ code: 'template_not_chunked' });
  expect(state.requests).toHaveLength(0);
});

test('a derived template can materialize its canonical parent rootfs', async () => {
  state.template = {
    ...READY_TEMPLATE,
    id: 'tpl_derived',
    name: 'kortix-derived-alias',
    rootfsPath: READY_TEMPLATE.rootfsPath,
  };

  const response = await materialize('tpl_derived');

  expect(response.status).toBe(200);
  expect(state.requests[0]).toMatchObject({ templateId: 'tpl_derived' });
});

test('a legacy datacenter pin prewarms every datacenter create can select', async () => {
  state.template = { ...READY_TEMPLATE, region: 'fr-par' };

  const response = await materialize();

  expect(response.status).toBe(200);
  expect(state.requests[0].target.datacenters).toEqual(['eu-west', 'fr-par', 'nl-ams']);
});

test('a malformed rootfs path is rejected before fleet work is queued', async () => {
  state.template = { ...READY_TEMPLATE, rootfsPath: '/tmp/rootfs.ext4' };

  const response = await materialize();

  expect(response.status).toBe(409);
  expect(await response.json()).toMatchObject({ code: 'template_rootfs_invalid' });
  expect(state.requests).toHaveLength(0);
});
