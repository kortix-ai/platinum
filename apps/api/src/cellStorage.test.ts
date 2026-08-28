// A cell's storage settings come from the host, not the caller. These tests are
// about the second half of that sentence — what happens when the caller tries
// anyway. See infra/celld/CREDENTIALS.md.
import { test, expect } from 'bun:test';
import {
  rejectedCellEnvKeys, storageIsHostManaged,
  CELL_MANAGED_ENV_KEYS, CELL_CREDENTIAL_ENV_KEYS, CELL_REDIRECT_ENV_KEYS,
} from './cellStorage';
import { RUNTIMES } from './runtimes';

test('a microVM is unaffected — it has no host-managed storage', () => {
  expect(storageIsHostManaged('microvm')).toBe(false);
  expect(rejectedCellEnvKeys('microvm', { AWS_ACCESS_KEY_ID: 'x' })).toEqual([]);
  // Omitted runtime means microvm, which is every sandbox today.
  expect(rejectedCellEnvKeys(undefined, { AWS_SECRET_ACCESS_KEY: 'x' })).toEqual([]);
  expect(rejectedCellEnvKeys(null, { CELLD_ENDPOINT: 'http://evil' })).toEqual([]);
});

test('a cell refuses a credential the caller supplied', () => {
  expect(storageIsHostManaged('cell')).toBe(true);
  expect(rejectedCellEnvKeys('cell', {
    AWS_ACCESS_KEY_ID: 'x', AWS_SECRET_ACCESS_KEY: 'y', PORT: '8080',
  })).toEqual(['AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY']);
});

test('a cell refuses an ENDPOINT REDIRECT, which is the worse of the two', () => {
  // A wrong credential fails. A moved endpoint SUCCEEDS — against a bucket
  // nothing scoped, because the request never reached the gateway.
  for (const k of CELL_REDIRECT_ENV_KEYS) {
    expect(rejectedCellEnvKeys('cell', { [k]: 'anything' }), k).toEqual([k]);
  }
});

test('case does not get a variable past the check', () => {
  // No current SDK reads a lowercased spelling, so accepting it would be
  // harmless today and a latent hole the first time one starts looking.
  expect(rejectedCellEnvKeys('cell', { aws_access_key_id: 'x' })).toEqual(['aws_access_key_id']);
  expect(rejectedCellEnvKeys('cell', { Celld_Endpoint: 'http://evil' })).toEqual(['Celld_Endpoint']);
});

test('unrelated env is left alone — this is not an allowlist', () => {
  const env = { PORT: '8080', KORTIX_TOKEN: 't', MY_AWS_THING: 'x', AWSOME: 'y' };
  expect(rejectedCellEnvKeys('cell', env)).toEqual([]);
});

test('the rule keys off the RUNNER KIND, so a second isolate runtime inherits it', () => {
  // Keying off the literal string 'cell' would give the next isolate-backed
  // runtime no protection at all, silently.
  for (const [key, def] of Object.entries(RUNTIMES)) {
    expect(storageIsHostManaged(key), `${key} (runner ${def.runnerKind})`)
      .toBe(def.runnerKind === 'isolate');
  }
  expect(storageIsHostManaged('nonsense')).toBe(false);
});

test('every managed key is one of the two named groups, and none is duplicated', () => {
  expect(CELL_MANAGED_ENV_KEYS.length)
    .toBe(CELL_CREDENTIAL_ENV_KEYS.length + CELL_REDIRECT_ENV_KEYS.length);
  expect(new Set(CELL_MANAGED_ENV_KEYS).size).toBe(CELL_MANAGED_ENV_KEYS.length);
});

test('the list covers what the host-agent actually injects', () => {
  // If the agent sets a variable this list does not cover, the caller can set
  // it too — and the agent's own value wins only because it is applied last.
  // Anything here that the agent injects must ALSO be refused up front.
  const injectedByAgent = [
    'CELLD_BUCKET', 'CELLD_ENDPOINT', 'CELLD_REGION',
    'AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'AWS_REGION',
  ];
  const managed = new Set(CELL_MANAGED_ENV_KEYS);
  for (const k of injectedByAgent) {
    expect(managed.has(k), `${k} is injected by the host but not refused here`).toBe(true);
  }
});

test('no envVars at all is not an error', () => {
  expect(rejectedCellEnvKeys('cell', {})).toEqual([]);
  expect(rejectedCellEnvKeys('cell', null)).toEqual([]);
  expect(rejectedCellEnvKeys('cell', undefined)).toEqual([]);
});
