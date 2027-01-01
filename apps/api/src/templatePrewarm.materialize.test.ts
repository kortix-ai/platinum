import { beforeEach, expect, mock, test } from 'bun:test';
import { PgDialect } from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';

const state = {
  rows: [] as any[],
  events: [] as string[],
  commands: [] as any[],
  wakes: [] as string[],
  queries: [] as string[],
  waitCommandId: 'cmd_materialize',
  waitResult: { status: 'done', errorMessage: null } as any,
  recurringRows: [] as any[],
  recheckRows: [{ skip: false }] as any[],
  activeRows: [] as any[],
};

const dialect = new PgDialect();
const render = (query: any): string => {
  try { return dialect.sqlToQuery(query).sql; }
  catch { return ''; }
};

const tx = {
  execute: async (query: any) => {
    const text = render(query);
    state.queries.push(text);
    if (text.includes('pg_advisory_xact_lock')) {
      state.events.push('lock');
      return [];
    }
    if (text.includes('materialization host unavailable before completion')) {
      state.events.push('retire');
      return [];
    }
    if (text.includes('AS skip')) {
      state.events.push('recheck');
      return state.recheckRows;
    }
    if (text.includes('command_id') && text.includes('template.materialize')) {
      state.events.push('active');
      return state.activeRows;
    }
    state.events.push('select');
    return state.rows;
  },
};

mock.module('./db/client', () => ({
  db: {
    execute: async (query: any) => {
      state.queries.push(render(query));
      state.events.push('scan');
      return state.recurringRows;
    },
    transaction: async (fn: (arg: any) => Promise<any>) => {
      state.events.push('tx-start');
      const result = await fn(tx);
      state.events.push('tx-commit');
      return result;
    },
  },
  url: '',
}));

mock.module('./hostCommandPolicy', () => ({
  enqueueHostCommand: async (args: any, commandTx?: any) => {
    state.events.push('enqueue');
    state.commands.push({ args, tx: commandTx });
    return 'cmd_materialize';
  },
}));

mock.module('./commandWake', () => ({
  wakeHost: (hostId: string) => {
    state.events.push('wake');
    state.wakes.push(hostId);
  },
  waitingHostIds: () => [],
}));

mock.module('./regionSql', () => ({ regionScope: () => sql`true` }));
// This control plane serves us-east; a copy into any other region is not ours to warm.
const realCpRegion = await import('./cpRegion');
mock.module('./cpRegion', () => ({ ...realCpRegion, PT_REGION: 'us-east' }));
mock.module('./crossRegionProxy', () => ({ servedHere: (region: string) => region === 'us-east' }));

const { prewarmTemplates, requestTemplateMaterialization, prewarmAfterResidency } = await import('./templatePrewarm');

const MISSING_ROW = {
  host_id: 'host_fast',
  template_id: 'tpl_exact',
  rootfs_path: '/var/platinum/data/templates/org_owner__kortix-exact/rootfs.ext4',
  manifest_s3_key: 'templates/tpl_exact/manifest.json',
  manifest_s3_bucket: 'platinum-eu',
  total_size_bytes: '21474836480',
  dir: 'org_owner__kortix-exact',
  has_rootfs: false,
  host_inflight: false,
  s3_configured: true,
};

const request = () => requestTemplateMaterialization(
  'tpl_exact',
  {},
  async (commandId: string, timeoutMs: number, pollMs?: number) => {
    state.events.push('wait');
    expect(commandId).toBe(state.waitCommandId);
    expect(timeoutMs).toBe(15_000);
    expect(pollMs).toBe(500);
    return state.waitResult;
  },
);

beforeEach(() => {
  state.rows = [];
  state.events.length = 0;
  state.commands.length = 0;
  state.wakes.length = 0;
  state.queries.length = 0;
  state.waitCommandId = 'cmd_materialize';
  state.waitResult = { status: 'done', errorMessage: null };
  state.recurringRows = [];
  state.recheckRows = [{ skip: false }];
  state.activeRows = [];
});

test('queues one exact materialization atomically and wakes only after commit', async () => {
  state.rows = [{ ...MISSING_ROW }];

  const result = await request();

  expect(result).toEqual({
    status: 'ready',
    queued: 1,
    hostId: 'host_fast',
    commandId: 'cmd_materialize',
  });
  expect(state.commands).toHaveLength(1);
  expect(state.commands[0]).toEqual({
    args: {
      hostId: 'host_fast',
      sandboxId: null,
      op: 'template.materialize',
      payload: {
        templateId: 'tpl_exact',
        manifestS3Key: 'templates/tpl_exact/manifest.json',
        manifestS3Bucket: 'platinum-eu',
        rootfsPath: MISSING_ROW.rootfs_path,
        totalSizeBytes: 21474836480,
      },
    },
    tx,
  });
  expect(state.events).toEqual([
    'tx-start', 'lock', 'retire', 'active', 'select', 'enqueue', 'tx-commit', 'wake', 'wait',
  ]);
  expect(state.wakes).toEqual(['host_fast']);
  expect(state.queries[0]).toContain('pg_advisory_xact_lock');
});

