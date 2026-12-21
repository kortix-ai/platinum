// Lease authz-chain tests (design v2 §2).
//
// Pure — no DB, no HTTP, no mock.module. Run per-file:
//   bun test src/orgSecrets/lease.test.ts

import { describe, test, expect } from 'bun:test';
import {
  HEARTBEAT_MAX_AGE_MS, LEASEABLE_HOST_STATES, LEASEABLE_SANDBOX_STATES,
  LEASE_DENY_REASON, LEASE_MAX_IDS, LEASE_MIN_IDS,
  SECRETS_EPOCH_FEED_MAX, SECRETS_WIRE_VERSION, SECRETS_UNSUPPORTED_HOST,
  bindingEntitled, epochFeed, hostLeaseGate, hostSecretsWireV, hostSupportsSecrets,
  leaseAcknowledgements, leaseAuditMetadata, planLease, sandboxEntitled,
  type BindingRow, type HostGateRow, type PlanInput, type PlannedItem,
  type SandboxRow, type SecretRow,
} from './lease';
import { SEALING_SOAK_MS } from './sealing';
import { __setConfigValueForTest } from '../config';
import { canonicalAllow, secretAad } from './crypto';

const NOW = new Date('2026-07-29T12:00:00.000Z');
const ago = (ms: number) => new Date(NOW.getTime() - ms);

const HOST: HostGateRow = {
  id: 'host_A',
  state: 'ready',
  lastHeartbeat: ago(5_000),
  sealingState: 'trusted',
  sealingPubkey: Buffer.alloc(32, 1).toString('base64'),
  sealingTrustedAt: ago(SEALING_SOAK_MS + 60_000),
  // null = no soak. Only a pubkey CHANGE sets it, so the default fixture is a
  // host whose key was accepted normally and is usable.
  sealingSoakUntil: null,
  // An agent that advertises the delivery datapath. 0/null is an un-upgraded
  // one — see the capability describe below.
  secretPolicyV: SECRETS_WIRE_VERSION,
};

const SBX: SandboxRow = {
  id: 'sbx_1', hostId: 'host_A', orgId: 'org_1', state: 'running',
  deletedAt: null, secretsEpoch: 4,
};

const SECRET: SecretRow = {
  id: 'sec_1', orgId: 'org_1', currentGen: 3,
  allow: ['api.example.com'], headers: ['authorization'], onEcho: 'block', deletedAt: null,
};

const BINDING: BindingRow = {
  id: 'sb_1', sandboxId: 'sbx_1', orgId: 'org_1', secretId: 'sec_1',
  envName: 'API_KEY', placeholder: 'pt_secret_00000000000000000000000000', revokedAt: null,
};

function plan(over: Partial<PlanInput> = {}) {
  const base: PlanInput = {
    hostId: 'host_A',
    sandboxIds: ['sbx_1'],
    have: {},
    sandboxes: new Map([[SBX.id, SBX]]),
    bindings: new Map([[SBX.id, [BINDING]]]),
    secrets: new Map([[SECRET.id, SECRET]]),
    suspendedOrgs: new Set<string>(),
    open: () => 'the-credential',
  };
  return planLease({ ...base, ...over });
}

// ───────────────────────────────────────────────────────────────────────────
// Host-level gate — each step fails CLOSED
// ───────────────────────────────────────────────────────────────────────────

