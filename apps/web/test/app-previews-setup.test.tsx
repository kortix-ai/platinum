// What the previews of an app cost and are given: what is said before they are turned on, and what is sent (apps-rig.tsx).
import test from 'node:test';
import assert from 'node:assert/strict';
import { act, type ReactNode } from 'react';
import { AppPage } from '../app/dashboard/_apps/app-page';
import { AppsProvider, useApps } from '../app/dashboard/_apps/parts';
import { leftOut, previewsDraft, withSetup, type Previews } from '../lib/appPreviews';
import { parseAppsHash, type App } from '../lib/apps';
import { mount, type Page } from './apps-rig';

const APP: App = {
  id: 'app_1', slug: 'shop', state: 'running', port: 80, source: { kind: 'git', repo: 'https://github.com/acme/shop.git', ref: 'main' }, deployments: [],
  github_access: { pull_requests: 'yes', approve_url: null }, runtime_env: { STRIPE_ID: { secret: true }, MODE: { secret: false, value: 'a' } },
};
const D: Previews = {
  enabled: false, paused_by: null, runtime_env: { MODE: { value: 'b' }, KEY: { secret: true } }, build_env: {}, missing: { runtime_env: ['STRIPE_ID'], build_env: [] }, total: 0, pull_requests: [],
  estimate: { cpu: 1, ram_mb: 1024, disk_gb: 2, running_usd_per_hour: 0.0378, asleep_usd_per_day: 0.0035, build_usd_per_minute: 0.0018, note: 'An estimate at today’s prices.' },
  limits: { at_once: 8, organization_at_once: 20, deploys_per_day: 100, build_minutes_per_day: 240, minutes_per_build: 30, sleep_after_minutes: 15, keep_days: 14 },
};
const ON = { ...D, enabled: true }, UP: any = { number: 5, url: '', waits: null, held: false, preview: { id: 'app_p5', url: '', state: 'running', health: 'healthy', live_sha: 'a', deployment: { id: 'd', status: 'live' } } };

const On = ({ children }: { children: ReactNode }) => <AppsProvider value={{ ...useApps(), previews: true }}>{children}</AppsProvider>;
type Open = Page & { sent: any[]; toggle: () => any; flip: () => Promise<void>; at: () => string };
async function open(d: Previews, run: (p: Open) => Promise<void>, app = APP) {
  const sent: any[] = [];
  const api = { get: async (p: string) => (p === '/v1/apps/app_1' ? app : p.endsWith('/previews') ? d : []), patch: async (p: string, body: any) => { sent.push(p, body); return app; } };
  await mount(api, <On><AppPage route={{ page: 'app', id: 'app_1', tab: 'previews', setup: true }} /></On>, async (p) => {
    await p.settle();
    const toggle = () => p.node.querySelector('.ui-switch-row input');
    await run({ ...p, sent, toggle, flip: () => act(async () => toggle().click()), at: () => (globalThis as any).window.location.hash });
  });
}
/** [on, locked] */
const is = (toggle: any) => [toggle.checked, toggle.disabled];

test('what one costs, and that nothing caps it, stands before the switch and beside the button that turns them on', async () => {
  await open(D, async ({ text, node, flip, press, sent, toasts, at }) => {
    const before = text().split('A preview for every pull request into main')[0];
    for (const part of ['$0.19', 'There is no monthly maximum.', '$0.0378 an hour', 'An estimate at today’s prices.']) assert.ok(before.includes(part), part);
    assert.equal(node.querySelector('.ap-save'), null);
    await flip();
    assert.match(node.querySelector('.ap-save').textContent, /About \$0\.19 per pull request\. There is no monthly maximum\./);
    await flip();
    assert.equal(node.querySelector('.ap-save'), null, 'as it was');
    await flip(); await press(/^Turn on previews$/);
    assert.deepEqual([sent, toasts, at()], [['/v1/apps/app_1', { previews: { enabled: true } }], ['Previews are on'], '#apps/app_1/previews']);
  });
  assert.deepEqual(parseAppsHash('#apps/app_1/previews/setup'), { page: 'app', id: 'app_1', tab: 'previews', setup: true });
});

test('only what changed is sent, and a name the app keeps secret starts as a secret here', async () => {
  await open(ON, async ({ press, type, sent, text, node }) => {
    assert.match(text(), /Anyone who can push a branch to acme\/shop, bots included, can run code with these variables\./);
    await press(/^STRIPE_ID$/); await type('Value of STRIPE_ID', 'test');
    assert.equal(node.querySelector('[aria-label="Only in production"]'), null, 'it is a row now');
    assert.match(node.querySelector('.ap-save').textContent, /Each preview gets these with its next deploy\./);
    await press(/^Save$/);
    assert.deepEqual(sent[1], { previews: { runtime_env: { MODE: { value: 'b' }, KEY: { keep: true }, STRIPE_ID: { value: 'test', secret: true } } } });
  });
});

test('turning them off says how many go', async () => {
  await open({ ...ON, total: 1, pull_requests: [UP] }, async ({ flip, press, sent, node }) => {
    await flip();
    assert.match(node.querySelector('.ap-save').textContent, /1 preview is deleted\. The variables stay\./);
    await press(/^Turn off previews$/);
    assert.deepEqual(sent[1], { previews: { enabled: false } });
  });
});

test('previews that are paused do not show as on: they are turned on again, or off', async () => {
  await open({ ...D, paused_by: 'moved' }, async ({ toggle, flip, press, sent, text }) => {
    assert.match(text(), /Previews are paused/); assert.deepEqual(is(toggle()), [false, false]);
    await flip(); await press(/^Turn on previews$/);
    assert.deepEqual(sent[1], { previews: { enabled: true } });
  });
  await open(ON, async ({ toggle, press, sent }) => {
    assert.deepEqual(is(toggle()), [false, true], 'GitHub lets nothing through');
    await press(/^Turn off$/); await press(/^Turn off previews$/);
    assert.deepEqual(sent[1], { previews: { enabled: false } });
  }, { ...APP, github_access: { pull_requests: 'no', approve_url: null } });
  await open({ ...D, limits: { ...D.limits, at_once: 0 } }, async ({ toggle, text }) => { assert.match(text(), /too large for previews/); assert.deepEqual(is(toggle()), [false, true]); });
});

test('after a save the page shows what was saved, before the next read', () => {
  const paused = { ...D, paused_by: 'moved' as const }, f = previewsDraft(paused), shows = (on: boolean | null) => { const d = withSetup(paused, { ...f, on, run: [...f.run, { key: ' NEW ', value: 'c', secret: true }] })!; return [d.enabled, d.paused_by, d.runtime_env]; };
  const env = { MODE: { value: 'b' }, KEY: { secret: true }, NEW: { secret: true } };
  assert.deepEqual([shows(true), shows(false), shows(null)], [[true, null, env], [false, null, env], [false, 'moved', env]]);
});

test('what of the app its previews do not have', () => {
  assert.deepEqual([leftOut(APP, 0), leftOut({ ...APP, volumes: { '/data': { volume: 'vol_1' } }, release_cmd: ['migrate'] }, 2)], ['Forks', 'Forks, volumes, the release command, custom domains']);
});
