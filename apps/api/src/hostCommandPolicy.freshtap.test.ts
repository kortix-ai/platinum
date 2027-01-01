// Egress-policy replay on every fresh-TAP host command.
//
// THE BUG THIS FENCES: a per-sandbox egress policy lives in
// `sandboxes.metadata.network` and is enforced by a per-sandbox nft chain keyed
// on the sandbox's TAP. The host's teardownTAP deletes that chain along with
// the interface, so every transition that hands the sandbox a NEW TAP has to
// carry the policy in the command payload. Any that doesn't returns a
// locked-down sandbox to fully open egress — silently, while the control plane
// keeps reporting the restrictive policy.
//
// It was carried by hand at three call sites out of a dozen. /restore, /clone,
// /fork, /resize, restore-from-backup, the migration ROLLBACK, and the
// reconciler's failover + restore-retry all shipped without it.
//
// The fix is structural, so the tests are too. Rather than assert "these N call
// sites remember", they assert the two properties that make forgetting
// impossible:
//   1. enqueueHostCommand splices the policy in itself, for every op classified
//      fresh-TAP. No call site has to know.
//   2. OP_TAP_CLASS is exhaustive over every op the CP enqueues, checked by
//      scanning the source — a new op is a test failure until it is classified
//      — and an unclassified op is treated as fresh-TAP anyway (fail closed).
//
// Run: cd apps/api && bun test src/hostCommandPolicy.freshtap.test.ts
import { test, expect, describe, mock, beforeEach } from 'bun:test';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

// ── stub DB ─────────────────────────────────────────────────────────────────
// `execute` answers the sandbox-row lookup; `select` answers the binding /
// secret lookups the derived transform rules come from; `insert().values()`
// captures the row that would have gone into host_commands.
let sbxRow: {
  metadata: unknown;
  hasLiveSecrets?: boolean;
  secretPolicyV?: number;
} | null = null;
let lookups = 0;
let enqueued: any = null;
/** Live bindings + their secrets for the sandbox under test. Empty by default,
 *  so every pre-existing assertion below is about a sandbox with no credentials
 *  and the replay must be byte-identical to the stored policy. */
let bindingRows: Array<{ id: string; secretId: string; placeholder: string }> = [];
let secretRows: Array<{ id: string; allow: string[]; headers: string[] }> = [];

/** Which table a select() is against, from the drizzle table object. */
const tableOf = (t: any) => t?.[Symbol.for('drizzle:Name')] ?? t?._?.name ?? '';

const stubSelect = () => {
  const st: any = { table: null };
  const run = async () => {
    const name = tableOf(st.table);
    if (name === 'sandbox_secret_bindings') return bindingRows;
    if (name === 'org_secrets') return secretRows;
    throw new Error(`freshtap stub: unexpected select from ${JSON.stringify(name)}`);
  };
  const b: any = {
    from(t: any) { st.table = t; return b; },
    where(_w: any) { return b; },
    limit(_n: number) { return b; },
    then(res: any, rej: any) { return run().then(res, rej); },
  };
  return b;
};

const stubDb = {
  execute: async (_q: unknown) => {
    lookups++;
    return sbxRow ? [{
      hasLiveSecrets: bindingRows.length > 0,
      secretPolicyV: 2,
      ...sbxRow,
    }] : [];
  },
  select: stubSelect,
  insert: (_t: unknown) => ({ values: async (v: any) => { enqueued = v; } }),
};
mock.module('./db/client', () => ({ db: stubDb }));

const { enqueueHostCommand, OP_TAP_CLASS, isFreshTapOp, policyFor, VOL_BOOT_OPS } = await import('./hostCommandPolicy');
const { normalizeNetwork, toHostPayload, ALL_TRAFFIC } = await import('./api/network');

const LOCKED = normalizeNetwork({ allowInternetAccess: false })!;
const WIRE = toHostPayload('sbx_1', LOCKED);

beforeEach(() => {
  sbxRow = { metadata: { network: LOCKED } };
  lookups = 0; enqueued = null;
  bindingRows = []; secretRows = [];
});

const enqueue = async (op: string, payload: any = { sandboxId: 'sbx_1' }, tx?: any) =>
  enqueueHostCommand({ hostId: 'h1', sandboxId: 'sbx_1', op, payload }, tx);