describe('hostLeaseGate', () => {
  test('passes a ready, fresh, soaked, trusted host', () => {
    expect(hostLeaseGate(HOST, NOW)).toBeNull();
  });

  test('an unknown host is refused', () => {
    expect(hostLeaseGate(undefined, NOW)?.status).toBe(403);
  });

  test('only ready and draining may hold leases', () => {
    expect([...LEASEABLE_HOST_STATES].sort()).toEqual(['draining', 'ready']);
    // draining is IN on purpose: a draining host still runs every VM it holds,
    // and cutting their credentials is an outage, not a safety measure.
    expect(hostLeaseGate({ ...HOST, state: 'draining' }, NOW)).toBeNull();
    for (const bad of ['quarantined', 'lost', 'gone', 'installing', 'verifying', 'anything-new']) {
      expect(hostLeaseGate({ ...HOST, state: bad }, NOW)?.status).toBe(503);
    }
  });

  test('a stale heartbeat is refused', () => {
    expect(hostLeaseGate({ ...HOST, lastHeartbeat: ago(HEARTBEAT_MAX_AGE_MS - 1) }, NOW)).toBeNull();
    expect(hostLeaseGate({ ...HOST, lastHeartbeat: ago(HEARTBEAT_MAX_AGE_MS + 1) }, NOW)?.status).toBe(503);
    expect(hostLeaseGate({ ...HOST, lastHeartbeat: null }, NOW)?.status).toBe(503);
  });

  test('an untrusted or keyless sealing state is 423', () => {
    for (const st of ['none', 'pending', 'quarantined', '']) {
      expect(hostLeaseGate({ ...HOST, sealingState: st }, NOW)?.status).toBe(423);
    }
    expect(hostLeaseGate({ ...HOST, sealingPubkey: null }, NOW)?.status).toBe(423);
    expect(hostLeaseGate({ ...HOST, sealingTrustedAt: null }, NOW)?.status).toBe(423);
  });

  test('the soak is set only by a pubkey CHANGE — a first key is usable at once', () => {
    // First-ever key: soak column is null, so it leases immediately. A soak here
    // would strand every newly installed host for the whole window with no prior
    // key to protect and nothing for an operator to react to.
    expect(hostLeaseGate({ ...HOST, sealingTrustedAt: NOW, sealingSoakUntil: null }, NOW)).toBeNull();

    // A rotation sets the column, and the gate refuses for its duration.
    const until = new Date(NOW.getTime() + SEALING_SOAK_MS);
    expect(hostLeaseGate({ ...HOST, sealingSoakUntil: until }, NOW)?.status).toBe(423);
    expect(hostLeaseGate({ ...HOST, sealingSoakUntil: new Date(NOW.getTime() + 1) }, NOW)?.status).toBe(423);

    // The boundary instant is usable, which is what makes the usableAt promised
    // by the advertisement response one the gate actually keeps.
    expect(hostLeaseGate({ ...HOST, sealingSoakUntil: NOW }, NOW)).toBeNull();
    expect(hostLeaseGate({ ...HOST, sealingSoakUntil: ago(1) }, NOW)).toBeNull();
  });

  test('423 is distinguishable from 503 so a host can back off instead of alarming', () => {
    expect(hostLeaseGate({ ...HOST, sealingState: 'none' }, NOW)?.status).toBe(423);
    expect(hostLeaseGate({ ...HOST, state: 'quarantined' }, NOW)?.status).toBe(503);
  });
});

// ───────────────────────────────────────────────────────────────────────────
// Host CAPABILITY — the gate netPolicyV cannot be
// ───────────────────────────────────────────────────────────────────────────
//
// REGRESSION (bug 1). There was no capability gate for secrets at all: the only
// host check on the placement path was netPolicyV >= 2, which EVERY host in the
// fleet already satisfies because a transform rule is a v2 policy feature. So a
// sandbox carrying a credential could be placed on a host whose binary has no
// substitution layer; it applies the placeholder-bearing rule, reports success,
// and puts the literal `pt_secret_…` on the wire.
//
// Against the old code every assertion below is unreachable — the functions did
// not exist, and hostLeaseGate had nothing to say about capability.

