// The part of the API key form that binds a key to one app. node:test like the other web tests.
import test from 'node:test';
import assert from 'node:assert/strict';
import { useState } from 'react';
import { AppKeyApp, AppKeyCan, appScope, appScopeLabel, useKeyApps } from '../app/dashboard/_apps/app-key';
import { held, mount } from './apps-rig';

const APPS = [{ id: 'app_1', slug: 'shop', name: 'The shop' }, { id: 'app_2', slug: 'blog', name: null }];
function Form({ api }: { api: any }) {
  const apps = useKeyApps(api, true), [id, setId] = useState<string | null>('app_2');
  return <><AppKeyApp apps={apps} value={id} onChange={setId} /><output>{id && appScopeLabel(appScope(id, true), apps.list)}</output></>;
}

test('the scope names the app by its id, and is read by the app\'s name, or its id once it is gone', () => {
  assert.deepEqual([appScope('app_1', false), appScope('app_1', true)], ['app:app_1', 'app:app_1:read']);
  assert.deepEqual(['app:app_1', 'app:app_1:read', 'app:app_9', 'apps:read', '*', 'sandbox:sbx_1'].map((s) => appScopeLabel(s, APPS)), ['app shop', 'app shop: read', 'app app_9', null, null, null]);
  assert.equal(appScopeLabel('app:app_1', null), 'app app_1');
});

test('the apps are offered once they are there; none, and a list that failed, say so', async () => {
  const list = held();
  await mount({}, null, async ({ node, text, show, settle }) => {
    await show(<Form api={{ get: () => list.promise }} />);
    assert.deepEqual([!!node.querySelector('input[aria-label="App"]'), text()], [true, 'app app_2: read']);
    await list.answer(APPS); await settle();
    assert.equal(text(), 'app blog: read');
  });
  await mount({}, null, async ({ text, show, settle }) => { await show(<Form api={{ get: async () => [] }} />); await settle(); assert.match(text(), /You have no app yet/); });
  // One that is not on the first page of the list has its name as well.
  const pages = { get: async (p: string) => (p.includes('cursor=') ? { apps: APPS.slice(1), next_cursor: null } : { apps: APPS.slice(0, 1), next_cursor: 'c1' }) };
  await mount({}, null, async ({ text, show, settle }) => { await show(<Form api={pages} />); await settle(); assert.equal(text(), 'app blog: read'); });
  let fails = true;
  const api = { get: async () => { if (fails) throw { body: { error: 'the platform is away' } }; return APPS; } };
  await mount({}, null, async ({ text, show, settle, press }) => {
    await show(<Form api={api} />); await settle();
    assert.match(text(), /could not be loaded: the platform is away/);
    fails = false; await press(/Try again/); await settle();
    assert.equal(text(), 'app blog: read');
  });
});

test('clearing the field takes the app away, so that no key is made for the one that was picked before', async () => {
  const Picked = () => {
    const [id, setId] = useState<string | null>('app_2');
    return <><AppKeyApp apps={{ list: APPS, error: '', load: () => {} }} value={id} onChange={setId} /><output>{String(id)}</output></>;
  };
  await mount({}, <Picked />, async ({ field, text, settle, type }) => {
    assert.deepEqual([field('App').value, text()], ['blog', 'app_2']);
    await type('App', ''); await settle();
    assert.deepEqual([field('App').value, text()], ['', 'null']);
  });
});

test('what the key can do besides is said before it is made', async () => {
  await mount({}, null, async ({ text, show }) => {
    await show(<AppKeyCan readOnly={false} />);
    assert.match(text(), /can read all its variables, secret ones too, and all that is on its disks/); assert.match(text(), /machine size and its number of VMs, within your organization’s limits/);
    await show(<AppKeyCan readOnly />);
    assert.match(text(), /the names, not the values/); assert.doesNotMatch(text(), /runs commands/);
  });
});