// ── 1. the replay itself ────────────────────────────────────────────────────

const FRESH_TAP_OPS = Object.entries(OP_TAP_CLASS)
  .filter(([, k]) => k === 'fresh-tap').map(([op]) => op);

describe('every fresh-TAP op carries the stored policy', () => {
  // One test per op, named after it, so a regression names the broken path.
  for (const op of FRESH_TAP_OPS) {
    test(op, async () => {
      await enqueue(op);
      expect(enqueued.payload.egress).toEqual(WIRE);
      // Deny-all really made it onto the wire — not just "some egress key".
      expect(enqueued.payload.egress.deny).toEqual([ALL_TRAFFIC]);
      expect(enqueued.payload.egress.mode).toBe('deny'); // legacy view for un-rolled hosts
    });
  }

  test('the ops the audit found bare are all covered', () => {
    // The concrete paths that shipped without a policy, by the op each enqueues:
    //   POST /:id/restore              → sandbox.restore
    //   POST /:id/clone                → sandbox.clone
    //   POST /:id/fork                 → sandbox.clone
    //   POST /:id/resize (cold boot)   → sandbox.resize_boot
    //   POST /:id/restore-from-backup  → sandbox.restore_from_backup
    //   migrateSandbox rollback        → sandbox.start
    //   reconciler failover + retries  → sandbox.restore_from_backup / sandbox.create
    for (const op of ['sandbox.restore', 'sandbox.clone', 'sandbox.resize_boot',
                      'sandbox.restore_from_backup', 'sandbox.start', 'sandbox.create']) {
      expect(isFreshTapOp(op), `${op} must be classified fresh-TAP`).toBe(true);
    }
  });

  test('the payload the caller built is preserved alongside the policy', async () => {
    await enqueue('sandbox.start', { sandboxId: 'sbx_1', snapRefs: { memManifestKey: 'k' } });
    expect(enqueued.payload.snapRefs).toEqual({ memManifestKey: 'k' });
    expect(enqueued.payload.sandboxId).toBe('sbx_1');
    expect(enqueued.payload.egress).toEqual(WIRE);
  });

  test('a legacy {mode,cidrs} row is replayed as the canonical policy', async () => {
    sbxRow = { metadata: { egress: { mode: 'deny', cidrs: ['1.1.1.1/32'] } } };
    await enqueue('sandbox.restore');
    expect(enqueued.payload.egress.deny).toEqual([ALL_TRAFFIC]);
    expect(enqueued.payload.egress.allow).toEqual(['1.1.1.1/32']);
  });

  test('a sandbox with NO policy gets no egress key at all', async () => {
    // Not an empty policy: an `egress` carrying empty lists would flush the
    // chain on the host, which is a different (and wrong) instruction.
    sbxRow = { metadata: { clonedFrom: 'sbx_0' } };
    await enqueue('sandbox.start');
    expect(enqueued.payload).toEqual({ sandboxId: 'sbx_1' });
    expect('egress' in enqueued.payload).toBe(false);
  });

  test('a row that has vanished mid-flight enqueues without inventing a policy', async () => {
    sbxRow = null;
    await enqueue('sandbox.start');
    expect(enqueued.payload).toEqual({ sandboxId: 'sbx_1' });
  });

  test('an explicit caller-supplied policy is left untouched', async () => {
    // POST /v1/sandboxes applies the REQUEST's policy at create time; its bytes
    // are authoritative and must not be second-guessed from the row.
    const mine = toHostPayload('sbx_1', normalizeNetwork({ network: { denyOut: ['9.9.9.9/32'] } })!);
    await enqueue('sandbox.create', { sandboxId: 'sbx_1', egress: mine });
    expect(enqueued.payload.egress).toEqual(mine);
    expect(lookups).toBe(1); // capability still has to be proven
  });

  test('a fresh-TAP command is refused when its host cannot carry live secrets', async () => {
    bindingRows = [{
      id: 'sb_1', secretId: 'sec_1',
      placeholder: 'pt_secret_ABCDEFGHJKMNPQRSTVWXYZ0123',
    }];
    sbxRow = {
      metadata: { network: LOCKED },
      hasLiveSecrets: true,
      secretPolicyV: 0,
    };
    await expect(enqueue('sandbox.start')).rejects.toThrow('secret_policy_v');
    expect(enqueued).toBeNull();
  });

  test('an explicit create policy cannot bypass the fresh-TAP secrets gate', async () => {
    sbxRow = {
      metadata: { network: LOCKED },
      hasLiveSecrets: true,
      secretPolicyV: 0,
    };
    await expect(enqueue('sandbox.create', {
      sandboxId: 'sbx_1',
      egress: WIRE,
    })).rejects.toThrow('secret_policy_v');
    expect(enqueued).toBeNull();
  });

  test('the lookup runs on the caller\'s transaction, not a second connection', async () => {
    // POST /v1/sandboxes inserts the sandbox row and enqueues in ONE tx: reading
    // off `db` would miss the policy it just wrote.
    let txLookups = 0;
    const tx = {
      execute: async () => { txLookups++; return [{ metadata: { network: LOCKED } }]; },
      select: stubSelect,
      insert: () => ({ values: async (v: any) => { enqueued = v; } }),
    };
    await enqueue('sandbox.create', { sandboxId: 'sbx_1' }, tx);
    expect(txLookups).toBe(1);
    expect(lookups).toBe(0);
    expect(enqueued.payload.egress).toEqual(WIRE);
  });

  test('a DB failure fails the enqueue instead of booting the sandbox open', async () => {
    const boom = {
      execute: async () => { throw new Error('connection reset'); },
      select: stubSelect,
      insert: () => ({ values: async () => { enqueued = 'INSERTED'; } }),
    };
    await expect(enqueue('sandbox.start', { sandboxId: 'sbx_1' }, boom)).rejects.toThrow('connection reset');
    expect(enqueued).toBeNull(); // nothing queued — a start that can't prove the policy doesn't run
  });
});