describe('host secrets capability', () => {
  test('a missing advertisement is ZERO, not unknown', () => {
    // This is what an un-upgraded agent looks like, and it is the only case that
    // matters. Every ambiguity resolves to "cannot".
    for (const bad of [null, undefined, 0, -1, NaN, Infinity, '' as any, 'yes' as any]) {
      expect(hostSecretsWireV({ secretPolicyV: bad as any })).toBe(0);
      expect(hostSupportsSecrets({ secretPolicyV: bad as any })).toBe(false);
    }
    expect(hostSecretsWireV(null)).toBe(0);
    expect(hostSecretsWireV(undefined)).toBe(0);
    expect(hostSupportsSecrets(undefined)).toBe(false);
  });

  test('the advertised version must reach the CP wire version', () => {
    expect(hostSupportsSecrets({ secretPolicyV: SECRETS_WIRE_VERSION })).toBe(true);
    expect(hostSupportsSecrets({ secretPolicyV: SECRETS_WIRE_VERSION + 5 })).toBe(true);
    expect(hostSupportsSecrets({ secretPolicyV: SECRETS_WIRE_VERSION - 1 })).toBe(false);
  });

  test('the lease gate refuses a host that does not advertise the datapath', () => {
    const denial = hostLeaseGate({ ...HOST, secretPolicyV: 0 }, NOW);
    expect(denial?.status).toBe(423);
    expect(denial?.error).toMatch(/secretsV/);
    // One code across all three surfaces (create, bind, lease) so "this host
    // cannot carry a credential" is greppable as one thing.
    expect(denial?.code).toBe(SECRETS_UNSUPPORTED_HOST);
    expect(hostLeaseGate({ ...HOST, secretPolicyV: null }, NOW)?.status).toBe(423);
  });

  test('the refusal is 423 (retryable), NEVER 403/410 — those zeroize the whole host', () => {
    // leaseOnce in secretlease.go zeroizes every credential on the host for 403
    // and 410. Grading a capability mismatch that way would strip live
    // credentials from every armed sandbox in the fleet the moment a CP that
    // knows about secretsV meets hosts that do not yet advertise it.
    const denial = hostLeaseGate({ ...HOST, secretPolicyV: 0 }, NOW)!;
    expect(denial.status).not.toBe(403);
    expect(denial.status).not.toBe(503);
    expect(denial.status).toBe(423);
  });

  test('a host inside its sealing soak is NOT a capability failure', () => {
    // The soak clears within ~15 min. Reporting it as "cannot carry credentials"
    // would drop fleet capacity after every rotation; it is `arming`, and the
    // 423 it already answers is what says so.
    const soaking = { ...HOST, sealingSoakUntil: new Date(NOW.getTime() + SEALING_SOAK_MS) };
    expect(hostSupportsSecrets(soaking)).toBe(true);
    expect(hostLeaseGate(soaking, NOW)?.error).toMatch(/soak/);
  });
});

// ───────────────────────────────────────────────────────────────────────────
// Acknowledgement — what the DATAPATH holds
// ───────────────────────────────────────────────────────────────────────────
//
// REGRESSION (bug 2). secrets_leased_epoch was advanced for every non-denied
// item, i.e. the moment the CP SEALED a bundle. Sending is not holding — the
// host still has to open it, refuse it on skew, prove its egress policy carries
// every placeholder, and install it — so GET /v1/sandboxes/:id/secrets reported
// `armed` for a credential that answered 503 for several more seconds.

