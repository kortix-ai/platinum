// The dashboard's sandbox list polls fast only while a row on the page is
// between states. Every poll re-reads up to `limit` full sandbox rows from the
// production database (~2.9 KB each), which PlanetScale bills as egress, and a
// dashboard left open on a settled page polled every 4 s for nothing.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const src = readFileSync(new URL('../app/dashboard/page.tsx', import.meta.url), 'utf8');
const start = src.indexOf('function Sandboxes(');
const sandboxes = src.slice(start, src.indexOf('const onSpawnCreated', start));

test('the list poll interval follows whether any row is in motion', () => {
  assert.ok(sandboxes.includes('usePolling(refresh, listPollMs, [refresh, listPollMs])'));
  assert.ok(!sandboxes.includes('usePolling(refresh, 4000, [refresh])'));
  assert.match(sandboxes, /SETTLED_SANDBOX_STATES\.has\(s\?\.state\)\) \? 4000 : 15000/);
});

test('the settled states are the resting ones; a transition keeps the fast poll', () => {
  const m = src.match(/const SETTLED_SANDBOX_STATES = new Set\(\[([^\]]*)\]\)/);
  assert.ok(m);
  const settled = new Set(m[1].split(',').map((x) => x.trim().replace(/^'|'$/g, '')));
  for (const s of ['running', 'stopped', 'archived', 'failed', 'failed-start']) assert.ok(settled.has(s), s);
  for (const s of ['provisioning', 'starting', 'stopping', 'archiving', 'unarchiving', 'restoring']) assert.ok(!settled.has(s), s);
});