describe('no-TAP ops are left alone', () => {
  // sandbox.stop/pause DO read the sandbox row, for an unrelated reason: their
  // visibility timeout is derived from the guest's ramMb so the reconciler cannot
  // reap a host that is legitimately inside the UFFD prefault wait (see
  // hostCommandPolicy.stopVisibility.test.ts). That read is not the egress replay
  // and must not become it — the payload assertion below still applies to them.
  //
  // sandbox.backup/archive read it for the mirror of that reason: both end in a
  // whole-rootfs S3 upload whose budget is sized from the object, so their
  // deadline has to be too or the reaper fires mid-upload (S3_OFFLOAD_OPS).
  //
  // sandbox.delete reads whether the sandbox has a read/write volume mount: its
  // final commit runs inside the delete, which then needs more time.
  const READS_SANDBOX_ROW = new Set([
    'sandbox.stop', 'sandbox.pause', 'sandbox.backup', 'sandbox.archive', 'sandbox.delete',
  ]);
  for (const op of ['sandbox.stop', 'sandbox.delete', 'sandbox.exec', 'sandbox.snapshot',
                    'sandbox.archive', 'sandbox.unarchive', 'sandbox.backup', 'sandbox.egress_policy']) {
    test(op, async () => {
      await enqueue(op);
      expect('egress' in enqueued.payload).toBe(false);
      // No EGRESS lookup either: sandbox.exec is a hot path and must not grow
      // a query per call.
      expect(lookups).toBe(READS_SANDBOX_ROW.has(op) ? 1 : 0);
    });
  }

  test('host-scoped commands (sandboxId null) never look a sandbox up', async () => {
    await enqueueHostCommand({ hostId: 'h1', sandboxId: null, op: 'template.build_from_spec', payload: { name: 't' } });
    expect(lookups).toBe(0);
    expect(enqueued.payload).toEqual({ name: 't' });
  });
});

// ── 1b. org-secret transform rules ride along, DERIVED from the live rows ────
//
// The control plane is not a writer of `metadata.network.rules`: that field is
// the TENANT's, and POST /v1/sandboxes/:id/network replaces it wholesale. The
// rules that carry a binding's placeholder are derived from
// sandbox_secret_bindings ⋈ org_secrets at PUSH time, which is what makes them
// survive a tenant policy edit, disappear on unbind, and be present on the very
// first boot of a sandbox that was bound while it was still provisioning.

