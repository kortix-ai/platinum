// A regular tenant added a template and it came out GLOBAL (org_id NULL —
// visible to EVERY org). Root cause: every create route inlined
// `auth.role === 'admin' ? null : auth.orgId`, so a platform admin's ordinary
// template silently went global, and the "global" decision was copy-pasted
// across 9 insert sites where any one could drift.
//
// The fix funnels ALL of them through resolveTemplateScope(): default = caller's
// own org; GLOBAL is a deliberate, admin-only opt-in (`global: true`); a
// non-admin asking for it is a hard 403, never a silent downgrade. These tests
// pin both the behaviour and the structure so it can't come back.
import { test, expect } from 'bun:test';
import { readFileSync } from 'node:fs';
import { resolveTemplateScope, templateDirName } from './templates';

const fakeC = { json: (body: any, status: number) => ({ __body: body, __status: status }) } as any;
const tenant = { role: 'org',   orgId: 'org_TENANT' } as any;
const admin  = { role: 'admin', orgId: 'org_ADMIN'  } as any;

test('default (no global flag) → caller org-scoped — for tenants AND admins', () => {
  expect(resolveTemplateScope(fakeC, tenant, undefined)).toEqual({ orgId: 'org_TENANT' });
  expect(resolveTemplateScope(fakeC, tenant, false)).toEqual({ orgId: 'org_TENANT' });
  // The exact bug: an admin's ordinary template must NOT be global by accident.
  expect(resolveTemplateScope(fakeC, admin, undefined)).toEqual({ orgId: 'org_ADMIN' });
  expect(resolveTemplateScope(fakeC, admin, false)).toEqual({ orgId: 'org_ADMIN' });
});

test('global:true from a non-admin → hard 403, never a silent org-scope', () => {
  const r: any = resolveTemplateScope(fakeC, tenant, true);
  expect('deny' in r).toBe(true);
  expect(r.deny.__status).toBe(403);
  expect(r.deny.__body.code).toBe('global_template_forbidden');
});

test('global:true from a platform admin → global (org_id null)', () => {
  expect(resolveTemplateScope(fakeC, admin, true)).toEqual({ orgId: null });
});

test('templateDirName: org-scoped is prefixed+lowercased, global is flat', () => {
  expect(templateDirName('ORG_X', 'My-Tpl')).toBe('org_x__my-tpl');
  expect(templateDirName(null, 'pt-base')).toBe('pt-base');
});

// Structural guard — the invariant can't silently regress no matter who writes
// the next create route. Reads the source, not the runtime.
test('GUARD: no template insert may mint a global by role — all go through the helper', () => {
  const src = readFileSync(new URL('./templates.ts', import.meta.url), 'utf8');
  expect(/auth\.role === 'admin' \? null/.test(src), 'admin auto-global ternary is back').toBe(false);
  expect(/orgId: auth\.role/.test(src), 'orgId assigned directly from role').toBe(false);
  // `db.insert` OR `dbGlobal.insert`: the template catalogue is a GLOBAL table,
  // so a regional control plane writes it through dbGlobal (db/ownership.ts).
  // The invariant this guard protects is the resolved orgId, not which handle
  // carries the statement — counting only `db.insert` made three inserts
  // invisible the moment they were routed.
  const directInserts = (src.match(/\bdb(?:Global)?\.insert\(templates\)/g) || []).length;
  const admittedInserts = (src.match(/admitBaseTemplateBuild\(auth,/g) || []).length;
  const buildHostPicks = (src.match(/pickBuildHost\(auth,/g) || []).length;
  const transactionInserts = (src.match(/tx\.insert\(templates\)/g) || []).length;
  const scoped  = (src.match(/orgId: (scope\.orgId|orgScope)\b/g) || []).length;
  // Two: base-template admission, and /derive, which counts its cap and
  // inserts under the same per-org build lock.
  expect(transactionInserts, 'base-template admission and derive must each have one transaction insert').toBe(2);
  const deriveInserts = transactionInserts - 1;
  expect(
    admittedInserts,
    `every build-host pick must use atomic base-template admission (${buildHostPicks} picks vs ${admittedInserts} admissions)`,
  ).toBe(buildHostPicks);
  expect(
    scoped,
    `every direct, admitted or derive insert must set a resolved orgId (${directInserts} direct + ${admittedInserts} admitted + ${deriveInserts} derive vs ${scoped} scoped)`,
  ).toBe(directInserts + admittedInserts + deriveInserts);
  // A global (org_id NULL) is minted in exactly ONE place: resolveTemplateScope.
  const nulls = (src.match(/return \{ orgId: null \}/g) || []).length;
  expect(nulls, 'a global (org_id null) is minted outside resolveTemplateScope').toBe(1);
});