describe('leaseAcknowledgements', () => {
  const ok = (id: string, epoch: number): PlannedItem =>
    ({ sandboxId: id, status: 'ok', epoch, payload: { sandboxId: id, epoch, bindings: [] } });
  const unchanged = (id: string, epoch: number): PlannedItem => ({ sandboxId: id, status: 'unchanged', epoch });
  const denied = (id: string): PlannedItem => ({ sandboxId: id, status: 'denied', reason: LEASE_DENY_REASON });

  test('an ISSUED bundle acknowledges nothing — this is the bug', () => {
    // The old rule was "not denied ⇒ stamp the epoch we planned", which is
    // exactly this case and is precisely the lie.
    expect(leaseAcknowledgements([ok('sbx_1', 7)], {})).toEqual([]);
  });

  test('`unchanged` acknowledges: the host asserted the epoch it holds and we agreed', () => {
    expect(leaseAcknowledgements([unchanged('sbx_1', 7)], { sbx_1: 7 })).toEqual([{ sandboxId: 'sbx_1', epoch: 7 }]);
  });

  test('the steady state does not freeze one epoch behind', () => {
    // Bind moves the epoch 7 → 8. Tick 1: the host still holds 7, so it is sent
    // the 8 bundle and acknowledges only the 7 it actually has (arming). Tick 2:
    // it has armed 8 and says so (armed). Nothing is stuck.
    expect(leaseAcknowledgements([ok('sbx_1', 8)], { sbx_1: 7 })).toEqual([{ sandboxId: 'sbx_1', epoch: 7 }]);
    expect(leaseAcknowledgements([unchanged('sbx_1', 8)], { sbx_1: 8 })).toEqual([{ sandboxId: 'sbx_1', epoch: 8 }]);
  });

  test('an assertion ABOVE the planned epoch is dropped, not clamped', () => {
    // A host claiming an epoch the CP never issued gets `ok` (planLease only
    // answers `unchanged` on an exact match). Clamping to the planned epoch
    // would re-create the lie: the host does not hold that set, it is being
    // handed it in this very response.
    expect(leaseAcknowledgements([ok('sbx_1', 4)], { sbx_1: 999 })).toEqual([]);
    expect(leaseAcknowledgements([ok('sbx_1', 4)], { sbx_1: 5 })).toEqual([]);
  });

  test('a denied sandbox acknowledges nothing, whatever it claims', () => {
    expect(leaseAcknowledgements([denied('sbx_1')], { sbx_1: 4 })).toEqual([]);
  });

  test('junk in `have` is ignored rather than written', () => {
    for (const junk of [0, -3, NaN, Infinity, 'four' as any, null as any, undefined as any]) {
      expect(leaseAcknowledgements([ok('sbx_1', 4)], { sbx_1: junk })).toEqual([]);
    }
  });

  test('mixed batch: only the sandboxes that asserted are acknowledged', () => {
    const items = [ok('sbx_1', 4), unchanged('sbx_2', 9), denied('sbx_3'), ok('sbx_4', 2)];
    expect(leaseAcknowledgements(items, { sbx_2: 9, sbx_3: 1, sbx_4: 1 }))
      .toEqual([{ sandboxId: 'sbx_2', epoch: 9 }, { sandboxId: 'sbx_4', epoch: 1 }]);
  });
});

// ───────────────────────────────────────────────────────────────────────────
// Per-sandbox entitlement
// ───────────────────────────────────────────────────────────────────────────

describe('sandboxEntitled', () => {
  const none = new Set<string>();

  test('entitled for a live sandbox on this host', () => {
    expect(sandboxEntitled('host_A', SBX, none)).toBe(true);
  });

  test('the leaseable state set matches design v2 §2 exactly', () => {
    expect([...LEASEABLE_SANDBOX_STATES].sort()).toEqual(
      ['provisioning', 'restoring', 'resuming', 'running', 'starting', 'stopping'],
    );
  });

  test('stopping is IN — /pause sets it before the VM is down', () => {
    expect(sandboxEntitled('host_A', { ...SBX, state: 'stopping' }, none)).toBe(true);
  });

  test('provisioning is IN — the binding must be armed before the first packet', () => {
    expect(sandboxEntitled('host_A', { ...SBX, state: 'provisioning' }, none)).toBe(true);
  });

  test('every other state is out, including states that do not exist yet', () => {
    for (const bad of ['stopped', 'archived', 'failed-start', 'deleted', 'paused', 'brand-new-state']) {
      expect(sandboxEntitled('host_A', { ...SBX, state: bad }, none)).toBe(false);
    }
  });

  test('an unknown id is refused', () => {
    expect(sandboxEntitled('host_A', undefined, none)).toBe(false);
  });

  test('a soft-deleted sandbox is refused', () => {
    expect(sandboxEntitled('host_A', { ...SBX, deletedAt: NOW }, none)).toBe(false);
  });

  test('a sandbox on another host (or on none) is refused', () => {
    expect(sandboxEntitled('host_A', { ...SBX, hostId: 'host_B' }, none)).toBe(false);
    expect(sandboxEntitled('host_A', { ...SBX, hostId: null }, none)).toBe(false);
  });

  test('a suspended org is refused', () => {
    expect(sandboxEntitled('host_A', SBX, new Set(['org_1']))).toBe(false);
  });
});

