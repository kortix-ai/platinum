// auto_resume: whether an inbound preview request may wake a stopped sandbox.
//
//  1. Behavioral — the real sandboxesRoute over a stubbed DB (the harness of
//     sandboxes.naming.test.ts): PATCH sets and clears it without touching the
//     name, create validates it, and the edge's host key is refused at /resume
//     when the owner turned it off.
//  2. Source guards — the create INSERT, the schema column and the migration.
//
// The edge half (the request is refused before any wake) is apps/edge
// previewGate.test.ts; the database half is sandboxes.auto-resume.int.test.ts.
import { test, expect, mock, beforeEach } from 'bun:test';
import { Hono } from 'hono';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

let selectQueue: any[][] = [];
let updateCalls: any[] = [];

const selectChain: any = {
  from() { return this; },
  where() { return this; },
  orderBy() { return this; },
  offset() { return this; },
  limit() { return Promise.resolve(selectQueue.shift() ?? []); },
};

mock.module('../db/client', () => {
  const db = {
    select: () => selectChain,
    // PATCH writes with .returning() (one live row, or a 404).
    update: () => ({ set: (v: any) => { updateCalls.push(v); return { where: () => ({ returning: async () => [{ expiresAt: null }] }) }; } }),
    insert: () => ({ values: async () => undefined }),
    execute: async () => [{ count: 0 }],
    transaction: async (cb: any) => cb({}),
  };
  return { db, sql: {}, url: '' };
});

const { sandboxesRoute } = await import('./sandboxes');

let currentAuth: any;
const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => { c.set('auth', currentAuth); await next(); });
app.onError((err: any, c: any) => {
  if (err?.name === 'ZodError') return c.json({ error: 'invalid request body', code: 'bad_request', issues: err.issues ?? null }, 400);
  return c.json({ error: String(err?.message ?? err), code: 'internal' }, 500);
});
app.route('/', sandboxesRoute);

const ORG = 'org_test';
const baseSbx = (over: Record<string, unknown> = {}) => ({
  id: 'sbx_1', name: null, orgId: ORG, templateId: 'tpl_1', hostId: 'host_1',
  region: 'fr-par', state: 'stopped', cpu: 1, ramMb: 512, diskGb: 2,
  internalIp: '10.0.0.2', exposedPorts: [8000], metadata: {}, deletedAt: null,
  autoResume: true, createdAt: new Date().toISOString(), ...over,
});

