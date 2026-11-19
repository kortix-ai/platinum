import { beforeEach, expect, mock, test } from 'bun:test';
import { PgDialect } from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';

// THE PREWARM SELECTOR DOES NOT RUN ON THE REQUEST POOL.
//
// A slow statement on a request connection holds up every user statement
// postgres.js queues behind it: prod 2026-11-06 08:53:54, one run of this
// selector reached 5.7 s, six request statements waited for the 5 s hedge and
// two GET /v1/sandboxes/:id took over 5 s (templatePrewarmReadDb.ts).
const dialect = new PgDialect();
const render = (query: any): string => {
  try { return dialect.sqlToQuery(query).sql; }
  catch { return ''; }
};

const onRequestPool: string[] = [];
const onReadClient: string[] = [];
const clients: Array<{ max: number; name: string }> = [];
let selectorRows: any[] = [];

const MISSING_ROW = {
  host_id: 'host_fast',
  template_id: 'tpl_exact',
  rootfs_path: '/var/platinum/data/templates/org_owner__kortix-exact/rootfs.ext4',
  manifest_s3_key: 'templates/tpl_exact/manifest.json',
  manifest_s3_bucket: 'platinum-eu',
  total_size_bytes: '21474836480',
  dir: 'org_owner__kortix-exact',
};

mock.module('./db/client', () => ({
  url: 'postgres://prewarm-read-pool-test',
  db: {
    execute: async (query: any) => { onRequestPool.push(render(query)); return []; },
    transaction: async (fn: (tx: any) => Promise<any>) => fn({
      execute: async (query: any) => {
        const text = render(query);
        onRequestPool.push(text);
        return text.includes('AS skip') ? [{ skip: true }] : [];
      },
    }),
  },
  makeClient: (_url: string, max: number, name: string) => {
    clients.push({ max, name });
    return { db: { execute: async (query: any) => { onReadClient.push(render(query)); return selectorRows; } } };
  },
}));
mock.module('./hostCommandPolicy', () => ({ enqueueHostCommand: async () => 'cmd_prewarm' }));
mock.module('./commandWake', () => ({ wakeHost: () => {}, waitingHostIds: () => [] }));
mock.module('./regionSql', () => ({ regionScope: () => sql`true` }));

const { prewarmTemplates } = await import('./templatePrewarm');

beforeEach(() => {
  onRequestPool.length = 0;
  onReadClient.length = 0;
  selectorRows = [];
});

test('the pass selects on its own one-connection client; nothing of the selector reaches the request pool', async () => {
  await prewarmTemplates();

  expect(onReadClient.filter((q) => q.includes('ready_hosts AS MATERIALIZED'))).toHaveLength(1);
  expect(onRequestPool.filter((q) => q.includes('ready_hosts AS MATERIALIZED'))).toHaveLength(0);
  expect(clients).toHaveLength(1);
  expect(clients[0].max).toBe(1);
  expect(clients[0].name).toMatch(/^platinum-cp-prewarm-\d+$/);
});

test('the enqueue stays on the request pool: its re-check under the template lock sees the row it locks', async () => {
  selectorRows = [MISSING_ROW];

  await prewarmTemplates();

  expect(onRequestPool.some((q) => q.includes('pg_advisory_xact_lock'))).toBe(true);
  expect(onReadClient.some((q) => q.includes('pg_advisory_xact_lock'))).toBe(false);
});
