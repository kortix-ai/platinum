// The claim page's steps (app/[code]/claim-state.ts). On 2026-11-07 a guest who
// had already claimed came back to the page, saw the Claim button again and got
// a 409. The page now reads claim-status first and says "Already claimed."
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { alreadyClaimed, readClaimStatus, signedInStep, type ClaimStatus } from '../app/[code]/claim-state';

const now = Date.parse('2026-11-08T12:00:00Z');
const NOT: ClaimStatus = { claimed: false, on_this_org: false, expires_at: null, expired: false };
const HERE: ClaimStatus = { claimed: true, on_this_org: true, expires_at: '2026-11-14T12:00:00.000Z', expired: false };
const client = readFileSync(resolve(import.meta.dirname, '../app/[code]/claim-client.tsx'), 'utf8');

test('not claimed: the Claim button', () => {
  assert.deepEqual(signedInStep('a@b.co', true, NOT, now), { kind: 'ready', email: 'a@b.co' });
});

test('claimed on this workspace: "Already claimed." with no button, and when the credit ends', () => {
  const s = signedInStep('a@b.co', true, HERE, now);
  assert.equal(s.kind, 'refused');
  assert.equal(s.kind === 'refused' && s.title, 'Already claimed.');
  assert.equal(s.kind === 'refused' && s.useBy, HERE.expires_at);
});

test('claimed elsewhere, expired, taken back, or never ending: "Already claimed." with no end date', () => {
  for (const st of [
    { ...HERE, on_this_org: false },
    { ...HERE, expires_at: '2026-11-08T11:59:00.000Z' },
    { ...HERE, expired: true },
    { ...HERE, expires_at: null },
  ]) {
    assert.deepEqual(signedInStep('a@b.co', true, st, now), alreadyClaimed(null), JSON.stringify(st));
  }
});

test('the same answer before the click and after a 409', () => {
  const before = signedInStep('a@b.co', true, { ...HERE, on_this_org: false }, now);
  assert.deepEqual(before, alreadyClaimed());
  assert.match(client, /code === 'already_claimed'\) return setStep\(alreadyClaimed\(\)\)/);
});

test('unverified: the verify step, never a claim read', () => {
  assert.deepEqual(signedInStep('a@b.co', false, HERE, now), { kind: 'unverified', email: 'a@b.co' });
  assert.match(client, /verified \? await readClaimStatus\(promo\.code\) : null/);
});

test('a failed read falls back to the button; the server still refuses a repeat', async () => {
  assert.deepEqual(signedInStep('a@b.co', true, null, now), { kind: 'ready', email: 'a@b.co' });
  const real = globalThis.fetch;
  const seen: string[] = [];
  try {
    for (const reply of [
      () => new Response('{"code":"not_found"}', { status: 404 }),
      () => new Response('not json', { status: 200 }),
      () => new Response('{"ok":true}', { status: 200 }),
      () => { throw new TypeError('network down'); },
    ]) {
      globalThis.fetch = (async (url: string, init: RequestInit) => {
        seen.push(`${url} ${init.credentials} ${init.cache}`);
        return reply();
      }) as any;
      assert.equal(await readClaimStatus('G4J42'), null);
    }
    globalThis.fetch = (async () => new Response(JSON.stringify(HERE), { status: 200 })) as any;
    assert.deepEqual(await readClaimStatus('G4J42'), HERE);
  } finally {
    globalThis.fetch = real;
  }
  assert.equal(seen[0], '/v1/billing/promotions/G4J42/claim-status include no-store');
});