describe('bindingEntitled — the org triple-assert', () => {
  test('entitled when all three orgs agree', () => {
    expect(bindingEntitled(BINDING, SECRET, SBX)).toBe(true);
  });

  test('a revoked binding is refused', () => {
    expect(bindingEntitled({ ...BINDING, revokedAt: NOW }, SECRET, SBX)).toBe(false);
  });

  test('a deleted or missing secret is refused', () => {
    expect(bindingEntitled(BINDING, { ...SECRET, deletedAt: NOW }, SBX)).toBe(false);
    expect(bindingEntitled(BINDING, undefined, SBX)).toBe(false);
  });

  test('binding.org != secret.org is refused', () => {
    expect(bindingEntitled(BINDING, { ...SECRET, orgId: 'org_2' }, SBX)).toBe(false);
  });

  test('binding.org != sandbox.org is refused', () => {
    expect(bindingEntitled(BINDING, SECRET, { ...SBX, orgId: 'org_2' })).toBe(false);
  });

  test("ANOTHER ORG'S SECRET on a sandbox placed on this host is refused", () => {
    // The exact shape a single bad INSERT into sandbox_secret_bindings would
    // produce: correct host, live sandbox, live secret, wrong tenant. Every
    // other gate in the chain passes; only this one stops it.
    const foreign: SecretRow = { ...SECRET, id: 'sec_other', orgId: 'org_victim' };
    const b: BindingRow = { ...BINDING, secretId: 'sec_other', orgId: 'org_victim' };
    expect(sandboxEntitled('host_A', SBX, new Set())).toBe(true);   // placement is fine
    expect(bindingEntitled(b, foreign, SBX)).toBe(false);            // the credential is not
  });
});

// ───────────────────────────────────────────────────────────────────────────
// planLease — per-item results, uniform denial
// ───────────────────────────────────────────────────────────────────────────