test('an existing rootfs is ready and enqueues no command', async () => {
  state.rows = [{ ...MISSING_ROW, has_rootfs: true }];

  expect(await request()).toEqual({
    status: 'ready', queued: 0, hostId: 'host_fast',
  });
  expect(state.commands).toHaveLength(0);
  expect(state.wakes).toHaveLength(0);
});

test('an exact in-flight command makes repeated requests idempotent', async () => {
  state.activeRows = [{ command_id: 'cmd_existing', host_id: 'host_now_saturated' }];
  state.waitCommandId = 'cmd_existing';
  state.waitResult = null;

  expect(await request()).toEqual({
    status: 'in_progress',
    queued: 0,
    hostId: 'host_now_saturated',
    commandId: 'cmd_existing',
  });
  expect(state.commands).toHaveLength(0);
  expect(state.events).toEqual(['tx-start', 'lock', 'retire', 'active', 'tx-commit']);
  const activeQuery = state.queries.find((query) => query.includes('command_id')) ?? '';
  expect(activeQuery).toContain("status\" IN ('pending', 'running', 'in_progress')");
});

test('a bounded wait timeout leaves a newly queued command in progress', async () => {
  state.rows = [{ ...MISSING_ROW }];
  state.waitResult = null;

  expect(await request()).toEqual({
    status: 'in_progress',
    queued: 1,
    hostId: 'host_fast',
    commandId: 'cmd_materialize',
  });
});

test('a terminal host failure is returned with its exact error', async () => {
  state.rows = [{ ...MISSING_ROW }];
  state.waitResult = { status: 'failed', errorMessage: 'S3 read denied' };

  expect(await request()).toEqual({
    status: 'failed',
    queued: 1,
    hostId: 'host_fast',
    commandId: 'cmd_materialize',
    error: 'S3 read denied',
  });
});

test('a busy or absent fleet reports unavailable instead of silently accepting nothing', async () => {
  state.rows = [{ ...MISSING_ROW, host_inflight: true }];
  expect(await request()).toEqual({ status: 'unavailable', queued: 0 });

  state.rows = [];
  expect(await request()).toEqual({ status: 'unavailable', queued: 0 });
  expect(state.commands).toHaveLength(0);
});

test('the exact selector trusts only a recent exact-generation marker and keeps host gates', async () => {
  state.rows = [{ ...MISSING_ROW, has_rootfs: true }];
  await request();

  const query = state.queries.find((text) => text.includes('ready_hosts AS MATERIALIZED')) ?? '';
  expect(query).toContain('ready_hosts AS MATERIALIZED');
  expect(query).toContain('target AS MATERIALIZED');
  expect(query).toContain("metadata->>'s3Configured'");
  expect(query).toContain('cpu_total');
  expect(query).toContain('ram_total_mb');
  expect(query).toContain('disk_total_gb');
  expect(query).toContain("recentMaterialization");
  expect(query).not.toContain('templatePresence');
  expect(query).not.toContain('jsonb_array_elements');
  expect(query).not.toContain('finished_at > NOW()');
});

test('the recurring selector still uses rootfs directory presence', async () => {
  await prewarmTemplates();

  const query = state.queries.find((text) => text.includes('hot AS MATERIALIZED')) ?? '';
  expect(query).toContain('presence AS MATERIALIZED');
  // The presence wherever the host's last presence beat put it (hostTemplatePresence.ts).
  expect(query).toContain("COALESCE(rh.metadata->'templatePresence', rh.template_presence)->'templates'");
  expect((query.match(/jsonb_array_elements/g) ?? []).length).toBe(1);
  expect(query).toContain('p.host_id = rh.id AND p.dir = hot.dir');
});

test('recurring and on-demand materialization share one advisory lock', async () => {
  state.recurringRows = [{ ...MISSING_ROW }];

  await prewarmTemplates();

  expect(state.commands).toHaveLength(1);
  expect(state.commands[0].tx).toBe(tx);
  expect(state.events).toEqual([
    'scan', 'tx-start', 'lock', 'retire', 'active', 'recheck', 'enqueue', 'tx-commit', 'wake',
  ]);
  expect(state.queries.filter((query) => query.includes('pg_advisory_xact_lock'))).toHaveLength(1);
});

