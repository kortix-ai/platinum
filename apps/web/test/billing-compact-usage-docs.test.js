import { expect, test } from 'bun:test';
import { readFileSync, existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';

// Each test here spawns `node scripts/sync-docs.mjs`. bun's default test timeout
// is 5s with no margin for a cold node start on a loaded CI runner: the sync
// takes ~0.2s locally, and the blocking suite still saw 5003ms and went red on
// work that had not failed. Give the spawn room.
const SYNC_TIMEOUT_MS = 60_000;
const root = new URL('../', import.meta.url);

// Same contract as billing-accounting-docs.test.js. The compact-usage notes name
// a pre-existing under-bill, a refused mode, the precise blocker that keeps it
// refused, and the rollback boundary. None of that belongs on the public site,
// in its search index, in /llms*.txt, or in the Ask-AI corpus. The sync is RUN
// rather than reasoned about — an exclude list that is merely present has been
// wrong before.
test('internal compact-usage notes stay outside published docs and the LLM corpus', () => {
  const sync = spawnSync('node', ['scripts/sync-docs.mjs'], { cwd: root, encoding: 'utf8' });
  expect(sync.status).toBe(0);
  expect(existsSync(new URL('content/docs/billing-compact-usage-internal.md', root))).toBe(false);
  const meta = readFileSync(new URL('../../docs/meta.json', root), 'utf8');
  expect(meta).not.toContain('billing-compact-usage-internal');
  // The exclusion has to be declared, not incidental: a file the sync happens
  // not to have copied yet would pass the check above on its own.
  const exclude = readFileSync(new URL('docs-site-exclude.txt', root), 'utf8');
  expect(exclude).toContain('billing-compact-usage-internal.md');
}, SYNC_TIMEOUT_MS);

// The document must not leak operational detail into a repo that also ships to
// customers: no hosts, no keys, no local paths, no connection strings.
test('the internal compact-usage notes carry no infrastructure identifiers or secrets', () => {
  const doc = readFileSync(new URL('../../docs/billing-compact-usage-internal.md', root), 'utf8');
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

// The limitations section is the reason this file exists. A future edit that
// quietly drops one of these should fail rather than ship a document that reads
// as though the work is finished.
test('the internal notes still name the blockers that keep accumulators refused', () => {
  const doc = readFileSync(new URL('../../docs/billing-compact-usage-internal.md', root), 'utf8');
  for (const claim of [
    // Fleet readiness is now MEASURED rather than assumed, but the measurement
    // only sees processes that actually settled — an old, idle one is invisible
    // to it. That caveat is the whole reason the operator sequence still says
    // "finish the rollout, drain, then check", and dropping it would make the
    // notes read as though the transition were proven safe.
    'evidence, not proof',
    // The 24h deploy-window wait is GONE, replaced by conditions the database
    // enforces. The pin moved with it rather than being dropped: what the notes
    // must not lose is the reason removing it was safe -- that a refused
    // settlement retains the money instead of losing it. Pinning the dead check
    // would have forced the prose to keep describing a gate that no longer runs.
    'The 24h deploy-window wait is gone.',
    'debits no wallet,',
    'No historical backfill',
    'does not claim constant storage',
    // A single settlement straddling the boundary is legitimate and isolated;
    // more than one is the defect. Losing this sentence loses the invariant.
    'settle_count > 1',
  ]) {
    expect(doc, `the notes must keep stating: ${claim}`).toContain(claim);
  }
}, SYNC_TIMEOUT_MS);
