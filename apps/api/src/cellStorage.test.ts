// A cell's storage settings come from the host, not the caller. These tests are
// about the second half of that sentence — what happens when the caller tries
// anyway. See infra/celld/CREDENTIALS.md.
import { test, expect, describe } from 'bun:test';
import {
  rejectedCellEnvKeys, celldRefusedEnvKeys, CELLD_REMOVED_ENV_KEYS, templateCelldVersion, templateRefusesRemovedCelldEnv, storageIsHostManaged, TEMPLATE_RECOVERABLE_RUNTIMES,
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

// celld 0.6.2 exits at startup with any of these set — even to "" — so a cell
// created with one boots, restarts celld every lease, and never serves. The
// list mirrors crates/celld/env_vars.rs at the pinned tag.
test('what celld refuses to start with is refused at create, with what to do instead', () => {
  const got = celldRefusedEnvKeys('cell', {
    CELLD_VAR_KORTIX_SESSION_ID: 's1', CELLD_OUTPUT_GATE: '0', CELLD_VARS_FILE: '', CELLD_IDLE_EVICT_S: '60', PLAIN: 'x',
  });
  expect(got.map((r) => r.key)).toEqual(['CELLD_OUTPUT_GATE', 'CELLD_VARS_FILE', 'CELLD_VAR_KORTIX_SESSION_ID']);
  // The one users hit names the binding it would have become.
  expect(got.find((r) => r.key === 'CELLD_VAR_KORTIX_SESSION_ID')!.instead).toContain('env.KORTIX_SESSION_ID');
  expect(got.every((r) => r.instead.length > 0)).toBe(true);
});

test('celld\'s refusals are exact-case and cell-only, as celld itself compares them', () => {
  expect(celldRefusedEnvKeys('cell', { celld_var_x: '1', Celld_Output_Gate: '0' })).toEqual([]);
  expect(celldRefusedEnvKeys('microvm', { CELLD_VAR_X: '1' })).toEqual([]);
  expect(celldRefusedEnvKeys('cell', null)).toEqual([]);
});

test('the removed list matches the pinned celld exactly', async () => {
  // Read from the binary's source of truth would be better; the next best is
  // pinning the count, so adding or dropping a name is a deliberate edit here
  // and in the spec's version bump together.
  expect(Object.keys(CELLD_REMOVED_ENV_KEYS).length).toBe(20);
  const spec = await Bun.file(new URL('../../../infra/celld/pt-celld.spec.json', import.meta.url)).json();
  expect(JSON.stringify(spec)).toContain('celld 0.6.3');
});

test('the refusal follows the celld the template pins: 0.3.0 still reads CELLD_VAR_*, 0.5+ stops on it', async () => {
  const spec = await Bun.file(new URL('../../../infra/celld/pt-celld.spec.json', import.meta.url)).json();
  expect(templateCelldVersion(spec)).toEqual([0, 6, 3]);
  expect(templateRefusesRemovedCelldEnv(spec)).toBe(true);
  // The v0.3.0 spec as dev's kortix-pi-cell cells were built from it.
  const old = { steps: [{ op: 'run', cmd: 'set -eu; V=v0.3.0; SHA=25385ab5; curl …; celld --version | grep -qx "celld 0.3.0"' }] };
  expect(templateCelldVersion(old)).toEqual([0, 3, 0]);
  expect(templateRefusesRemovedCelldEnv(old)).toBe(false);
  expect(templateRefusesRemovedCelldEnv({ steps: [{ op: 'run', cmd: 'V=v0.5.0;' }] })).toBe(true);
  expect(templateRefusesRemovedCelldEnv({ steps: [{ op: 'run', cmd: 'V=v1.0.0;' }] })).toBe(true);
  // A template that pins nothing is not one this rule knows about.
  expect(templateRefusesRemovedCelldEnv(null)).toBe(false);
  expect(templateRefusesRemovedCelldEnv({ steps: [{ op: 'apt', packages: ['curl'] }] })).toBe(false);
});

test('no envVars at all is not an error', () => {
  expect(rejectedCellEnvKeys('cell', {})).toEqual([]);
  expect(rejectedCellEnvKeys('cell', null)).toEqual([]);
  expect(rejectedCellEnvKeys('cell', undefined)).toEqual([]);
});

// ── the template a cell must run ────────────────────────────────────────────

import { cellTemplateRefusal, cellTemplateAllowlist, defaultCellTemplate, celldInternalPortRefusal } from './cellStorage';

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

// WHICH TIER CAN ACTUALLY CREATE A CELL.
//
// pt-celld ships default_ram_mb = 4096, and overSpecCap() in api/sandboxes.ts
// checks the FINAL resolved spec — its own comment says it "closes the 'omit
// the spec and inherit a big template default' path". So a free-tier org that
// creates a cell without naming resources inherits 4096, exceeds the free cap
// of 2048, and is refused.
//
// The refusal names `ram_mb` and a cap. It says nothing about tiers, nothing
// about the cell runtime, and nothing about the template it came from — so the
// first person to hit it has no thread to pull.
//
// 4 GB is not arbitrary: celld caps residency off the fd limit, celld-boot.sh
// sets nofile 8192 (~1024 cells), and 4096/1024 is ~4 MB per cell. Measured at
// idle on dev a node is ~30 MB RSS, so the default is headroom for a LOADED
// node, not waste. It is the right number; it is simply above the free cap.
//
// This pins the relationship rather than the numbers in isolation: if either
// the template default or the tier table moves, whoever moved it is told which
// tier a cell now needs.
describe('the tier a cell needs', () => {
  const TIERS: Record<string, { maxCpu: number; maxRamMb: number; maxDiskGb: number }> = {
    free: { maxCpu: 2,  maxRamMb: 2048,  maxDiskGb: 10 },
    t1:   { maxCpu: 4,  maxRamMb: 4096,  maxDiskGb: 20 },
    t2:   { maxCpu: 8,  maxRamMb: 16384, maxDiskGb: 50 },
  };

  function specDefaults() {
    const { readFileSync } = require('node:fs');
    const { join } = require('node:path');
    return JSON.parse(readFileSync(
      join(import.meta.dir, '../../../infra/celld/pt-celld.spec.json'), 'utf8'));
  }

  // overSpecCap refuses on `value > cap`, so equality passes.
  const admits = (t: { maxCpu: number; maxRamMb: number; maxDiskGb: number }, s: any) =>
    s.default_cpu <= t.maxCpu && s.default_ram_mb <= t.maxRamMb && s.default_disk_gb <= t.maxDiskGb;

  test('the free tier cannot create one, and that is a documented consequence', () => {
    expect(admits(TIERS.free, specDefaults())).toBe(false);
  });

  test('t1 is the smallest tier that can — if this moves, say so in README.md', () => {
    const s = specDefaults();
    expect(admits(TIERS.t1, s)).toBe(true);
    expect(admits(TIERS.free, s)).toBe(false);
  });

  test('the template asks for exactly what its residency cap implies', () => {
    const s = specDefaults();
    // nofile 8192 => ~1024 resident cells; 4 MB each.
    expect(s.default_ram_mb).toBe(4096);
  });
});

test('a cell created without a template gets the managed runner template', () => {
  // The dashboard's cell form has no template picker: a cell runs the managed
  // runner. Without this default, create fell through to pt-base and refused it.
  const prev = process.env.PT_CELL_TEMPLATES;
  try {
    delete process.env.PT_CELL_TEMPLATES;
    expect(defaultCellTemplate('cell', undefined, undefined)).toBe('pt-celld');
    expect(defaultCellTemplate('cell', '  ', undefined)).toBe('pt-celld');
    process.env.PT_CELL_TEMPLATES = 'org-celld, pt-celld';
    expect(defaultCellTemplate('cell', null, undefined)).toBe('org-celld');
  } finally {
    if (prev === undefined) delete process.env.PT_CELL_TEMPLATES; else process.env.PT_CELL_TEMPLATES = prev;
  }
});

test('the cell default never overrides a choice, and never touches a microVM', () => {
  expect(defaultCellTemplate('cell', 'pt-celld', undefined)).toBeNull();
  expect(defaultCellTemplate('cell', 'ubuntu-22', undefined)).toBeNull();   // still refused later, by name
  expect(defaultCellTemplate('cell', undefined, { base: 'ubuntu' })).toBeNull();
  expect(defaultCellTemplate('microvm', undefined, undefined)).toBeNull();
  expect(defaultCellTemplate(undefined, undefined, undefined)).toBeNull();
});

// celld's internal listener (operator API: /do/<id>, /shutdown, /evict — no
// authentication) must never be published by an expose.
describe('celldInternalPortRefusal', () => {
  test('refuses both internal listener ports on a cell, naming the port', () => {
    for (const p of [8090, 8091]) {
      const why = celldInternalPortRefusal('cell', [p]);
      expect(why).toContain(String(p));
      expect(why).toContain('internal listener');
    }
    expect(celldInternalPortRefusal('cell', [8080, 8090])).toContain('8090');
  });
  test('leaves the Worker port and every non-cell runtime alone', () => {
    expect(celldInternalPortRefusal('cell', [8080])).toBeNull();
    expect(celldInternalPortRefusal('cell', [])).toBeNull();
    expect(celldInternalPortRefusal('microvm', [8090])).toBeNull();
    expect(celldInternalPortRefusal(null, [8090])).toBeNull();
  });
});

// CELLD_TTL_MS: tunable, within bounds (cellStorage.ts celldEnvValueRefusal).
test('CELLD_TTL_MS below the floor, above the ceiling or not a whole number is refused for a cell', () => {
  const { celldEnvValueRefusal } = require('./cellStorage');
  for (const v of ['1', '2999', '600001', '5s', '-5000', '3000.5', '']) {
    expect(celldEnvValueRefusal('cell', { CELLD_TTL_MS: v }), `CELLD_TTL_MS=${v}`).not.toBeNull();
  }
  for (const v of ['3000', '5000', '10000', '600000']) {
    expect(celldEnvValueRefusal('cell', { CELLD_TTL_MS: v }), `CELLD_TTL_MS=${v}`).toBeNull();
  }
  expect(celldEnvValueRefusal('cell', { CELLD_TTL_MS: null }), 'a PATCH removing it').toBeNull();
  expect(celldEnvValueRefusal('cell', { OTHER: '1' })).toBeNull();
  expect(celldEnvValueRefusal('microvm', { CELLD_TTL_MS: '1' }), 'not a cell: not celld').toBeNull();
});

test('every celld knob that ticks against the bucket has a floor', () => {
  const { celldEnvValueRefusal } = require('./cellStorage');
  for (const k of ['CELLD_WAKER_TICK_MS', 'CELLD_REBALANCE_INTERVAL_MS', 'CELLD_PRESENCE_HEARTBEAT_MS']) {
    expect(celldEnvValueRefusal('cell', { [k]: '1' }), `${k}=1`).not.toBeNull();
    expect(celldEnvValueRefusal('cell', { [k]: '60000' }), `${k}=60000`).toBeNull();
  }
  expect(celldEnvValueRefusal('cell', { CELLD_REBALANCE_INTERVAL_MS: '0' }), 'rebalancing off').toBeNull();
  expect(celldEnvValueRefusal('cell', { CELLD_WAKER_TICK_MS: '0' }), 'the waker has no off switch').not.toBeNull();
});