describe('binding-derived transform rules are merged into every fresh-TAP replay', () => {
  const BOUND = () => {
    bindingRows = [{ id: 'sb_1', secretId: 'sec_1', placeholder: 'pt_secret_ABCDEFGHJKMNPQRSTVWXYZ0123' }];
    secretRows = [{ id: 'sec_1', allow: ['api.stripe.com'], headers: ['authorization'] }];
  };
  /** A tenant policy with NO rules of its own — exactly what a POST /:id/network
   *  that edits only CIDRs leaves on the row. */
  const TENANT_ONLY = normalizeNetwork({
    network: { allowOut: ['api.stripe.com', '9.9.9.9'], denyOut: [ALL_TRAFFIC] },
  })!;

  test('the placeholder is on the wire even though the stored policy has no rules', async () => {
    sbxRow = { metadata: { network: TENANT_ONLY } };
    BOUND();
    await enqueue('sandbox.start');
    const rules = enqueued.payload.egress.rules as Array<{ host: string; headers: Record<string, string> }>;
    expect(rules).toEqual([{ host: 'api.stripe.com', headers: { authorization: 'pt_secret_ABCDEFGHJKMNPQRSTVWXYZ0123' } }]);
    // Substitution needs TLS terminated, so the proxy is forced on regardless of
    // what the tenant's own policy said.
    expect(enqueued.payload.egress.proxy).toBe(true);
    // ...and the tenant's own fields are carried through untouched.
    expect(enqueued.payload.egress.deny).toEqual([ALL_TRAFFIC]);
    expect(enqueued.payload.egress.allow).toEqual(['9.9.9.9/32']);
    expect(enqueued.payload.egress.domains).toEqual(['api.stripe.com']);
  });

  test('a bind made while the sandbox was provisioning is armed by its FIRST boot', async () => {
    sbxRow = { metadata: { network: TENANT_ONLY } };
    BOUND();
    await enqueue('sandbox.create');
    expect(JSON.stringify(enqueued.payload.egress.rules)).toContain('pt_secret_ABCDEFGHJKMNPQRSTVWXYZ0123');
  });

  test('a revoked binding contributes nothing — the replay is the stored policy verbatim', async () => {
    sbxRow = { metadata: { network: TENANT_ONLY } };
    bindingRows = []; secretRows = [];      // revoked ⇒ not selected
    await enqueue('sandbox.start');
    // Byte-identical to the stored policy, which is the property the whole
    // replay rests on: an unbound sandbox must not pay for this feature.
    expect(enqueued.payload.egress).toEqual(toHostPayload('sbx_1', TENANT_ONLY));
    expect(enqueued.payload.egress.rules).toEqual([]);
  });

  test('a derived rule MERGES with a tenant rule for the same host instead of replacing it', async () => {
    sbxRow = { metadata: { network: normalizeNetwork({ network: {
      allowOut: ['api.stripe.com'], denyOut: [ALL_TRAFFIC],
      rules: { 'api.stripe.com': [{ transform: { headers: { 'x-tenant': 'v' } } }] },
    } })! } };
    BOUND();
    await enqueue('sandbox.start');
    const rule = (enqueued.payload.egress.rules as any[]).find((r) => r.host === 'api.stripe.com');
    expect(Object.keys(rule.headers).sort()).toEqual(['authorization', 'x-tenant']);
  });

  test('a sandbox with no stored policy replays an internal open transform overlay', async () => {
    // The tenant still owns no policy. The fresh-TAP payload nevertheless needs
    // a rule-only proxy policy or start/resume/migration would silently lose the
    // binding until an out-of-band re-push happened.
    sbxRow = { metadata: {} };
    BOUND();
    await enqueue('sandbox.start');
    expect(enqueued.payload.egress).toMatchObject({ deny: [], domains: [], allowDns: [], proxy: true });
    expect(enqueued.payload.egress.rules).toEqual([
      { host: 'api.stripe.com', headers: { authorization: 'pt_secret_ABCDEFGHJKMNPQRSTVWXYZ0123' } },
    ]);
  });

  test('no-TAP ops still cost no queries at all, bindings or not', async () => {
    BOUND();
    await enqueue('sandbox.exec');
    expect(lookups).toBe(0);
    expect('egress' in enqueued.payload).toBe(false);
  });
});

// ── 2. the guarantee: a new op cannot silently forget ───────────────────────

