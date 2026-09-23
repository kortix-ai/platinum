import { expect, test } from 'bun:test';
import { readFileSync, existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';

// Each test here spawns `node scripts/sync-docs.mjs`. bun's default test timeout
// is 5s with no margin for a cold node start on a loaded CI runner: the sync
// takes ~0.2s locally, and the blocking suite still saw 5003ms and went red on
// work that had not failed. Give the spawn room.
const SYNC_TIMEOUT_MS = 60_000;
const root = new URL('../', import.meta.url);

// Same contract as the other internal billing notes: the rollout runbook names
// the point of no return, the conditions that block a rollout and the failure
// modes an operator diagnoses from. None of that belongs on the public site, in
// its search index, in /llms*.txt or in the Ask-AI corpus. The sync is RUN
// rather than reasoned about.
test('the rollout runbook stays outside published docs and the LLM corpus', () => {
  const sync = spawnSync('node', ['scripts/sync-docs.mjs'], { cwd: root, encoding: 'utf8' });
  expect(sync.status).toBe(0);
  expect(existsSync(new URL('content/docs/billing-rollout-internal.md', root))).toBe(false);
  const meta = readFileSync(new URL('../../docs/meta.json', root), 'utf8');
  expect(meta).not.toContain('billing-rollout-internal');
  const exclude = readFileSync(new URL('docs-site-exclude.txt', root), 'utf8');
  expect(exclude).toContain('billing-rollout-internal.md');
}, SYNC_TIMEOUT_MS);

test('the runbook carries no infrastructure identifiers or secrets', () => {
  const doc = readFileSync(new URL('../../docs/billing-rollout-internal.md', root), 'utf8');
  for (const pattern of [
    /\b\d{1,3}(\.\d{1,3}){3}\b/, /sk_(live|test)_/, /whsec_/,
    /postgres(ql)?:\/\//, /\/Users\/|\/home\/[a-z]/, /ssh -i|id_ed25519/,
  ]) {
    expect(pattern.test(doc), `the runbook must not contain ${pattern}`).toBe(false);
  }
}, SYNC_TIMEOUT_MS);

// The stages exist to be gated. A future edit that drops the irreversibility
// warning, or the statement that fleet readiness is evidence rather than proof,
// would turn this from a runbook into an encouragement.
test('the runbook keeps the statements that make it safe to follow', () => {
  const doc = readFileSync(new URL('../../docs/billing-rollout-internal.md', root), 'utf8');
  for (const claim of [
    'POINT OF NO RETURN',
    'evidence, not proof',
    'db:migrate` does not run it',
    'Deleting rows does not return filesystem space',
    'It does not perform one',
  ]) {
    expect(doc, `the runbook must keep stating: ${claim}`).toContain(claim);
  }
}, SYNC_TIMEOUT_MS);
