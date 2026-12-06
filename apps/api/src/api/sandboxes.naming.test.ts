// Tests for the optional sandbox display-name feature (2026-06-15).
//
// Two layers:
//  1. Behavioral — mount the real sandboxesRoute over a stubbed DB and exercise
//     PATCH /:id (rename) end-to-end: validation, clear, no-op, 404, the
//     per-org uniqueness 409, and the 23505 unique-index backstop. Plus the
//     create-path zod 400 for a malformed name.
//  2. Source guards — cheap invariants on the create handler + schema +
//     migration so the name column can't silently lose its wiring.

import { test, expect, mock, beforeEach } from 'bun:test';
import { Hono } from 'hono';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

// ── programmable DB stub (no Postgres) ──────────────────────────────────────
// selectQueue feeds successive `.limit()` resolutions: loadSbx pulls the first,
// the dupe-check pulls the second. updateCalls captures rename writes; set
// updateThrow to simulate the partial-unique-index 23505 collision.
let selectQueue: any[][] = [];
let updateCalls: any[] = [];
let updateThrow: any = null;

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
    update: () => ({ set: (v: any) => { updateCalls.push(v); return { where: () => ({ returning: async () => { if (updateThrow) throw updateThrow; return [{ expiresAt: null }]; } }) }; } }),
    insert: () => ({ values: async () => undefined }),
    execute: async () => [{ count: 0 }],
    transaction: async (cb: any) => cb({}),
  };
  return { db, sql: {}, url: '' };
});

const { sandboxesRoute } = await import('./sandboxes');

// Heads-up for future edits: creates are now admitted through a per-ORG spawn
// bucket as well as the per-IP one (limits.spawn_org_*, default burst 100).
// A test that loops many creates against this single stubbed org will start
// getting 429s once it passes that burst.

// Mount under a parent that injects auth + mirrors server.ts's ZodError→400.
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
  region: 'fr-par', state: 'running', cpu: 1, ramMb: 512, diskGb: 2,
  internalIp: '10.0.0.2', exposedPorts: [], metadata: {}, deletedAt: null,
  createdAt: new Date().toISOString(), ...over,
});

async function patch(id: string, body: unknown, role: 'admin' | 'org' = 'org') {
  currentAuth = { role, orgId: ORG, apiKeyId: 'key_test' };
  const res = await app.request(`/${id}`, {
    method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  return { res, json: (await res.json().catch(() => null)) as any };
}

beforeEach(() => { selectQueue = []; updateCalls = []; updateThrow = null; });

// ── PATCH /:id rename ───────────────────────────────────────────────────────

test('rename to a fresh name → 200, persists the name', async () => {
  selectQueue = [[baseSbx()], /* dupe-check */ []];
  const { res, json } = await patch('sbx_1', { name: 'my-box' });
  expect(res.status).toBe(200);
  expect(json.name).toBe('my-box');
  expect(updateCalls).toEqual([{ name: 'my-box' }]);
});

test('rename trims surrounding whitespace before storing', async () => {
  selectQueue = [[baseSbx()], []];
  const { json } = await patch('sbx_1', { name: '  spaced  ' });
  expect(json.name).toBe('spaced');
  expect(updateCalls[0].name).toBe('spaced');
});

test('rename to a name already used by another active sandbox → 409 name_taken', async () => {
  selectQueue = [[baseSbx()], /* dupe-check finds a row */ [{ id: 'sbx_other' }]];
  const { res, json } = await patch('sbx_1', { name: 'taken' });
  expect(res.status).toBe(409);
  expect(json.code).toBe('name_taken');
  expect(updateCalls.length).toBe(0); // never writes on a pre-check hit
});

test('rename race: unique-index 23505 is surfaced as 409, not 500', async () => {
  selectQueue = [[baseSbx()], /* pre-check clear */ []];
  updateThrow = { code: '23505', constraint_name: 'sandboxes_org_name_uniq' };
  const { res, json } = await patch('sbx_1', { name: 'racy' });
  expect(res.status).toBe(409);
  expect(json.code).toBe('name_taken');
});

test('blank name clears the label (stores null)', async () => {
  selectQueue = [[baseSbx({ name: 'old' })]]; // no dupe-check for a clear
  const { res, json } = await patch('sbx_1', { name: '   ' });
  expect(res.status).toBe(200);
  expect(json.name).toBe(null);
  expect(updateCalls).toEqual([{ name: null }]);
});

test('explicit null clears the label', async () => {
  selectQueue = [[baseSbx({ name: 'old' })]];
  const { json } = await patch('sbx_1', { name: null });
  expect(json.name).toBe(null);
  expect(updateCalls).toEqual([{ name: null }]);
});

test('no-op rename (same name) → 200 and skips the write', async () => {
  selectQueue = [[baseSbx({ name: 'same' })]];
  const { res, json } = await patch('sbx_1', { name: 'same' });
  expect(res.status).toBe(200);
  expect(json.name).toBe('same');
  expect(updateCalls.length).toBe(0);
});

test('invalid name (illegal chars) → 400, no write', async () => {
  selectQueue = [[baseSbx()]];
  const { res } = await patch('sbx_1', { name: 'bad/name!' });
  expect(res.status).toBe(400);
  expect(updateCalls.length).toBe(0);
});

test('over-long name (>63) → 400', async () => {
  selectQueue = [[baseSbx()]];
  const { res } = await patch('sbx_1', { name: 'a'.repeat(64) });
  expect(res.status).toBe(400);
});

test('rename of a non-existent / other-org sandbox → 404', async () => {
  selectQueue = [[]]; // loadSbx finds nothing (orgScope filters it out)
  const { res } = await patch('sbx_missing', { name: 'whatever' });
  expect(res.status).toBe(404);
  expect(updateCalls.length).toBe(0);
});

test('rename of a soft-deleted sandbox → 404', async () => {
  selectQueue = [[baseSbx({ deletedAt: new Date().toISOString() })]];
  const { res } = await patch('sbx_1', { name: 'whatever' });
  expect(res.status).toBe(404);
});

// ── POST / create — name validation reaches the zod 400 before any DB work ──

test('create with a malformed name → 400 (zod), as admin (skips rate-limit/DB)', async () => {
  currentAuth = { role: 'admin', orgId: ORG, apiKeyId: 'key_test' };
  const res = await app.request('/', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ template: 'pt-base', name: 'has spaces ok but slash/no' }),
  });
  expect(res.status).toBe(400);
});

