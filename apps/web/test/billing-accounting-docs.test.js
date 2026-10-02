import { expect, test } from 'bun:test';
import { readFileSync, existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';

// Each test here spawns `node scripts/sync-docs.mjs`. bun's default test timeout
// is 5s with no margin for a cold node start on a loaded CI runner: the sync
// takes ~0.2s locally, and the blocking suite still saw 5003ms and went red on
// work that had not failed. Give the spawn room.
const SYNC_TIMEOUT_MS = 60_000;
const root = new URL('../', import.meta.url);

// Same contract as request-meter-docs.test.js, for the accounting notes: the
// internal document names measured limitations, refused modes and what is still
// owed. None of that belongs on the public site, in its search index, in
// /llms*.txt, or in the Ask-AI corpus. The sync is RUN rather than reasoned
// about — an exclude list that is merely present has been wrong before.
test('internal billing accounting notes stay outside published docs and the LLM corpus', () => {
  const sync = spawnSync('node', ['scripts/sync-docs.mjs'], { cwd: root, encoding: 'utf8' });
  expect(sync.status).toBe(0);
  expect(existsSync(new URL('content/docs/billing-accounting-internal.md', root))).toBe(false);
  const meta = readFileSync(new URL('../../docs/meta.json', root), 'utf8');
  expect(meta).not.toContain('billing-accounting-internal');
  // The exclusion has to be declared, not incidental: a file the sync happens
  // not to have copied yet would pass the check above on its own.
  const exclude = readFileSync(new URL('docs-site-exclude.txt', root), 'utf8');
  expect(exclude).toContain('billing-accounting-internal.md');
  // Raw document serving uses the same public allowlist, so the exclusion also
  // removes discovery and search.
  const api = readFileSync(new URL('../api/src/server.ts', root), 'utf8');
  expect(api).toContain('if (!allowed.has(slug)) return c.notFound()');
}, SYNC_TIMEOUT_MS);

// The document must not leak operational detail into a repo that also ships to
// customers: no hosts, no keys, no local paths, no connection strings.
test('the internal notes carry no infrastructure identifiers or secrets', () => {
  const doc = readFileSync(new URL('../../docs/billing-accounting-internal.md', root), 'utf8');
  for (const pattern of [
    /\b\d{1,3}(\.\d{1,3}){3}\b/,          // an IP address
    /sk_(live|test)_/,                     // a Stripe key
    /whsec_/,                              // a webhook secret
    /postgres(ql)?:\/\//,                  // a connection string
    /\/Users\/|\/home\/[a-z]/,             // a local path
    /ssh -i|id_ed25519/,                   // access instructions
  ]) {
    expect(pattern.test(doc), `internal notes must not contain ${pattern}`).toBe(false);
  }
}, SYNC_TIMEOUT_MS);