test('recurring prewarm recheck skips work won during the selector race', async () => {
  state.recurringRows = [{ ...MISSING_ROW }];
  state.recheckRows = [{ skip: true }];

  await prewarmTemplates();

  expect(state.commands).toHaveLength(0);
  expect(state.wakes).toHaveLength(0);
});

test('recurring prewarm reuses an exact command already running on another host', async () => {
  state.recurringRows = [{ ...MISSING_ROW }];
  state.activeRows = [{ command_id: 'cmd_other_host', host_id: 'host_other' }];

  await prewarmTemplates();

  expect(state.commands).toHaveLength(0);
  expect(state.wakes).toHaveLength(0);
  expect(state.events).toEqual(['scan', 'tx-start', 'lock', 'retire', 'active', 'tx-commit']);
});


// ── Warm on arrival: a regional copy that just completed ────────────────────

const READY_TEMPLATE = [{ state: 'ready', default_cpu: 2, default_ram_mb: 4096, default_disk_gb: 20 }];

test('a completed copy queues exactly one materialization, without waiting on the host', async () => {
  state.recurringRows = READY_TEMPLATE;          // the template's own sizes
  state.rows = [{ ...MISSING_ROW }];             // one eligible host, rootfs absent

  const result = await prewarmAfterResidency('tpl_exact', 'us-east');

  expect(result).toEqual({ status: 'in_progress', queued: 1, hostId: 'host_fast', commandId: 'cmd_materialize' });
  expect(state.commands).toHaveLength(1);
  expect(state.commands[0].args.op).toBe('template.materialize');
  expect(state.commands[0].args.payload.templateId).toBe('tpl_exact');
  expect(state.wakes).toEqual(['host_fast']);
  expect(state.events).not.toContain('wait');    // the copy path never blocks on the host
  expect(state.events.indexOf('lock')).toBeGreaterThan(-1); // the shared exact-template lock
});

test('a host that already holds the rootfs is left alone', async () => {
  state.recurringRows = READY_TEMPLATE;
  state.rows = [{ ...MISSING_ROW, has_rootfs: true }];

  const result = await prewarmAfterResidency('tpl_exact', 'us-east');

  expect(result).toEqual({ status: 'ready', queued: 0, hostId: 'host_fast' });
  expect(state.commands).toHaveLength(0);
});

test('an exact materialization already in flight is reused, not doubled', async () => {
  state.recurringRows = READY_TEMPLATE;
  state.activeRows = [{ command_id: 'cmd_running', host_id: 'host_busy' }];
  state.rows = [{ ...MISSING_ROW }];

  const result = await prewarmAfterResidency('tpl_exact', 'us-east');

  expect(result).toEqual({ status: 'in_progress', queued: 0, hostId: 'host_busy', commandId: 'cmd_running' });
  expect(state.commands).toHaveLength(0);
});

test('host gates still apply: a busy or absent fleet queues nothing', async () => {
  state.recurringRows = READY_TEMPLATE;
  state.rows = [{ ...MISSING_ROW, host_inflight: true }];

  const result = await prewarmAfterResidency('tpl_exact', 'us-east');

  expect(result).toEqual({ status: 'unavailable', queued: 0 });
  expect(state.commands).toHaveLength(0);
  const selector = state.queries.find((q) => q.includes('ready_hosts AS MATERIALIZED')) ?? '';
  expect(selector).toContain('cpu_total');
  expect(selector).toContain('disk_total_gb');
});

test('a region this control plane does not serve is never warmed from here', async () => {
  state.recurringRows = READY_TEMPLATE;
  state.rows = [{ ...MISSING_ROW }];

  expect(await prewarmAfterResidency('tpl_exact', 'eu-west')).toBeNull();
  expect(state.queries).toHaveLength(0);         // not even the template lookup
  expect(state.commands).toHaveLength(0);
});

test('a template that is no longer ready is not warmed', async () => {
  state.recurringRows = [{ ...READY_TEMPLATE[0], state: 'deleting' }];
  state.rows = [{ ...MISSING_ROW }];

  expect(await prewarmAfterResidency('tpl_exact', 'us-east')).toBeNull();
  expect(state.events).not.toContain('tx-start');
  expect(state.commands).toHaveLength(0);
});

test('the recurring pass treats a template copied into this region as hot', async () => {
  await prewarmTemplates();
  const recurring = state.queries.find((q) => q.includes('hot AS MATERIALIZED')) ?? '';
  expect(recurring).toContain('template_regions tr');
  expect(recurring).toContain("tr.state = 'ready'");
  // and the spawn-based rule is still there, unchanged
  expect(recurring).toContain('"sandboxes"');
});