/** Include terminal enqueue helpers and the spawn route's selected enqueue.
 * enqueueBoot chooses ordinary enqueue or enqueueSpawnAndCommit; both build
 * their command through the same policy path and must be scanned alike. */
function enqueuedOps(src: string): string[] {
  const found = new Set<string>();
  // An object literal must immediately follow the call. Imports, comments
  // naming a helper, and computed re-enqueues must not consume a later op.
  for (const call of src.matchAll(/\b(?:enqueueHostCommand|enqueueSpawnAndCommit|enqueueDeleteWithTombstone|enqueueBoot)\s*\(\s*\{/g)) {
    const m = /\bop:\s*([^,\n]+)/.exec(src.slice(call.index, call.index + 900));
    if (!m) continue;
    for (const lit of m[1].match(/'[^']+'|"[^"]+"/g) ?? []) found.add(lit.slice(1, -1));
  }
  return [...found];
}

describe('OP_TAP_CLASS is exhaustive and fails closed', () => {
  test('the scanner covers direct, terminal and selected enqueues, including unknown ops', () => {
    for (const helper of ['enqueueHostCommand', 'enqueueSpawnAndCommit', 'enqueueDeleteWithTombstone', 'enqueueBoot']) {
      expect(enqueuedOps(`${helper}({ op: useRestore ? 'sandbox.restore_clone' : 'sandbox.create', payload: {} }, tx)`))
        .toEqual(['sandbox.restore_clone', 'sandbox.create']);
      // Do not filter through the classification table: a new, unclassified
      // operation must reach the exhaustive check and fail there.
      expect(enqueuedOps(`${helper}({ op: 'sandbox.unclassified_probe', payload: {} }, tx)`))
        .toEqual(['sandbox.unclassified_probe']);
      expect(OP_TAP_CLASS['sandbox.unclassified_probe']).toBeUndefined();
    }
  });

  test('the scanner ignores bare helper mentions and computed re-enqueues', () => {
    expect(enqueuedOps(`
      // enqueueHostCommand prepares the row.
      import { enqueueSpawnAndCommit } from './hostCommandPolicy';
      const other = { op: 'rw' };
      enqueueBoot(existingArgs, tx);
      enqueueHostCommand({ op: row.op as string, payload: {} }, tx);
    `)).toEqual([]);
  });
  test('an UNCLASSIFIED op is treated as fresh-TAP and gets the policy', async () => {
    // The fail-closed default. A superfluous `egress` field is inert on the
    // host (its payload structs ignore unknown JSON keys); a missing one is a
    // live security hole. So the unknown case picks the harmless mistake.
    expect(OP_TAP_CLASS['sandbox.teleport']).toBeUndefined();
    expect(isFreshTapOp('sandbox.teleport')).toBe(true);
    await enqueue('sandbox.teleport');
    expect(enqueued.payload.egress).toEqual(WIRE);
  });

  test('every op with a queue policy is also classified for TAP', () => {
    // policyFor's table and this one describe the same op universe; drift
    // between them is how an op gets half-registered.
    const POLICY_OPS = Object.keys(
      (readFileSync(join(import.meta.dir, 'hostCommandPolicy.ts'), 'utf8')
        .match(/'[a-z0-9_.\-]+':\s*\{ visibilityTimeoutS/g) ?? [])
        .reduce((acc: any, s: string) => (acc[s.split("'")[1]] = 1, acc), {}),
    );
    expect(POLICY_OPS.length).toBeGreaterThan(30); // the scan found the table
    for (const op of POLICY_OPS) {
      expect(OP_TAP_CLASS[op], `${op} has a queue policy but no TAP classification`).toBeDefined();
    }
    expect(policyFor('sandbox.start').visibilityTimeoutS).toBe(180); // scan sanity
  });

  test('every op enqueued anywhere in the source is classified', () => {
    // THE GUARD. Scans every enqueue call site in apps/api/src and
    // requires its op to be listed in OP_TAP_CLASS. Adding a new host op — a
    // fresh-TAP one above all — fails here until somebody has decided, in
    // writing, whether it needs the policy.
    const found = new Set<string>();
    for (const file of sources()) {
      const src = readFileSync(file, 'utf8');
      // Computed re-enqueues have no literal: their operation was classified
      // when first queued. Literal ternary arms must both remain visible.
      for (const op of enqueuedOps(src)) found.add(op);
    }
    // The scanner works (a broken one would pass this test vacuously).
    expect(found.size).toBeGreaterThan(20);
    for (const op of ['sandbox.create', 'sandbox.restore_clone', 'sandbox.start', 'sandbox.restore',
                      'sandbox.clone', 'sandbox.resize_boot', 'sandbox.restore_from_backup', 'sandbox.stop']) {
      expect(found.has(op), `scanner missed ${op}`).toBe(true);
    }
    for (const op of [...found]) {
      expect(OP_TAP_CLASS[op],
        `host op '${op}' is enqueued but not classified in OP_TAP_CLASS (hostCommandPolicy.ts). ` +
        `If it boots a guest it is fresh-TAP and MUST replay the egress policy.`).toBeDefined();
    }
  });

  test('the replay has exactly one implementation', () => {
    // egressPayload is the splice. If a call site starts hand-rolling it again
    // the centralization has been undone and the next op will forget.
    //
    // Three files may name it, and only three:
    //   network.ts           defines it
    //   hostCommandPolicy.ts splices it into every fresh-TAP command
    //   hosts.ts             ANSWERS it, verbatim, to the host-agent's restart
    //                        recovery fetch (POST /:id/egress-policies). That
    //                        endpoint re-applies the same nft chain the splice
    //                        applies, so it must emit the same bytes — calling
    //                        egressPayload is exactly what this fence wants,
    //                        and re-deriving the shape there is precisely the
    //                        drift it exists to catch.
    const callers = sources()
      .filter((f) => /egressPayload/.test(readFileSync(f, 'utf8')))
      .map((f) => f.slice(API_ROOT.length + 1));
    expect(callers.sort()).toEqual(['src/api/hosts.ts', 'src/api/network.ts', 'src/hostCommandPolicy.ts']);
  });

  test('the binding-rule MERGE has exactly one implementation', () => {
    // Same discipline, one layer in. `withDerivedRules` is where a binding's
    // transform rule is composed onto the tenant's policy AND where the host
    // parser's per-host caps are enforced. A second copy is how the caps drift,
    // and a caller that hand-rolls the merge is how a placeholder gets clobbered
    // — the exact defect derive-at-push-time removed.
    const namers = (needle: RegExp) => sources()
      .filter((f) => needle.test(readFileSync(f, 'utf8')))
      .map((f) => f.slice(API_ROOT.length + 1)).sort();

    // Defined in ONE file. Every other namer calls it to VALIDATE a change
    // before it commits, never to compose a policy for pushing — anyone wanting
    // the merged policy asks for the composition (`effectivePolicy`) instead:
    //   secrets.ts        a routing edit changes the derived rules of EVERY
    //                     sandbox the secret is bound to at once, and that whole
    //                     fan-out has to be checked against the host ceilings
    //                     before the edit commits.
    //   sandboxSecrets.ts the declarative set-replace: the diff has to be proved
    //                     expressible inside the transaction that wrote it, so a
    //                     refusal rolls the whole replace back.
    //   sandboxes.ts      create-with-secrets: the same proof, but BEFORE any
    //                     row exists — a sandbox that boots holding a policy the
    //                     host rejects wholesale fails every later start of that
    //                     sandbox, not just the credential.
    expect(namers(/withDerivedRules/)).toEqual([
      'src/api/network.ts', 'src/api/sandboxSecrets.ts', 'src/api/sandboxes.ts', 'src/api/secrets.ts',
    ]);
    // The composition (`effectivePolicy`) and the raw row reads
    // (`derivedRulesFor` / `derivedForSandbox`) are the only sanctioned entry
    // points, and only these files may use them.
    expect(namers(/effectivePolicy/)).toEqual(['src/api/network.ts', 'src/api/sandboxes.ts', 'src/api/secrets.ts']);
    expect(namers(/derivedRulesFor\b/)).toEqual(['src/api/network.ts', 'src/api/secrets.ts']);
    expect(namers(/derivedForSandbox/)).toEqual(['src/api/network.ts', 'src/api/sandboxSecrets.ts']);
    // And nothing writes a CP-authored rule into a sandbox row any more: the
    // storing path is gone, so there is no second source of truth to drift.
    expect(namers(/withBindingRules/)).toEqual([]);
  });
});

// ── 3. clone / fork inherit the parent's policy ─────────────────────────────

describe('clone and fork inherit the parent policy at row-insert time', () => {
  // A clone/fork mints a NEW row with NEW metadata, so there is nothing on it
  // to replay — the policy has to be copied from the parent when the row is
  // written. Written to the ROW (not just the clone command) so the child is
  // honest to GET /:id/network and replays it on its own later transitions.
  // The semantics are unit-tested in api/network.test.ts; here: the wiring.
  const SBX = readFileSync(join(import.meta.dir, 'api', 'sandboxes.ts'), 'utf8');

  test('the clone row copies the parent policy', () => {
    // Clone and from-snapshot insert their row in restoreSnapshotAsNewSandbox.
    const shared = SBX.slice(SBX.indexOf('async function restoreSnapshotAsNewSandbox('), SBX.indexOf('\nasync function forkRootVolumeSandbox('));
    expect(/metadata:\s*\{\s*\.\.\.meta,\s*\.\.\.inheritedNetworkMetadata\(sbx\)/.test(shared),
      'the /clone insert must spread inheritedNetworkMetadata(sbx) into the child metadata').toBe(true);
    expect(/restoreSnapshotAsNewSandbox\(c, auth, sbx, snapId, sbx\.hostId!, \{ clonedFrom: id, snapshotId: snapId \}, \{ ahead \}\)/.test(SBX),
      'the /clone route must give the shared insert its clonedFrom metadata').toBe(true);
  });

  test('the fork row copies the parent policy', () => {
    expect(/metadata:\s*\{\s*forkedFrom:[^}]*inheritedNetworkMetadata\(sbx\)/.test(SBX),
      'the /fork insert must spread inheritedNetworkMetadata(sbx) into the child metadata').toBe(true);
  });

  test('a child row then replays it like any other sandbox', async () => {
    // End-to-end of the two halves: parent policy → child metadata → the
    // sandbox.clone command the child boots from.
    const { inheritedNetworkMetadata } = await import('./api/network');
    sbxRow = { metadata: { clonedFrom: 'sbx_0', snapshotId: 'snap_0', ...inheritedNetworkMetadata({ metadata: { network: LOCKED } }) } };
    await enqueue('sandbox.clone', { sourceSandboxId: 'sbx_0', sandboxId: 'sbx_1' });
    expect(enqueued.payload.egress).toEqual(WIRE);
  });
});

/** Every non-test .ts the control plane ships — the same two roots CI's test
 *  globs use (tests.yml api-unit / api-int), so a host command enqueued from a
 *  cron script is scanned too. */
const API_ROOT = join(import.meta.dir, '..');
const sources = () => ['src', 'scripts'].flatMap((r) => walk(join(API_ROOT, r)));

function walk(dir: string): string[] {
  const out: string[] = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) { if (e.name !== 'node_modules') out.push(...walk(p)); }
    else if (e.name.endsWith('.ts') && !e.name.includes('.test.')) out.push(p);
  }
  return out;
}

// ── 3. volume mounts ride every boot of an existing guest ───────────────────
// A fresh TAP means a fresh guest, and a fresh guest has no volume device
// unless the command hands it one. sandbox.restore was missing from
// VOL_BOOT_OPS: the restored guest came up with empty directories at its mount
// paths, writes landed on the rootfs, and every mount still read `mounted`.
describe('every guest-booting op carries volume mounts', () => {
  // Ops that boot no existing sandbox's guest, each with the reason.
  const NO_VOLUMES: Record<string, string> = {
    'sandbox.restore_clone': 'warm fork off a template snapshot; no call site enqueues it',
    'sandbox.restore-from-backup': 'dead spelling; the underscore form travels',
    'sandbox.resume': 'no host handler; /resume enqueues sandbox.start',
    'sandbox.fork': 'no host handler; /fork enqueues sandbox.clone',
  };
  for (const op of FRESH_TAP_OPS.filter((o) => !(o in NO_VOLUMES))) {
    test(op, () => expect(VOL_BOOT_OPS.has(op), `${op} boots a guest but is not in VOL_BOOT_OPS`).toBe(true));
  }
});