describe('planLease', () => {
  test('seals an entitled sandbox with its live bindings', () => {
    const [item] = plan();
    expect(item.status).toBe('ok');
    if (item.status !== 'ok') throw new Error('unreachable');
    expect(item.epoch).toBe(4);
    expect(item.payload.bindings).toHaveLength(1);
    expect(item.payload.bindings[0]).toMatchObject({
      bindingId: 'sb_1', gen: 3, envName: 'API_KEY', value: 'the-credential',
      allow: ['api.example.com'], headers: ['authorization'], onEcho: 'block',
    });
  });

  test('ONE non-entitled id does NOT fail the batch — 63 innocent siblings survive', () => {
    const ids = Array.from({ length: 64 }, (_, i) => `sbx_${i}`);
    const sandboxes = new Map(ids.map((id) => [id, { ...SBX, id }]));
    sandboxes.delete('sbx_7');                 // this one migrated away a second ago
    const items = plan({ sandboxIds: ids, sandboxes, bindings: new Map() });
    expect(items).toHaveLength(64);
    expect(items.filter((i) => i.status === 'ok')).toHaveLength(63);
    expect(items.find((i) => i.sandboxId === 'sbx_7')?.status).toBe('denied');
  });

  test('EVERY denial path answers the SAME reason string', () => {
    const cases: Record<string, Partial<PlanInput>> = {
      unknown:        { sandboxes: new Map() },
      deleted:        { sandboxes: new Map([[SBX.id, { ...SBX, deletedAt: NOW }]]) },
      'other host':   { sandboxes: new Map([[SBX.id, { ...SBX, hostId: 'host_B' }]]) },
      unplaced:       { sandboxes: new Map([[SBX.id, { ...SBX, hostId: null }]]) },
      'bad state':    { sandboxes: new Map([[SBX.id, { ...SBX, state: 'stopped' }]]) },
      suspended:      { suspendedOrgs: new Set(['org_1']) },
    };
    const reasons = new Set<string>();
    for (const [label, over] of Object.entries(cases)) {
      const [item] = plan(over);
      expect(item.status, label).toBe('denied');
      if (item.status !== 'denied') throw new Error('unreachable');
      reasons.add(item.reason);
      // The item carries NOTHING else — no epoch, no bindings, no hint.
      expect(Object.keys(item).sort()).toEqual(['reason', 'sandboxId', 'status']);
    }
    // A per-case reason would be a fleet-wide existence and placement oracle.
    expect(reasons.size).toBe(1);
    expect([...reasons]).toEqual([LEASE_DENY_REASON]);
  });

  test('per-binding refusals are invisible — no per-binding reason leaks out', () => {
    const cases: Array<Partial<PlanInput>> = [
      { bindings: new Map([[SBX.id, [{ ...BINDING, revokedAt: NOW }]]]) },
      { secrets: new Map([[SECRET.id, { ...SECRET, deletedAt: NOW }]]) },
      { secrets: new Map() },
      { secrets: new Map([[SECRET.id, { ...SECRET, orgId: 'org_2' }]]) },
      { open: () => null },   // envelope will not open
    ];
    for (const over of cases) {
      const [item] = plan(over);
      // The sandbox is still ok — it is entitled. Its binding set is simply
      // empty, which is what tells the host to zeroize.
      expect(item.status).toBe('ok');
      if (item.status !== 'ok') throw new Error('unreachable');
      expect(item.payload.bindings).toHaveLength(0);
    }
  });

  test('an entitled sandbox with zero bindings is ok, not denied', () => {
    const [item] = plan({ bindings: new Map() });
    expect(item.status).toBe('ok');
  });

  test('the `have` shortcut is applied AFTER entitlement, never before', () => {
    // Matching epoch on an entitled sandbox → unchanged.
    const [same] = plan({ have: { sbx_1: 4 } });
    expect(same.status).toBe('unchanged');
    // Matching epoch on a NON-entitled sandbox → still denied. Asserting an
    // epoch must never be a way to skip the authz chain.
    const [denied] = plan({ have: { sbx_1: 4 }, sandboxes: new Map([[SBX.id, { ...SBX, hostId: 'host_B' }]]) });
    expect(denied.status).toBe('denied');
  });

  test('a stale `have` epoch re-seals', () => {
    const [item] = plan({ have: { sbx_1: 3 } });
    expect(item.status).toBe('ok');
  });

  test('duplicate ids are collapsed, first-seen order preserved', () => {
    const items = plan({ sandboxIds: ['sbx_1', 'sbx_1', 'sbx_1'] });
    expect(items).toHaveLength(1);
  });

  test('an empty batch produces an empty plan', () => {
    expect(plan({ sandboxIds: [] })).toHaveLength(0);
  });

  test('batch bounds are 1..64', () => {
    expect(LEASE_MIN_IDS).toBe(1);
    expect(LEASE_MAX_IDS).toBe(64);
  });
});

// ───────────────────────────────────────────────────────────────────────────
// The lease ships the bytes the AAD AUTHENTICATED, not the bytes stored
//
// The payload used to carry `s.allow` / `s.headers` verbatim while the AAD
// authenticates canonList(allow) / canonList(headers). The two normalizations
// are not the same on both sides of the wire: JS String.trim strips U+FEFF,
// Go's unicode.IsSpace (behind egresspolicy.NormalizeHost) does not. So a
// stored value that differs from its own canonical form opens cleanly, raises
// no alert, and then makes the host enforce something else.
// ───────────────────────────────────────────────────────────────────────────

