// The guest contract guard: GUEST_CONTRACT must move with what a template build
// bakes into a guest, or default templates silently keep the old guest forever.
import { expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { BROWSER_KINDS, BROWSER_TEMPLATE, browserSpec, recipeHash } from './browsers/image';
import {
  GUEST_CONTRACT, GUEST_CONTRACT_SCRIPT_SHA256, contractedSpecHash, previousSpecHashes,
} from './guestContract';

test('template-from-docker.sh is the script GUEST_CONTRACT was last reviewed against', () => {
  const script = resolve(import.meta.dir, '..', '..', '..', 'infra', 'scripts', 'template-from-docker.sh');
  const sha = createHash('sha256').update(readFileSync(script)).digest('hex');
  expect(
    sha,
    'infra/scripts/template-from-docker.sh changed. If the change reaches a guest (pt-init, env files, '
    + 'sysctl.d, entrypoint, packages), bump GUEST_CONTRACT in apps/api/src/guestContract.ts so default '
    + 'templates rebuild; either way set GUEST_CONTRACT_SCRIPT_SHA256 to ' + sha,
  ).toBe(GUEST_CONTRACT_SCRIPT_SHA256);
});

test('GUEST_CONTRACT is a positive integer', () => {
  expect(Number.isInteger(GUEST_CONTRACT) && GUEST_CONTRACT >= 1).toBe(true);
});

test('a contracted hash never collides with the bare spec hash or another contract', () => {
  const h = '0123456789abcdef';
  expect(contractedSpecHash(h, 1)).toBe('0123456789abcdef-g1');
  expect(contractedSpecHash(h, 1)).not.toBe(h);
  expect(contractedSpecHash(h, 2)).not.toBe(contractedSpecHash(h, 1));
});

test('previous hashes run newest first and end with the pre-contract name', () => {
  expect(previousSpecHashes('abc', 1)).toEqual(['abc']);
  expect(previousSpecHashes('abc', 3)).toEqual(['abc-g2', 'abc-g1', 'abc']);
});

test('raising the contract gives every browser template a new name, so it is built again', () => {
  const { global: _g, name, ...recipe } = BROWSER_KINDS.headless.build;
  expect(name).toBe(BROWSER_TEMPLATE);
  expect(name.endsWith(`-${recipeHash(recipe)}`)).toBe(true);
  expect(recipeHash(recipe, GUEST_CONTRACT + 1)).not.toBe(recipeHash(recipe));
  for (const kind of ['headless', 'headful'] as const) for (const vcpu of [2, 4] as const) {
    const { global: _, name: n, ...r } = browserSpec(kind, vcpu).build;
    expect(n).toBe(browserSpec(kind, vcpu).template);
    expect(n.endsWith(`-${recipeHash(r)}`)).toBe(true);
    // Only the name carries it: the templates route is sent the recipe alone.
    expect('contract' in r).toBe(false);
  }
});
