// Which org-wide write budget a /v1 request draws from (writeLimit.ts).
//
// The defect: one 20/s org bucket for every write, so an org's own stdin
// keystrokes were 99.3% of a week's prod refusals (170,860 of 171,989) and the
// per-sandbox guard behind it never answered. These pin the new contract.
//
// Run: cd apps/api && bun test src/writeLimit.test.ts

import { test, expect, beforeEach } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { orgWriteDecision, writeClass, orgProcIoCounters, orgExposeRefund, orgExposeDenied, orgS3WriteDecision, orgS3WriteCounters, __resetWriteLimitForTest } from './writeLimit';
import { __setConfigValueForTest } from './config';

let n = 0;
const org = () => `org_wl_${++n}_${Math.random().toString(36).slice(2, 8)}`;
const STDIN = '/v1/sandboxes/sbx_01HZZZZZZZZZZZZZZZZZZZZZZZ/processes/p_0123456789abcdef/stdin';
const CREATE = '/v1/sandboxes';
const EXPOSE = '/v1/sandboxes/sbx_x/expose';
const STOP = '/v1/sandboxes/sbx_x/stop';

beforeEach(() => {
  for (const k of ['PT_ORG_MUT_RATE', 'PT_ORG_MUT_BURST', 'PT_ORG_PROC_IO_RATE', 'PT_ORG_PROC_IO_BURST', 'PT_ORG_S3_WRITE_RATE', 'PT_ORG_S3_WRITE_BURST']) delete process.env[k];
  __resetWriteLimitForTest();
});

/** Send `perS` requests per second for `secs` seconds; return how many were refused. */
function drive(orgId: string, method: string, path: string, perS: number, secs: number, t0 = 1_000_000): number {
  let refused = 0;
  for (let i = 0; i < perS * secs; i++) {
    const now = t0 + Math.floor((i * 1000) / perS);
    if (!orgWriteDecision(orgId, method, path, now).ok) refused++;
  }
  return refused;
}

test('process I/O is classified apart from mutations', () => {
  expect(writeClass('POST', STDIN)).toBe('proc_io');
  expect(writeClass('POST', STDIN.replace('/stdin', '/resize'))).toBe('proc_io');
  expect(writeClass('POST', STDIN.replace('/stdin', '/signal'))).toBe('proc_io');
  // a compat short id and a trailing slash are still process I/O
  expect(writeClass('POST', '/v1/sandboxes/01hzzzzzzzzzzzzzzzzzzzzzzz/processes/p_ab/stdin/')).toBe('proc_io');
  // starting or killing a process is a mutation, as is everything else that writes
  expect(writeClass('POST', '/v1/sandboxes/sbx_x/processes')).toBe('mutation');
  expect(writeClass('DELETE', '/v1/sandboxes/sbx_x/processes/p_ab')).toBe('mutation');
  expect(writeClass('POST', '/v1/sandboxes/sbx_x/exec')).toBe('mutation');
  expect(writeClass('POST', CREATE)).toBe('mutation');
  expect(writeClass('PUT', '/v1/sandboxes/sbx_x/processes/p_ab/stdin')).toBe('mutation');
  expect(writeClass('GET', STDIN)).toBe('none');
});

test('stdin at 60/s on one sandbox for 5 s is never refused by an org budget', () => {
  // 3x the 20/s mutation rate: under the old single bucket this refused ~2/3.
  expect(drive(org(), 'POST', STDIN, 60, 5)).toBe(0);
});

test('mutations are still limited at 20/s sustained, burst 60 (unchanged)', () => {
  // 60/s for 5 s = 300 requests; the bucket admits 60 + ~20/s*5 = ~160.
  const refused = drive(org(), 'POST', CREATE, 60, 5);
  expect(refused).toBeGreaterThan(120);
  expect(refused).toBeLessThan(160);
});

test('process I/O keeps an org-wide ceiling: 1000/s sustained, burst 2000', () => {
  // 2000/s for 5 s = 10000; admitted ~2000 + 1000*5 = ~7000, so ~3000 refused.
  const o = org();
  const refused = drive(o, 'POST', STDIN, 2000, 5);
  expect(refused).toBeGreaterThan(2500);
  expect(refused).toBeLessThan(3500);
  expect(orgProcIoCounters().denied).toBe(refused);
});

