// The dashboard's sandbox list polls fast only while a row on the page is
// between states. Every poll re-reads up to `limit` full sandbox rows from the
// production database (~2.9 KB each), which PlanetScale bills as egress, and a
// dashboard left open on a settled page polled every 4 s for nothing.
import { test, expect } from 'bun:test';
import { readFileSync } from 'node:fs';

const src = readFileSync(new URL('../app/dashboard/page.tsx', import.meta.url), 'utf8');
const sandboxes = src.slice(src.indexOf('function Sandboxes('), src.indexOf('const onSpawnCreated', src.indexOf('function Sandboxes(')));

test('the list poll interval follows whether any row is in motion', () => {
  expect(sandboxes).toContain('usePolling(refresh, listPollMs, [refresh, listPollMs])');
  expect(sandboxes).not.toContain('usePolling(refresh, 4000, [refresh])');
  expect(sandboxes).toMatch(/SETTLED_SANDBOX_STATES\.has\(s\?\.state\)\) \? 4000 : 15000/);
});

test('the settled states are the resting ones; a transition keeps the fast poll', () => {
  const m = src.match(/const SETTLED_SANDBOX_STATES = new Set\(\[([^\]]*)\]\)/);
  expect(m).not.toBeNull();
  const settled = new Set(m![1].split(',').map((x) => x.trim().replace(/^'|'$/g, '')));
  for (const s of ['running', 'stopped', 'archived', 'failed', 'failed-start']) expect(settled.has(s)).toBe(true);
  for (const s of ['provisioning', 'starting', 'stopping', 'archiving', 'unarchiving', 'restoring']) expect(settled.has(s)).toBe(false);
});