describe('allow[] / headers[] on the wire are the CANONICAL form', () => {
  const canon = (over: Partial<SecretRow>) => {
    const secret = { ...SECRET, ...over };
    const [item] = plan({ secrets: new Map([[secret.id, secret]]) });
    if (item.status !== 'ok') throw new Error('unreachable');
    return item.payload.bindings[0]!;
  };

  test('a BOM-prefixed stored allow entry still reaches the host canonicalized', () => {
    // The concrete attack:
    //   UPDATE org_secrets SET allow='["﻿api.stripe.com"]'::jsonb
    // canonList trims the BOM, so the AAD is byte-identical and openSecret
    // SUCCEEDS — the tamper detection this feature is built on does not fire.
    // Shipping the raw column then hands the host "﻿api.stripe.com",
    // MatchDomain answers false for api.stripe.com, the binding counts as
    // unresolved, and EVERY credentialed request from that sandbox 503s. A
    // silent, un-diagnosable denial produced by exactly the DB edit the AAD
    // exists to catch.
    const b = canon({ allow: ['﻿api.stripe.com'] });
    expect(b.allow).toEqual(['api.stripe.com']);
    expect(b.allow[0]!.charCodeAt(0)).not.toBe(0xfeff);
    expect(JSON.stringify(b.allow)).not.toContain('﻿');
  });

  test('the same for headers[] — a BOM there kills the substitution, not the route', () => {
    const b = canon({ headers: ['﻿Authorization'] });
    expect(b.headers).toEqual(['authorization']);
  });

  test('case, trailing dots, surrounding space and duplicates are all collapsed on the wire', () => {
    const b = canon({
      allow: ['API.Stripe.COM.', ' api.stripe.com ', 'api.openai.com'],
      headers: ['Authorization', 'authorization', ' X-Api-Key'],
    });
    expect(b.allow).toEqual(['api.openai.com', 'api.stripe.com']);
    expect(b.headers).toEqual(['authorization', 'x-api-key']);
  });

  test('the shipped SET is exactly the set the AAD authenticated', () => {
    // The load-bearing statement: whatever is stored, what goes out is what
    // secretAad() bound, so "stored == enforced" cannot drift.
    for (const stored of [
      ['﻿api.stripe.com'],
      ['API.STRIPE.COM.'],
      [' api.stripe.com', 'api.stripe.com '],
      ['api.stripe.com'],
    ]) {
      const b = canon({ allow: stored });
      expect(new Set(b.allow)).toEqual(new Set(canonicalAllow(stored)));
      // ...and the AAD built from the STORED form and from the SHIPPED form are
      // the same bytes, which is what makes the two interchangeable.
      const ctx = {
        purpose: 'org_secret.value' as const, orgId: 'org_1', secretId: 'sec_1', gen: 3,
        headers: ['authorization'], onEcho: 'block' as const,
      };
      expect(secretAad('K1', { ...ctx, allow: stored }).equals(secretAad('K1', { ...ctx, allow: b.allow }))).toBe(true);
    }
  });

  test('a well-formed row is untouched — canonicalization is idempotent, not lossy', () => {
    const b = canon({ allow: ['api.example.com'], headers: ['authorization'] });
    expect(b.allow).toEqual(['api.example.com']);
    expect(b.headers).toEqual(['authorization']);
  });
});

describe('leaseAuditMetadata', () => {
  test('records binding ids and gens ONLY — no value, no placeholder', () => {
    const items = plan();
    const md = leaseAuditMetadata('host_A', items);
    const json = JSON.stringify(md);
    expect(md).toMatchObject({ host_id: 'host_A', requested: 1, denied: 0, unchanged: 0, sealed: 1 });
    expect(md.bindings).toEqual([{ b: 'sb_1', g: 3 }]);
    // A placeholder is a BEARER CAPABILITY for its sandbox. An audit row
    // carrying one turns the audit log into a credential store.
    expect(json).not.toContain('the-credential');
    expect(json).not.toContain('pt_secret_');
    expect(json).not.toContain('API_KEY');
    expect(json).not.toContain('api.example.com');
  });

  test('counts denied and unchanged without naming why', () => {
    const md = leaseAuditMetadata('host_A', [
      { sandboxId: 'a', status: 'denied', reason: LEASE_DENY_REASON },
      { sandboxId: 'b', status: 'unchanged', epoch: 2 },
    ]);
    expect(md).toMatchObject({ requested: 2, denied: 1, unchanged: 1, sealed: 0, bindings: [] });
  });
});