// ── source guards: create-path wiring + schema + migration ──────────────────

const SBX = readFileSync(join(import.meta.dir, 'sandboxes.ts'), 'utf8');
const SCHEMA = readFileSync(join(import.meta.dir, '../db/schema.ts'), 'utf8');
const MIGRATION = readFileSync(join(import.meta.dir, '../../drizzle/migrations/0004_sandbox_name.sql'), 'utf8');

test('CreateBody accepts an optional name', () => {
  // The name field + its preprocess (blank → undefined) must be on CreateBody.
  expect(/name:\s*z\.preprocess\(/.test(SBX)).toBe(true);
});

test('create pre-checks name uniqueness and can fail with name_taken', () => {
  expect(SBX.includes("kind: 'name_taken'")).toBe(true);
  // The 409 is surfaced post-tx.
  expect(SBX.includes("code: 'name_taken'")).toBe(true);
});

test('create INSERT carries the name through', () => {
  expect(/name:\s*body\.name\s*\?\?\s*null/.test(SBX)).toBe(true);
});

test('create has a 23505 backstop for the admin (no-advisory-lock) race', () => {
  expect(SBX.includes('isUniqueViolation(e)')).toBe(true);
  expect(SBX.includes('org_name')).toBe(true);
});

test('schema declares the partial per-org unique index on (org_id, name)', () => {
  expect(SCHEMA.includes("uniqueIndex('sandboxes_org_name_uniq')")).toBe(true);
  // Partial on the live working set so a name frees up when its sandbox dies.
  // (Drizzle interpolates the column via ${t.deletedAt}, not the raw name.)
  expect(/sandboxes_org_name_uniq[\s\S]{0,220}deletedAt\} is null/.test(SCHEMA)).toBe(true);
});

test('migration adds the column + the partial unique index (idempotent)', () => {
  expect(/ADD COLUMN IF NOT EXISTS "name"/.test(MIGRATION)).toBe(true);
  expect(/CREATE UNIQUE INDEX IF NOT EXISTS "sandboxes_org_name_uniq"/.test(MIGRATION)).toBe(true);
  expect(/where[\s\S]*deleted_at[\s\S]*is null/i.test(MIGRATION)).toBe(true);
});