test('the two budgets are separate: a stdin flood leaves the org able to create', () => {
  const o = org();
  drive(o, 'POST', STDIN, 3000, 3);
  expect(orgWriteDecision(o, 'POST', CREATE, 1_000_000 + 3000).ok).toBe(true);
});

test('PT_ORG_PROC_IO_RATE=0 disables the process I/O ceiling; garbage keeps the default', () => {
  process.env.PT_ORG_PROC_IO_RATE = '0';
  expect(drive(org(), 'POST', STDIN, 1000, 2)).toBe(0);
  process.env.PT_ORG_PROC_IO_RATE = 'lots';
  expect(orgProcIoCounters().ratePerS).toBe(1000);
});

test('expose and unexpose are classified apart; token revoke stays a mutation', () => {
  expect(writeClass('POST', EXPOSE)).toBe('expose');
  expect(writeClass('POST', EXPOSE + '/')).toBe('expose');
  expect(writeClass('DELETE', EXPOSE + '/8080')).toBe('expose');
  expect(writeClass('POST', EXPOSE + '/revoke')).toBe('mutation');
  expect(writeClass('DELETE', EXPOSE)).toBe('mutation');
  expect(writeClass('POST', STOP)).toBe('mutation');
});

test('an expose burst no longer starves stops, and exposes keep the mutation rate', () => {
  const o = org();
  // 60/s of exposes for 5 s: ~160 admitted, the rest refused by the expose bucket.
  const refused = drive(o, 'POST', EXPOSE, 60, 5);
  expect(refused).toBeGreaterThan(120);
  expect(refused).toBeLessThan(160);
  expect(orgExposeDenied()).toBe(refused);
  // the lifecycle budget is untouched: a full burst of stops still goes through
  let stops = 0;
  for (let i = 0; i < 60; i++) if (orgWriteDecision(o, 'POST', STOP, 1_000_000 + 5000).ok) stops++;
  expect(stops).toBe(60);
  // and a stop flood does not block exposes
  expect(orgWriteDecision(o, 'POST', EXPOSE, 1_000_000 + 5000 + 3000).ok).toBe(true);
});

test('a no-op expose refunds one expose token, bounded per sandbox', () => {
  process.env.PT_ORG_MUT_RATE = '1';
  process.env.PT_ORG_MUT_BURST = '3';
  const o = org();
  const t0 = 3_000_000;
  for (let i = 0; i < 3; i++) expect(orgWriteDecision(o, 'POST', EXPOSE, t0).ok).toBe(true);
  expect(orgWriteDecision(o, 'POST', EXPOSE, t0).ok).toBe(false); // drained
  orgExposeRefund(o, 'sbx_a', t0);
  expect(orgWriteDecision(o, 'POST', EXPOSE, t0).ok).toBe(true);  // the refunded token
  expect(orgWriteDecision(o, 'POST', EXPOSE, t0).ok).toBe(false);
  // 20 refunds on one sandbox give back at most its refund burst of 5, capped at the bucket's 3
  for (let i = 0; i < 20; i++) orgExposeRefund(o, 'sbx_same', t0);
  let allowed = 0;
  for (let i = 0; i < 20; i++) if (orgWriteDecision(o, 'POST', EXPOSE, t0).ok) allowed++;
  expect(allowed).toBe(3);
  // the refund never lands in the mutation bucket
  for (let i = 0; i < 3; i++) expect(orgWriteDecision(o, 'POST', STOP, t0).ok).toBe(true);
  expect(orgWriteDecision(o, 'POST', STOP, t0).ok).toBe(false);
});

test('PT_ORG_MUT_RATE=0 disables the expose bucket too', () => {
  process.env.PT_ORG_MUT_RATE = '0';
  expect(drive(org(), 'POST', EXPOSE, 200, 2)).toBe(0);
});

// The decision is applied in a Hono middleware no unit test reaches without the
// control plane, so the call site is pinned by source.
const SERVER = readFileSync(join(import.meta.dir, 'server.ts'), 'utf8');

