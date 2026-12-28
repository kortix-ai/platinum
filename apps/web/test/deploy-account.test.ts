// /deploy names the organization a deploy lands in, and who is signed in, from GET /v1/auth/me (app/deploy/account.ts).

import test from 'node:test';
import assert from 'node:assert/strict';
import { accountOf, orgLabel } from '../app/deploy/account';

const orgs = [
  { id: 'org_a', name: 'Ada’s workspace', slug: 'ada', role: 'owner' },
  { id: 'org_b', name: 'Acme Robotics', slug: 'acme', role: 'member' },
];

test('no user: nobody is signed in', () => {
  assert.equal(accountOf(null), null);
  assert.equal(accountOf({}), null);
  assert.equal(accountOf({ orgId: 'org_a', orgs }), null);
});

test('the active organization is the one named, with every organization to pick from', () => {
  const a = accountOf({ user: { email: 'ada@example.com' }, orgId: 'org_b', activeOrg: { id: 'org_b', name: 'Acme Robotics' }, orgs });
  assert.deepEqual(a, { email: 'ada@example.com', orgId: 'org_b', orgName: 'Acme Robotics', orgs });
});

test('without activeOrg, the name comes from the membership row of orgId', () => {
  const a = accountOf({ user: { email: 'ada@example.com' }, orgId: 'org_a', orgs });
  assert.equal(a?.orgId, 'org_a');
  assert.equal(a?.orgName, 'Ada’s workspace');
});

test('rows without an id are dropped, and a missing list is empty', () => {
  assert.deepEqual(accountOf({ user: { email: 'x@example.com' }, orgId: 'org_a', orgs: [null, { name: 'no id' }, orgs[0]] })?.orgs, [orgs[0]]);
  assert.deepEqual(accountOf({ user: { email: 'x@example.com' }, orgId: 'org_a' })?.orgs, []);
});

test('an organization reads as its name, then its slug, never as a bare id', () => {
  assert.equal(orgLabel({ name: 'Acme Robotics', slug: 'acme' }), 'Acme Robotics');
  assert.equal(orgLabel({ name: '  ', slug: 'acme' }), 'acme');
  assert.equal(orgLabel({ name: null, slug: null }), 'your organization');
  assert.equal(orgLabel(null), 'your organization');
  assert.equal(accountOf({ user: { email: 'x@example.com' }, orgId: 'org_z', orgs })?.orgName, 'your organization');
});