// ── The heartbeat epoch feed ───────────────────────────────────────────────
describe('epochFeed', () => {
  const rows = (n: number, from = 0) =>
    Array.from({ length: n }, (_, i) => ({ id: `sbx_${String(from + i).padStart(5, '0')}`, secretsEpoch: i }));

  test('the cap is 512', () => {
    expect(SECRETS_EPOCH_FEED_MAX).toBe(512);
  });

  test('under the cap: every row, no truncation flag', () => {
    const { epochs, truncated } = epochFeed(rows(3));
    expect(epochs).toEqual({ sbx_00000: 0, sbx_00001: 1, sbx_00002: 2 });
    expect(truncated).toBe(false);
  });

  test('exactly at the cap is NOT truncated (the boundary is closed the safe way)', () => {
    const { epochs, truncated } = epochFeed(rows(SECRETS_EPOCH_FEED_MAX));
    expect(Object.keys(epochs).length).toBe(SECRETS_EPOCH_FEED_MAX);
    expect(truncated).toBe(false);
  });

  test('over the cap: capped AND flagged', () => {
    const { epochs, truncated } = epochFeed(rows(SECRETS_EPOCH_FEED_MAX + 1));
    expect(Object.keys(epochs).length).toBe(SECRETS_EPOCH_FEED_MAX);
    expect(truncated).toBe(true);
  });

  test('the cap is deterministic — sorted by id, not by query order', () => {
    const shuffled = [...rows(10)].reverse();
    const a = epochFeed(shuffled, 4);
    const b = epochFeed(rows(10), 4);
    expect(Object.keys(a.epochs)).toEqual(['sbx_00000', 'sbx_00001', 'sbx_00002', 'sbx_00003']);
    expect(a.epochs).toEqual(b.epochs);
    expect(a.truncated).toBe(true);
  });

  test('an empty feed is an empty map, not a truncation', () => {
    expect(epochFeed([])).toEqual({ epochs: {}, truncated: false });
  });

  test('duplicate ids collapse and do not inflate the count', () => {
    const { epochs, truncated } = epochFeed(
      [{ id: 'sbx_1', secretsEpoch: 1 }, { id: 'sbx_1', secretsEpoch: 2 }], 1,
    );
    expect(epochs).toEqual({ sbx_1: 2 });
    expect(truncated).toBe(false);
  });
});

describe('refuseWebsocket', () => {
  const sent = (mode: 'header' | 'placeholder', envName: string) => {
    const [item] = plan({
      bindings: new Map([[SBX.id, [{ ...BINDING, envName }]]]),
      secrets: new Map([[SECRET.id, { ...SECRET, mode, allow: ['chatgpt.com'] }]]),
    });
    return (item as Extract<PlannedItem, { status: 'ok' }>).payload.bindings[0]!.refuseWebsocket;
  };
  test('only a ChatGPT login carries it, and only with both flags on', () => {
    expect(sent('placeholder', 'CHATGPT_PLAN_TOKEN')).toBeUndefined();
    __setConfigValueForTest('flags.agent_profiles', true);
    expect(sent('placeholder', 'CHATGPT_PLAN_TOKEN')).toBeUndefined();
    __setConfigValueForTest('flags.chatgpt_sign_in', true);
    try {
      expect(sent('placeholder', 'CHATGPT_PLAN_TOKEN')).toBe(true);
      expect(sent('placeholder', 'CHATGPT_ACCESS_TOKEN')).toBe(true);
      expect(sent('placeholder', 'MY_CHATGPT')).toBeUndefined();
      expect(sent('header', 'CHATGPT_PLAN_TOKEN')).toBeUndefined();
    } finally {
      __setConfigValueForTest('flags.chatgpt_sign_in', false);
      __setConfigValueForTest('flags.agent_profiles', false);
    }
  });
});