test('the /v1 write middleware decides through orgWriteDecision and names the bucket', () => {
  const i = SERVER.indexOf('too many process I/O requests for this org');
  expect(i, 'the process I/O refusal must exist').toBeGreaterThan(-1);
  const site = SERVER.slice(Math.max(0, i - 1200), i + 700);
  expect(site).toContain('orgWriteDecision(auth.orgId, method, c.req.path)');
  expect(site).toContain("bucket: 'org_proc_io'");
  expect(site).toContain("bucket: 'org_mutation'");
  expect(site).toContain("bucket: 'org_expose'");
  expect(site).toContain("await brakeShed('ratelimit')");
  expect(SERVER).toContain('platinum_org_proc_io_rate_per_s');
  expect(SERVER).toContain('reason="org_expose"');
  expect(SERVER).toContain("c.set('orgExposeCharged' as any, true)");
});

/** `n` S3 object writes at `perS`/s from t0; how many were refused. */
function driveS3(orgId: string, perS: number, n: number, t0 = 1_000_000): number {
  let refused = 0;
  for (let i = 0; i < n; i++) if (!orgS3WriteDecision(orgId, t0 + Math.floor((i * 1000) / perS)).ok) refused++;
  return refused;
}

test('S3 object writes have their own budget: 200/s sustained, burst 400', () => {
  const o = org();
  // 400 at once: the burst, none refused. The mutation bucket would have refused 340.
  expect(driveS3(o, 1e9, 400)).toBe(0);
  expect(orgS3WriteDecision(o, 1_000_000).ok).toBe(false);
  // 200/s for 10 s on a fresh org: never refused; 300/s for 10 s: past the burst, refused.
  expect(driveS3(org(), 200, 2000)).toBe(0);
  expect(driveS3(org(), 300, 3000)).toBeGreaterThan(0);
  expect(orgS3WriteCounters()).toMatchObject({ ratePerS: 200, burst: 400 });
});

test('S3 object writes never drain the mutation bucket, and a mutation flood leaves S3 writes free', () => {
  const o = org();
  expect(driveS3(o, 1e9, 400)).toBe(0);
  // Before: the same 400 writes were 400 mutation tokens; the create after them was refused.
  expect(orgWriteDecision(o, 'POST', CREATE, 1_000_000).ok).toBe(true);
  const p = org();
  while (orgWriteDecision(p, 'POST', CREATE, 2_000_000).ok) { /* spend the mutation burst */ }
  expect(orgS3WriteDecision(p, 2_000_000).ok).toBe(true);
});

test('per org s3MutRatePerS / s3MutBurst replace the S3 defaults; mutBurst does not', () => {
  __setConfigValueForTest('limits.org_overrides', { s3big: { s3MutRatePerS: 1000, s3MutBurst: 5000 }, mutonly: { mutBurst: 5000 } });
  try {
    expect(driveS3('s3big', 1e9, 5000)).toBe(0);
    expect(driveS3('mutonly', 1e9, 5000)).toBe(4600);
  } finally { __setConfigValueForTest('limits.org_overrides', {}); }
});

test('PT_ORG_S3_WRITE_RATE=0 disables the S3 write bucket; garbage keeps the default; PT_ORG_MUT_RATE does not touch it', () => {
  try {
    process.env.PT_ORG_S3_WRITE_RATE = '0';
    expect(driveS3(org(), 1e9, 5000)).toBe(0);
    process.env.PT_ORG_S3_WRITE_RATE = '200/s';
    expect(driveS3(org(), 1e9, 401)).toBe(1);
    delete process.env.PT_ORG_S3_WRITE_RATE;
    process.env.PT_ORG_MUT_RATE = '0';
    expect(driveS3(org(), 1e9, 401)).toBe(1);
    process.env.PT_ORG_S3_WRITE_BURST = '10';
    expect(driveS3(org(), 1e9, 11)).toBe(1);
  } finally {
    for (const k of ['PT_ORG_MUT_RATE', 'PT_ORG_S3_WRITE_RATE', 'PT_ORG_S3_WRITE_BURST']) delete process.env[k];
  }
});
