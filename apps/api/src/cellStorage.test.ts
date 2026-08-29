// A cell's storage settings come from the host, not the caller. These tests are
// about the second half of that sentence — what happens when the caller tries
// anyway. See infra/celld/CREDENTIALS.md.
import { test, expect, describe } from 'bun:test';
import {
  rejectedCellEnvKeys, storageIsHostManaged, TEMPLATE_RECOVERABLE_RUNTIMES,
  CELL_MANAGED_ENV_KEYS, CELL_CREDENTIAL_ENV_KEYS, CELL_REDIRECT_ENV_KEYS, CELL_CORRECTNESS_ENV_KEYS } from './cellStorage';
import { RUNTIMES, BACKUP_ELIGIBLE_RUNTIMES } from './runtimes';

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

test('every managed key is one of the three named groups, and none is duplicated', () => {
  expect(CELL_MANAGED_ENV_KEYS.length).toBe(
    CELL_CREDENTIAL_ENV_KEYS.length + CELL_REDIRECT_ENV_KEYS.length + CELL_CORRECTNESS_ENV_KEYS.length);
  expect(new Set(CELL_MANAGED_ENV_KEYS).size).toBe(CELL_MANAGED_ENV_KEYS.length);
});

test('a cell may not switch off the check that stops two nodes owning it', () => {
  // celld refuses to start against a bucket that does not enforce conditional
  // writes, and names the stake itself: "two nodes can own one cell". Skipping
  // that probe is a route to two writers on one SQLite database — corruption,
  // not merely loss — so it is not a trade a tenant makes on the platform's
  // behalf.
  expect(rejectedCellEnvKeys('cell', { CELLD_STORAGE_PROBE: '0' })).toEqual(['CELLD_STORAGE_PROBE']);
});

test('durability knobs that only lose the TENANT\'S OWN data are NOT refused', () => {
  // The line is whether a setting can corrupt state, not whether it can lose it.
  // CELLD_OUTPUT_GATE removes the durability wait; CELLD_DURABILITY picks the
  // ack tier. Both trade the tenant's latency against the tenant's data, which
  // is theirs to trade — documented in the runbook rather than forbidden.
  expect(rejectedCellEnvKeys('cell', { CELLD_OUTPUT_GATE: '0' })).toEqual([]);
  expect(rejectedCellEnvKeys('cell', { CELLD_DURABILITY: 'bucket' })).toEqual([]);
  expect(rejectedCellEnvKeys('cell', { CELLD_NODES: '2' })).toEqual([]);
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

// ── the template a cell must run ────────────────────────────────────────────

import { cellTemplateRefusal, cellTemplateAllowlist } from './cellStorage';

test('a microVM takes any template — this constrains only host-managed runtimes', () => {
  expect(cellTemplateRefusal('microvm', 'ubuntu-22')).toBeNull();
  expect(cellTemplateRefusal(undefined, 'anything')).toBeNull();
  expect(cellTemplateRefusal('microvm', null)).toBeNull();
});

test('a cell requires a template that actually runs a cell runner', () => {
  expect(cellTemplateRefusal('cell', 'pt-celld')).toBeNull();
  const r = cellTemplateRefusal('cell', 'ubuntu-22');
  expect(r).toBeTruthy();
  expect(r).toContain('ubuntu-22');
  expect(r).toContain('pt-celld');
});

test('a missing template is refused too — the quiet failure is the dangerous one', () => {
  // Without this, the box boots, reports running, and answers nothing on its
  // port, while the registry advertises capabilities nothing implements.
  expect(cellTemplateRefusal('cell', null)).toBeTruthy();
  expect(cellTemplateRefusal('cell', '   ')).toBeTruthy();
});

test('an org-scoped inline build of the right template is accepted', () => {
  // Inline builds are named org_X__<name>; comparing only the whole string
  // would refuse a legitimate per-org build of the very template we require.
  expect(cellTemplateRefusal('cell', 'org_ABC__pt-celld')).toBeNull();
});

test('it is an ALLOWLIST, not a substring match', () => {
  // "does the name contain celld" is guessable by any caller who names their
  // template my-celld-thing. The point is to know, not to hope.
  for (const name of ['my-celld-thing', 'pt-celld-evil', 'celld', 'pt-celldx']) {
    expect(cellTemplateRefusal('cell', name), name).toBeTruthy();
  }
});

test('the allowlist is operator-configurable and defaults to pt-celld', () => {
  const prev = process.env.PT_CELL_TEMPLATES;
  try {
    delete process.env.PT_CELL_TEMPLATES;
    expect(cellTemplateAllowlist()).toEqual(['pt-celld']);
    process.env.PT_CELL_TEMPLATES = 'pt-celld, pt-celld-next ,';
    expect(cellTemplateAllowlist()).toEqual(['pt-celld', 'pt-celld-next']);
    expect(cellTemplateRefusal('cell', 'pt-celld-next')).toBeNull();
    process.env.PT_CELL_TEMPLATES = '   ';
    expect(cellTemplateAllowlist()).toEqual(['pt-celld']);
  } finally {
    if (prev === undefined) delete process.env.PT_CELL_TEMPLATES;
    else process.env.PT_CELL_TEMPLATES = prev;
  }
});

// ── the operator gate ───────────────────────────────────────────────────────

import { K, cfgBool } from './config';

test('the cell runtime is OFF by default, and that default IS the decision', () => {
  // `cell` is status:'available' in the registry and every host with PT_S3_*
  // advertises the isolate runner. Without this flag a deploy would make cells
  // creatable the moment anyone built a template named pt-celld — a gate by
  // accident. This is the gate by design, and it fails closed.
  expect(K.CELL_RUNTIME).toBe('flags.cell_runtime_enabled');
  expect(cfgBool(K.CELL_RUNTIME)).toBe(false);
});

test('the gate keys off the same predicate the storage rules do', () => {
  // One notion of "this runtime is host-managed", so a second isolate-backed
  // runtime cannot arrive gated for storage but ungated for creation.
  expect(storageIsHostManaged('cell')).toBe(true);
  expect(storageIsHostManaged('microvm')).toBe(false);
});

// restorePhantomReaped walks a reaped sandbox back by restoring its BACKUP
// IMAGE and requires backup_s3_key. A runtime whose storage the host manages
// never has one — the backup sweep is restricted to runtimes declaring
// `snapshot` — so it was never a candidate and stayed down until a human
// recreated it. recreateHostManagedReaped covers exactly that set.
describe('TEMPLATE_RECOVERABLE_RUNTIMES', () => {
  test('is the host-managed-storage set, derived not hand-listed', () => {
    for (const key of Object.keys(RUNTIMES)) {
      expect(TEMPLATE_RECOVERABLE_RUNTIMES.includes(key)).toBe(storageIsHostManaged(key));
    }
  });

  test('contains cell — the runtime that has no backup to restore from', () => {
    expect(TEMPLATE_RECOVERABLE_RUNTIMES).toContain('cell');
  });

  test('excludes microvm, whose state IS the rootfs and which restores from a backup', () => {
    expect(TEMPLATE_RECOVERABLE_RUNTIMES).not.toContain('microvm');
    expect(storageIsHostManaged('microvm')).toBe(false);
  });

  // The two sets must not overlap: a runtime is either restored from an image
  // or booted fresh, never both, or two recovery paths race for one row.
  test('is disjoint from the runtimes the backup sweep covers', () => {
    for (const k of TEMPLATE_RECOVERABLE_RUNTIMES) {
      expect(BACKUP_ELIGIBLE_RUNTIMES).not.toContain(k);
    }
  });
});
