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

// What the host says of a cron job's VM is not audited (apps/charges.ts unaudited).
test('a caller cannot keep a sandbox out of the audit log: platinum_app_cron is reserved', () => {
  expect(stripReservedMetadata({ platinum_app_cron: 'crn_1', team: 'growth' })).toEqual({ team: 'growth' });
});

// residentialProvider keeps a sandbox on the residential provider it has
// (residentialGrants.ts); a caller who set it would pick the provider.
test('a caller cannot pick the residential provider: residentialProvider is reserved', () => {
  expect(stripReservedMetadata({ residentialProvider: 'massive', team: 'growth' })).toEqual({ team: 'growth' });
  // Nor hold it against a move: the move hold reads residentialProviderMovedAt.
  expect(stripReservedMetadata({ residentialProviderMovedAt: '2999-01-01T00:00:00.000Z', team: 'growth' })).toEqual({ team: 'growth' });
});

// residentialSession is which exit of its residential session a sandbox has
// (residentialGrants.ts); a caller who set it would pick the exit.
test('a caller cannot pick the residential exit: residentialSession is reserved', () => {
  expect(stripReservedMetadata({ residentialSession: 7, team: 'growth' })).toEqual({ team: 'growth' });
});

test('the service channel carries the exit a profile kept only beside its browser_id, and only as a whole number in range', () => {
  const of = (sandboxes as Record<string, any>).serviceMetadataOf as (c: unknown) => unknown;
  const id = 'brw_01KZ00000000000000000000AA', profile = 'bpf_01KZ00000000000000000000AA';
  expect(of({ env: { __serviceMetadata: { browser_id: id, browser_profile_id: profile, residentialSession: 2 } } }))
    .toEqual({ browser_id: id, browser_profile_id: profile, residentialSession: 2 });
  expect(of({ env: { __serviceMetadata: { residentialSession: 2 } } })).toBeNull();
  for (const bad of [0, -1, 1.5, '2', null, 1_000_001, Number.POSITIVE_INFINITY]) {
    expect(of({ env: { __serviceMetadata: { browser_id: id, browser_profile_id: profile, residentialSession: bad } } }))
      .toEqual({ browser_id: id, browser_profile_id: profile });
  }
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

// residentialExitKey is the residential session an exit race gave a browser's sandbox, and every
// grant of the sandbox carries it (residentialGrants.ts residentialGrantKey); residentialExitRaceUntil
// makes its grants wait for that race. A caller's would put a sandbox on a session of its choosing,
// or hold its grants. Neither is carried to a fork or a clone.
test('a caller cannot choose the residential session or hold its grants: the exit race keys are reserved', () => {
  expect(stripReservedMetadata({ residentialExitKey: 'a'.repeat(16), residentialExitRaceUntil: 9e12, team: 'growth' })).toEqual({ team: 'growth' });
  expect(sandboxes.carriedMetadata({ residentialExitKey: 'a'.repeat(16), residentialExitRaceUntil: 0, team: 'growth' })).toEqual({ team: 'growth' });
});

test('the service channel carries an exit race\'s deadline for a browser without a profile, only a near one', () => {
  const of = (sandboxes as Record<string, any>).serviceMetadataOf as (c: unknown, now?: number) => unknown;
  const id = 'brw_01KZ00000000000000000000AA', profile = 'bpf_01KZ00000000000000000000AA', now = 1_000_000;
  const meta = (m: Record<string, unknown>) => ({ env: { __serviceMetadata: { browser_id: id, ...m } } });
  expect(of(meta({ residentialExitRaceUntil: now + 3_000 }), now)).toEqual({ browser_id: id, residentialExitRaceUntil: now + 3_000 });
  for (const bad of [now, now - 1, now + 10_001, 1e15, '1003000', 1_003_000.5, null]) {
    expect(of(meta({ residentialExitRaceUntil: bad }), now)).toEqual({ browser_id: id });
  }
  // A profile's browser keeps the profile's session: no race rides with it.
  expect(of(meta({ browser_profile_id: profile, residentialExitRaceUntil: now + 3_000 }), now)).toEqual({ browser_id: id, browser_profile_id: profile });
});

// A managed-proxy browser's residential proxy carries web traffic only, with no bypass
// (network.ts browserResidential). It is keyed on the service channel, so no caller's create
// can ask for it and a plain sandbox's residential proxy keeps its documented shape. The
// create route needs hosts to run, so the step is pinned in its source, beside the normalize.
test('wiring: only a create on the service channel narrows its residential proxy to the browser\'s', () => {
  const src = readFileSync(new URL('./sandboxes.ts', import.meta.url), 'utf8');
  expect(src).toMatch(/netPolicy = normalizeNetwork\(raw\) \?\? c\.get\('inheritedNetwork'\) \?\? null;\s*(\/\/[^\n]*\n\s*)*if \(serviceMeta && netPolicy\?\.residential\) netPolicy = browserResidential\(netPolicy\);/);
  expect(src.match(/browserResidential\(/g)).toHaveLength(1);
});

// browserBillingHeld keeps a starting browser's sandbox out of the usage sampler until the browser
// is handed out (billingHold.ts): a caller who set it would run a sandbox the sampler never bills.
test('a caller cannot hold a sandbox out of billing: browserBillingHeld is reserved, and not carried to a fork', () => {
  expect(stripReservedMetadata({ browserBillingHeld: true, team: 'growth' })).toEqual({ team: 'growth' });
  expect(stripReservedMetadata({ browserBillingHeld: 'true' })).toEqual({});
  const src = readFileSync(new URL('./sandboxes.ts', import.meta.url), 'utf8');
  const uncarried = src.slice(src.indexOf('const UNCARRIED_METADATA = new Set(['), src.indexOf(']);', src.indexOf('const UNCARRIED_METADATA = new Set([')));
  expect(uncarried).toContain("'browserBillingHeld'");
});

test('the service channel carries the billing hold only beside its browser_id, and only as true', () => {
  const of = (sandboxes as Record<string, any>).serviceMetadataOf as (c: unknown) => unknown;
  const id = 'brw_01KZ00000000000000000000AA';
  expect(of({ env: { __serviceMetadata: { browser_id: id, browserBillingHeld: true } } })).toEqual({ browser_id: id, browserBillingHeld: true });
  expect(of({ env: { __serviceMetadata: { browserBillingHeld: true } } })).toBeNull();
  for (const bad of ['true', 1, false, null]) {
    expect(of({ env: { __serviceMetadata: { browser_id: id, browserBillingHeld: bad } } })).toEqual({ browser_id: id });
  }
});
