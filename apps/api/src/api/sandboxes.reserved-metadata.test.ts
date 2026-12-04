// Caller metadata on create (and fork, which goes through the same create) may
// not carry the keys the control plane writes and then trusts: a forged one
// would buy free compute (pool), trigger force-stops (maintenance, vmDisk,
// diskGrow), or fake a sandbox's restore / memory_saved answers (last_start,
// last_stop). Everything else passes through untouched.
//
// Run: `bun test src/api/sandboxes.reserved-metadata.test.ts`
import { test, expect } from 'bun:test';
import { readFileSync } from 'node:fs';
import * as sandboxes from './sandboxes';

const { stripReservedMetadata } = sandboxes;

test('reserved keys are dropped, the caller\'s own keys are kept', () => {
  const out = stripReservedMetadata({
    pool: 'true', maintenance: { drain: true }, vmDisk: {}, diskGrow: {},
    last_start: { restore: 'memory' }, last_stop: { memory_saved: true },
    team: 'growth', lastStop: 'mine', nested: { last_stop: 1 },
  });
  expect(out).toEqual({ team: 'growth', lastStop: 'mine', nested: { last_stop: 1 } });
});

// browser_id marks the sandbox the browsers service made for a browser, and
// deleting that browser deletes it (browsers/service.ts deleteSandboxes). It was
// caller-settable on create, so a sandbox anyone tagged with a browser's id was
// deleted with that browser, by a key that holds browsers:write and nothing on
// sandboxes. Only the browsers service sets it now, through the in-process
// dispatcher (compat/core/dispatch.ts internalRequest's `service`).
test('a caller cannot tag a sandbox as a browser\'s: browser_id is reserved', () => {
  expect(stripReservedMetadata({ browser_id: 'brw_01KZ00000000000000000000AA', team: 'growth' })).toEqual({ team: 'growth' });
});

test('the browsers service\'s marker is read from the dispatcher\'s env only, and only in its shape', () => {
  const of = (sandboxes as Record<string, any>).serviceMetadataOf as ((c: unknown) => unknown) | undefined;
  expect(typeof of).toBe('function');
  const id = 'brw_01KZ00000000000000000000AA';
  expect(of!({ env: { __serviceMetadata: { browser_id: id } } })).toEqual({ browser_id: id });
  // An HTTP request's env is the Bun server; a test's is undefined; neither carries one.
  expect(of!({ env: undefined })).toBeNull();
  expect(of!({ env: {} })).toBeNull();
  for (const bad of ['brw_x', 'sbx_01KZ00000000000000000000AA', `${id}/../x`, 42, null]) {
    expect(of!({ env: { __serviceMetadata: { browser_id: bad } } })).toBeNull();
  }
  // Nothing but browser_id, whatever else rides along.
  expect(of!({ env: { __serviceMetadata: { browser_id: id, pool: 'true' } } })).toEqual({ browser_id: id });
});

// browser_profile_id is the saved profile a browser started from, and it keys
// the browser's residential session (residentialGrants.ts browserProfileOf): a
// caller who set it would put any sandbox on another profile's exit IP.
test('a caller cannot put a sandbox on a profile\'s residential session: browser_profile_id is reserved', () => {
  expect(stripReservedMetadata({
    browser_id: 'brw_01KZ00000000000000000000AA', browser_profile_id: 'bpf_01KZ00000000000000000000AA', team: 'growth',
  })).toEqual({ team: 'growth' });
  expect(stripReservedMetadata({ browser_profile_id: 'bpf_01KZ00000000000000000000AA' })).toEqual({});
});

// residentialProvider keeps a sandbox on the residential provider it has
// (residentialGrants.ts); a caller who set it would pick the provider.
test('a caller cannot pick the residential provider: residentialProvider is reserved', () => {
  expect(stripReservedMetadata({ residentialProvider: 'massive', team: 'growth' })).toEqual({ team: 'growth' });
  // Nor hold it against a move: the move hold reads residentialProviderMovedAt.
  expect(stripReservedMetadata({ residentialProviderMovedAt: '2999-01-01T00:00:00.000Z', team: 'growth' })).toEqual({ team: 'growth' });
});

test('the service channel carries the browser\'s profile only beside its browser_id, and only in its shape', () => {
  const of = (sandboxes as Record<string, any>).serviceMetadataOf as (c: unknown) => unknown;
  const id = 'brw_01KZ00000000000000000000AA', profile = 'bpf_01KZ00000000000000000000AA';
  expect(of({ env: { __serviceMetadata: { browser_id: id, browser_profile_id: profile } } }))
    .toEqual({ browser_id: id, browser_profile_id: profile });
  expect(of({ env: { __serviceMetadata: { browser_profile_id: profile } } })).toBeNull();
  for (const bad of ['bpf_x', 'brw_01KZ00000000000000000000AA', `${profile}/../x`, 42, null, '']) {
    expect(of({ env: { __serviceMetadata: { browser_id: id, browser_profile_id: bad } } })).toEqual({ browser_id: id });
  }
});

test('wiring: the create applies the marker right after the caller\'s metadata is stripped, and the dispatcher carries it', () => {
  const src = readFileSync(new URL('./sandboxes.ts', import.meta.url), 'utf8');
  expect(src).toMatch(/const raw = CreateBody\.parse\(createJson\);\s*(\/\/[^\n]*\n\s*)*const serviceMeta = serviceMetadataOf\(c\);\s*if \(serviceMeta\) raw\.metadata = \{ \.\.\.raw\.metadata, \.\.\.serviceMeta \};/);
  const dispatch = readFileSync(new URL('../compat/core/dispatch.ts', import.meta.url), 'utf8');
  // Other in-process bindings may follow (the expiry sweep's __deleteIfExpiresAt).
  expect(dispatch).toMatch(/dispatcher\.request\(path \+ qs, init, \{\s*__auth: auth,\s*\.\.\.\(service \? \{ __serviceMetadata: service \} : \{\}\),?\s/);
});