async function patch(body: unknown) {
  currentAuth = { role: 'org', orgId: ORG, apiKeyId: 'key_test' };
  const res = await app.request('/sbx_1', {
    method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  return { res, json: (await res.json().catch(() => null)) as any };
}

beforeEach(() => { selectQueue = []; updateCalls = []; });

// ── PATCH /:id ──────────────────────────────────────────────────────────────

test('PATCH auto_resume=false persists it and returns it', async () => {
  selectQueue = [[baseSbx()]];
  const { res, json } = await patch({ auto_resume: false });
  expect(res.status).toBe(200);
  expect(json.autoResume).toBe(false);
  expect(updateCalls).toEqual([{ autoResume: false }]);
});

test('PATCH auto_resume alone leaves the name alone (an absent name is not a clear)', async () => {
  selectQueue = [[baseSbx({ name: 'keep-me' })]];
  const { json } = await patch({ auto_resume: false });
  expect(json.name).toBe('keep-me');
  expect(updateCalls).toEqual([{ autoResume: false }]);
});

test('PATCH can turn it back on', async () => {
  selectQueue = [[baseSbx({ autoResume: false })]];
  const { json } = await patch({ auto_resume: true });
  expect(json.autoResume).toBe(true);
  expect(updateCalls).toEqual([{ autoResume: true }]);
});

test('PATCH with the value it already has is a no-op: 200, no write', async () => {
  selectQueue = [[baseSbx({ autoResume: false })]];
  const { res } = await patch({ auto_resume: false });
  expect(res.status).toBe(200);
  expect(updateCalls.length).toBe(0);
});

test('PATCH name and auto_resume together writes both in one update', async () => {
  selectQueue = [[baseSbx()], /* name dupe-check */ []];
  const { json } = await patch({ name: 'box', auto_resume: false });
  expect(json.name).toBe('box');
  expect(json.autoResume).toBe(false);
  expect(updateCalls).toEqual([{ name: 'box', autoResume: false }]);
});

test('PATCH auto_resume that is not a boolean → 400 invalid_auto_resume, no write', async () => {
  for (const v of ['false', 0, null]) {
    selectQueue = [[baseSbx()]];
    const { res, json } = await patch({ auto_resume: v });
    expect(res.status, JSON.stringify(v)).toBe(400);
    expect(json.code).toBe('invalid_auto_resume');
  }
  expect(updateCalls.length).toBe(0);
});

// A body naming neither field used to clear the name: prod 2026-11-16, a
// PATCH {"metadata":…} answered 200 with name null and the label was gone.
test('a body naming neither field leaves the name alone: 200, the row unchanged, no write', async () => {
  for (const body of [{}, { metadata: { team: 'a' } }, { auto_resume_typo: false }]) {
    selectQueue = [[baseSbx({ name: 'keep-me' })]];
    const { res, json } = await patch(body);
    expect(res.status, JSON.stringify(body)).toBe(200);
    expect(json.name, JSON.stringify(body)).toBe('keep-me');
  }
  expect(updateCalls).toEqual([]);
});

test('an explicit null name still clears it', async () => {
  selectQueue = [[baseSbx({ name: 'old' })]];
  const { json } = await patch({ name: null });
  expect(json.name).toBe(null);
  expect(updateCalls).toEqual([{ name: null }]);
});

test('PATCH with a body that is not an object → 400', async () => {
  selectQueue = [[baseSbx()]];
  const { res } = await patch([true]);
  expect(res.status).toBe(400);
  expect(updateCalls.length).toBe(0);
});

// ── POST /:id/resume from the edge ──────────────────────────────────────────

test("the edge's host key may NOT wake a sandbox whose owner turned auto_resume off — 403, nothing written", async () => {
  currentAuth = { role: 'host', hostId: 'host_1', apiKeyId: 'key_host', orgId: 'org_admin', scopes: ['host:*'] };
  selectQueue = [[baseSbx({ autoResume: false })]];
  const res = await app.request('/sbx_1/resume', { method: 'POST', headers: { 'content-type': 'application/json' } });
  expect(res.status).toBe(403);
  const json: any = await res.json();
  expect(json.code).toBe('auto_resume_disabled');
  expect(updateCalls.length).toBe(0);
});

test('403 is one of the statuses the edge treats as a definitive refusal', () => {
  // A status outside REFUSED would make the edge poll for 30 s for a start
  // that never comes, holding the request open the whole time.
  const edge = readFileSync(join(import.meta.dir, '../../../edge/src/autoResume.ts'), 'utf8');
  expect(/REFUSED = \[[^\]]*\b403\b/.test(edge)).toBe(true);
});

// ── POST / create ───────────────────────────────────────────────────────────

test('create with a non-boolean auto_resume → 400 (zod) before any DB work', async () => {
  currentAuth = { role: 'admin', orgId: ORG, apiKeyId: 'key_test' };
  const res = await app.request('/', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ template: 'pt-base', auto_resume: 'no' }),
  });
  expect(res.status).toBe(400);
});

const SBX = readFileSync(join(import.meta.dir, 'sandboxes.ts'), 'utf8');
const SCHEMA = readFileSync(join(import.meta.dir, '../db/schema.ts'), 'utf8');
const MIGRATION = readFileSync(join(import.meta.dir, '../../drizzle/migrations/0117_sandbox_auto_resume.sql'), 'utf8');

test('create INSERT carries auto_resume, defaulting to true', () => {
  expect(/autoResume:\s*body\.auto_resume \?\? true/.test(SBX)).toBe(true);
});

test('schema and migration agree: NOT NULL DEFAULT true, so every existing sandbox keeps today\'s behavior', () => {
  expect(SCHEMA).toContain("autoResume:        boolean('auto_resume').notNull().default(true)");
  expect(MIGRATION).toContain('ADD COLUMN IF NOT EXISTS "auto_resume" boolean DEFAULT true NOT NULL');
});
