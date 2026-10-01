import { expect, test } from 'bun:test';
import { readFileSync, existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';

// Each test here spawns `node scripts/sync-docs.mjs`. bun's default test timeout
// is 5s with no margin for a cold node start on a loaded CI runner: the sync
// takes ~0.2s locally, and the blocking suite still saw 5003ms and went red on
// work that had not failed. Give the spawn room.
const SYNC_TIMEOUT_MS = 60_000;
const root = new URL('../', import.meta.url);
test('internal billing limitations stay outside published docs and the LLM corpus', () => {
  const sync = spawnSync('node', ['scripts/sync-docs.mjs'], { cwd: root, encoding: 'utf8' });
  expect(sync.status).toBe(0);
  expect(existsSync(new URL('content/docs/billing-request-meter-internal.md', root))).toBe(false);
  const meta = readFileSync(new URL('../../docs/meta.json', root), 'utf8');
  expect(meta).not.toContain('billing-request-meter-internal');
  // API raw documents use the same public allowlist. Fumadocs and LLM routes
  // use the synced source, so the exclusion also removes discovery/search.
  const api = readFileSync(new URL('../api/src/server.ts', root), 'utf8');
  expect(api).toContain('if (!allowed.has(slug)) return c.notFound()');
}, SYNC_TIMEOUT_MS);
