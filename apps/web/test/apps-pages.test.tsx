// The Apps pages under answers that arrive late or out of order (apps-rig.tsx). node:test like the other web tests.
import test from 'node:test';
import assert from 'node:assert/strict';
import { act } from 'react';
import { AppPage } from '../app/dashboard/_apps/app-page';
import { NewApp } from '../app/dashboard/_apps/new-app';
import type { App, AppTab } from '../lib/apps';
import { held, mount } from './apps-rig';

const APP: App = { id: 'app_1', slug: 'shop', state: 'running', port: 80, healthPath: '/', url: 'https://shop.apps.test/', source: { kind: 'image', image: 'nginx:1.27' }, sleep_after_minutes: null, runtime_env: { MODE: { value: 'a' } }, deployments: [] };
const page = (tab: AppTab) => <AppPage key="app_1" route={{ page: 'app', id: 'app_1', tab }} />;
const picked = (node: any) => [...node.querySelectorAll('.ap-presets button')].filter((b: any) => b.getAttribute('aria-pressed') === 'true').map((b: any) => b.textContent);
/** The app's reads, answered by `app`; everything else reads empty. */
const reads = (app: () => Promise<any> | any, more: (p: string) => any = () => undefined) => async (p: string) => more(p) ?? (p === '/v1/apps/app_1' ? app() : p.includes('/v1/volumes') ? { volumes: [], next_cursor: null } : p.includes('/metrics') ? { points: [] } : []);

test('a new app takes no edits while it is being created, and takes them again when that failed', async () => {
  const create = held(), sent: any[] = [];
  await mount({ get: async () => [], post: (_: string, body: any) => { sent.push(body); return create.promise; } }, <NewApp />, async ({ node, press, type }) => {
    await press(/^Docker image$/); await type('Image', 'nginx:1.27'); await press(/^5 min$/);
    await act(async () => node.querySelector('form').dispatchEvent(new (globalThis as any).window.Event('submit', { bubbles: true, cancelable: true })));
    assert.equal(sent[0].sleep_after_minutes, 5);
    await press(/^15 min$/);
    assert.deepEqual(picked(node), ['5 min']);
    await create.fail({ body: { error: 'no' } });
    await press(/^15 min$/);
    assert.deepEqual(picked(node), ['15 min']);
  });
});

test('a save on its way locks its form after leaving the tab and coming back', async () => {
  const save = held(); let now = APP;
  await mount({ get: reads(() => now), patch: () => save.promise }, page('settings'), async ({ node, press, show }) => {
    await press(/^5 min$/); await press(/^Save$/);
    await show(page('deployments')); await show(page('settings'));
    await press(/^Always on$/);
    assert.deepEqual(picked(node), ['5 min'], 'locked');
    now = { ...APP, sleep_after_minutes: 5 };
    await save.answer({ ...now, redeploy_queued: false });
    await press(/^Always on$/);
    assert.deepEqual(picked(node), ['Always on']); assert.match(node.textContent, /without a redeploy/);
  });
});

test('a read that started before a save never undoes it; one that started after it is believed', async () => {
  const before = held(), after = held(), queue: any[] = [APP, before.promise, after.promise];
  const answer = { ...APP, sleep_after_minutes: 5 };
  await mount({ get: reads(() => queue.shift() ?? answer), patch: async () => answer }, page('settings'), async ({ node, press }) => {
    await act(async () => { document.dispatchEvent(new (globalThis as any).window.Event('visibilitychange')); });
    await press(/^5 min$/); await press(/^Save$/);
    assert.deepEqual(picked(node), ['5 min']);
    await before.answer(APP);
    assert.deepEqual(picked(node), ['5 min'], 'the older read is dropped');
    await after.answer({ ...APP, sleep_after_minutes: 60 });
    assert.deepEqual(picked(node), ['1 h'], 'changed elsewhere since');
  });
});

test('variables are locked while they are saved, and start from the answer after it', async () => {
  const save = held(), sent: any[] = []; let now = APP;
  await mount({ get: reads(() => now), patch: (_: string, body: any) => { sent.push(body.runtime_env); return save.promise; } }, page('variables'), async ({ type, press, field }) => {
    await type('Value of MODE', 'b'); await press(/^Save and redeploy$|^Save$/); await type('Value of MODE', 'c');
    assert.equal(field('Value of MODE').value, 'b');
    now = { ...APP, runtime_env: { MODE: { value: 'b' } } };
    await save.answer(now);
    await type('Value of MODE', 'a');
    await press(/^Save and redeploy$|^Save$/);
    assert.deepEqual(sent, [{ MODE: { value: 'b' } }, { MODE: { value: 'a' } }], 'back to what it was first is a change again');
  });
});

test('a failed deployment and paused auto-deploy are said before sleep; the badge says sleep all the same', async () => {
  const show = async (app: Partial<App>, says: RegExp, not: RegExp) => {
    const full = { ...APP, state: 'sleeping', health: 'sleeping', currentDeploymentId: 'dpl_1', ...app };
    await mount({ get: async (p: string) => (p === '/v1/apps/app_1' ? full : p.includes('/metrics') ? { points: [] } : []) }, <AppPage route={{ page: 'app', id: 'app_1', tab: 'overview' }} />, async ({ text }) => {
      assert.match(text(), /Sleeping/); assert.match(text(), says); assert.doesNotMatch(text(), not);
    });
  };
  const live = { id: 'dpl_1', seq: 1, status: 'live' };
  await show({ deployments: [{ id: 'dpl_2', seq: 2, status: 'failed', errorMessage: 'boom' }, live] }, /The previous release is still live/, /This app is asleep/);
  await show({ deployments: [live], source: { kind: 'git', repo: 'https://github.com/a/b' }, auto_deploy: false }, /Auto-deploy is off/, /This app is asleep/);
  await show({ deployments: [live] }, /This app is asleep/, /failed|Auto-deploy is off/);
});
test('a password is typed once, applies without a redeploy, and only its dots come back', async () => {
  const sent: any[] = []; let now: App = { ...APP, access_mode: 'public', has_access_secret: false };
  const patch = async (_: string, body: any) => { sent.push(body); now = { ...now, access_mode: body.access_mode ?? now.access_mode, has_access_secret: true }; return { ...now, redeploy_queued: false }; };
  await mount({ get: reads(() => now), patch }, page('settings'), async ({ node, press, type, text, field, settle, button }) => {
    assert.doesNotMatch(text(), /Needs a/);
    await press(/^Password$/); await press(/^Save$/);
    assert.match(text(), /Enter a password/); assert.deepEqual(sent, []);
    await type('Password', 'open sesame'); await press(/^Save$/);
    assert.deepEqual(sent.pop(), { access_mode: 'password', access_secret: 'open sesame' });
    assert.match(text(), /Needs a password: shop\.apps\.test/, 'the lock on its address');
    assert.ok(node.querySelector('[aria-label="Stored password"]')); assert.doesNotMatch(node.innerHTML, /open sesame/);
    await press(/^Replace the password$/); await settle();
    assert.equal(field('Password').value, ''); assert.doesNotMatch(text(), /Discard/, 'nothing to save yet');
    await type('Password', 'open says me'); await press(/^Save$/);
    assert.deepEqual(sent.pop(), { access_secret: 'open says me' });
    assert.doesNotMatch(text(), /x-pt-app-token/);
    await press(/^Token$/); assert.match(text(), /x-pt-app-token: YOUR_TOKEN/); button(/^Copy header$/);
  });
});
