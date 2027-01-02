// The Apps pages under answers that arrive late or out of order (apps-rig.tsx). node:test like the other web tests.
import test from 'node:test';
import assert from 'node:assert/strict';
import { act } from 'react';
import { AppsTab, OfOrg } from '../app/dashboard/_apps/AppsTab';
import { AllDeployments } from '../app/dashboard/_apps/across';
import { AppPage } from '../app/dashboard/_apps/app-page';
import { Chart } from '../app/dashboard/_apps/chart';
import { NewApp } from '../app/dashboard/_apps/new-app';
import { AppUrl } from '../app/dashboard/_apps/parts';
import type { App, AppCustomDomain, AppTab, OrgVolume } from '../lib/apps';
import { API_ORIGIN } from '../lib/site';
import { previewsBlocked } from '../lib/appPreviews';
import { held, mount } from './apps-rig';

const APP: App = { id: 'app_1', slug: 'shop', state: 'running', port: 80, healthPath: '/', url: 'https://shop.apps.test/', source: { kind: 'image', image: 'nginx:1.27' }, sleep_after_minutes: null, runtime_env: { MODE: { value: 'a' } }, deployments: [] };
const page = (tab: AppTab) => <AppPage key="app_1" route={{ page: 'app', id: 'app_1', tab }} />;
const picked = (node: any) => [...node.querySelectorAll('.ap-presets button')].filter((b: any) => b.getAttribute('aria-pressed') === 'true').map((b: any) => b.textContent);
/** The app's reads, answered by `app`; everything else reads empty. */
const reads = (app: () => Promise<any> | any, more: (p: string) => any = () => undefined) => async (p: string) => more(p) ?? (p === '/v1/apps/app_1' ? app() : p.includes('/v1/volumes') ? { volumes: [], next_cursor: null } : p.includes('/metrics') ? { points: [] } : []);

test('the number of VMs is saved without a deploy, sent for a new app only when it is more than one, and not shown when the API has none', async () => {
  const sent: any[] = [], app = { ...APP, cpu: 2, ramMb: 2048, diskGb: 4, replicas: 1 };
  await mount({ get: reads(() => app), patch: async (_: string, body: any) => { sent.push(body); return { ...app, ...body, redeploy_queued: false }; } }, page('settings'), async ({ press, type, text, field }) => {
    await type('VMs', '');
    assert.equal(field('VMs').value, '', 'the field stays while it is typed in');
    assert.doesNotMatch(text(), /Discard/);
    await type('VMs', '3');
    assert.match(text(), /applies at once, without a redeploy/);
    await press(/^Save$/);
    assert.deepEqual(sent, [{ replicas: 3 }]);
  });
  await mount({ get: reads(() => APP) }, page('settings'), async ({ text }) => assert.doesNotMatch(text(), /VMs/));
  for (const n of ['1', '4']) await mount({ get: async () => [], post: async (_: string, body: any) => { sent.push(body); return { id: 'app_1' }; } }, <NewApp />, async ({ node, press, type }) => {
    await press(/^Docker image$/); await type('Image', 'nginx:1.27'); await type('VMs', n);
    await act(async () => node.querySelector('form').dispatchEvent(new (globalThis as any).window.Event('submit', { bubbles: true, cancelable: true })));
  });
  assert.deepEqual(sent.slice(1).map((b) => b.replicas), [undefined, 4]);
});

test('an app on several VMs says how many of them are healthy, when that is not all of them', async () => {
  const vm = (health: string, state = 'running') => ({ id: `sbx_${health}`, state, health });
  const vms = async (app: Partial<App>) => {
    let said: string | undefined;
    await mount({ get: reads(() => ({ ...APP, deployments: [{ id: 'dpl_1', seq: 1, status: 'live' } as any], currentDeploymentId: 'dpl_1', ...app })) }, page('overview'), async ({ node, settle }) => {
      await settle(); said = [...node.querySelectorAll('.ap-facts > div')].find((d: any) => d.querySelector('dt').textContent === 'VMs')?.querySelector('dd').textContent;
    });
    return said;
  };
  const ok = vm('healthy');
  assert.equal(await vms({ replicas: 3, vms: [ok, ok, ok] }), '3');
  assert.equal(await vms({ replicas: 5, vms: [ok, ok, ok, vm('unhealthy'), vm('healthy', 'gone')] }), '3 of 5 healthy');
  assert.equal(await vms({ replicas: 4, vms: [ok, ok] }), '2 of 4 healthy', 'two are not there yet');
  assert.equal(await vms({ replicas: 3, vms: [ok, ok, ok, ok] }), '3', 'one is on its way out');
  assert.equal(await vms({ replicas: 2, vms: [vm('unhealthy'), vm('unhealthy')] }), '0 of 2 healthy');
  // Asleep, not looked at yet, and an API that gives no health.
  for (const list of [[vm('sleeping', 'stopped')], [vm('unknown'), vm('unknown')], [{ id: 'sbx_1', state: 'running' }], undefined]) assert.equal(await vms({ replicas: 2, vms: list }), '2');
  assert.equal(await vms({ replicas: 1, vms: [vm('unhealthy')] }), undefined);
});

test('the platform sets the number of VMs of an app in a range, or its owner does: never both in one save', async () => {
  const sent: any[] = []; let now: App = { ...APP, cpu: 2, ramMb: 2048, diskGb: 4, replicas: 2, autoscale: null };
  const api = { get: reads(() => now), patch: async (_: string, body: any) => { sent.push(body); now = { ...now, ...body }; return { ...now, redeploy_queued: false }; } };
  const flip = (node: any) => act(async () => { node.querySelector('.ap-auto input').click(); });
  await mount(api, page('settings'), async ({ node, press, type, text, field }) => {
    assert.equal(field('Number').value, '2');
    await type('Number', '5'); await flip(node);
    assert.deepEqual([field('From').value, field('To').value, field('CPU under').value], ['2', '4', '70']);
    await type('From', '6'); await press(/^Save$/);
    assert.match(text(), /cannot run from more VMs than to/); assert.deepEqual(sent, []);
    await type('To', '11'); await press(/^Save$/); assert.match(text(), /in 1 to 10 VMs/);
    await type('To', '8'); await type('CPU under', '95'); await press(/^Save$/); assert.match(text(), /from 10 to 90/); assert.deepEqual(sent, []);
    await type('CPU under', '70');
    await type('To', '8'); assert.match(text(), /applies at once, without a redeploy/); await press(/^Save$/);
    assert.deepEqual(sent.splice(0), [{ autoscale: { min: 6, max: 8, cpu: 70 } }], 'and not the number that was typed before');
  });
  now = { ...now, replicas: 7 };   // the platform's
  await mount(api, page('settings'), async ({ node, press, type, field }) => {
    await type('CPU under', '50'); await press(/^Save$/);
    assert.deepEqual(sent.splice(0), [{ autoscale: { min: 6, max: 8, cpu: 50 } }]);
    await flip(node); assert.equal(field('Number').value, '7'); await press(/^Save$/);
    assert.deepEqual(sent, [{ autoscale: null, replicas: 7 }]);
  });
  // An API that cannot: as before.
  await mount({ get: reads(() => ({ ...now, autoscale: undefined })) }, page('settings'), async ({ text, field }) => { assert.equal(field('VMs').value, '7'); assert.doesNotMatch(text(), /Automatic/); });
});

test('an app whose number of VMs the platform sets says its last change and why, and why it makes none', async () => {
  const at = '2026-12-28T08:00:00Z', base: App = { ...APP, replicas: 4, autoscale: { min: 2, max: 6, cpu: 70 }, deployments: [{ id: 'dpl_1', seq: 1, status: 'live' } as any], currentDeploymentId: 'dpl_1' };
  const shows = (app: Partial<App>, see: (line: string | undefined, alert: string) => void) => mount({ get: reads(() => ({ ...base, ...app })) }, page('overview'), async ({ node, settle }) => {
    await settle(); see(node.querySelector('.ap-foot')?.textContent, [...node.querySelectorAll('.ui-alert')].map((x: any) => x.textContent).join('|'));
  });
  await shows({ autoscale_last: { at, from: 2, to: 4, reason: 'CPU was at 88 % on 2 VMs' }, autoscale_waits: null }, (line, alert) => {
    assert.equal(line, `From 2 to 4 VMs ${at}: CPU was at 88 % on 2 VMs`); assert.equal(alert, '');
  });
  await shows({ autoscale_last: null, autoscale_waits: 'the spend limit is reached' }, (line, alert) => { assert.equal(line, undefined); assert.equal(alert, 'The number of VMs stays as it isThe spend limit is reached.'); });
  // What is wrong comes first; and an app without a range, or an API without one, says nothing.
  await shows({ health: 'unhealthy', autoscale_waits: 'the spend limit is reached' }, (_, alert) => assert.match(alert, /^The health check is failing/));
  for (const autoscale of [null, undefined]) await shows({ autoscale, autoscale_last: { at, from: 2, to: 4, reason: 'x' }, autoscale_waits: 'x' }, (line, alert) => assert.deepEqual([line, alert], [undefined, '']));
});

test('a new app takes no edits while it is being created, and takes them again when that failed', async () => {
  const create = held(), sent: any[] = [];
  await mount({ get: async () => [], post: (_: string, body: any) => { sent.push(body); return create.promise; } }, <NewApp />, async ({ node, press, type }) => {
    await press(/^Docker image$/); await type('Image', 'nginx:1.27'); await press(/^5 min$/);
    await act(async () => node.querySelector('form').dispatchEvent(new (globalThis as any).window.Event('submit', { bubbles: true, cancelable: true })));
    assert.equal(sent[0].sleep_after_minutes, 5);
    await press(/^15 min$/);
    assert.deepEqual(picked(node), ['Public', '5 min']);
    await create.fail({ body: { error: 'no' } });
    await press(/^15 min$/);
    assert.deepEqual(picked(node), ['Public', '15 min']);
  });
});

test('a new app from a repository is created without a port unless one is typed; one from an image has 8080', async () => {
  const sent: any[] = [];
  await mount({ get: async () => [], post: async (_: string, body: any) => { sent.push(body); throw { body: { error: 'no' } }; } }, <NewApp />, async ({ node, press, type, text }) => {
    const deploy = () => act(async () => node.querySelector('form').dispatchEvent(new (globalThis as any).window.Event('submit', { bubbles: true, cancelable: true })));
    await type('Repository', 'https://github.com/acme/site');
    assert.match(text(), /sizeAutomatic, /);
    await deploy();
    await type('Port', '80'); assert.match(text(), /size:80\/, /); await deploy();
    await type('Port', '0'); await deploy();
    await type('Port', ''); await deploy();
    await press(/^Docker image$/); await type('Image', 'nginx:1.27'); await deploy();
    assert.deepEqual(sent.map((b) => ('port' in b ? b.port : 'none')), ['none', 80, 'none', 8080]);
  });
});

test('the form for a new app says the size it sends, also with the disk left empty', async () => {
  const sent: any[] = [];
  await mount({ get: async () => [], post: async (_: string, body: any) => { sent.push(body); throw { body: { error: 'no' } }; } }, <NewApp />, async ({ node, press, type, field }) => {
    const said = () => [...node.querySelectorAll('summary')].find((s: any) => /size/.test(s.textContent)).querySelector('.ap-more-hint').textContent.replaceAll('\u00a0', ' ');
    const deploy = () => act(async () => node.querySelector('form').dispatchEvent(new (globalThis as any).window.Event('submit', { bubbles: true, cancelable: true })));
    await press(/^Docker image$/); await type('Image', 'nginx:1.27');
    assert.equal(said(), ':8080/, 2 vCPU, 2 GiB, 4 GiB disk'); await deploy();
    await type('Disk', '10'); assert.equal(said(), ':8080/, 2 vCPU, 2 GiB, 10 GiB disk'); await deploy();
    await type('Disk', ''); assert.deepEqual([said(), field('Disk').placeholder], [':8080/, 2 vCPU, 2 GiB, 4 GiB disk', '4']); await deploy();
    assert.deepEqual(sent.map((b) => [b.cpu, b.ram_mb, b.disk_gb]), [[2, 2048, 4], [2, 2048, 10], [2, 2048, 4]]);
  });
});

test('a new app is given a password or a token with its create; one that will not do is said beside the closed section, and nothing is sent', async () => {
  const sent: any[] = [];
  await mount({ get: async () => [], post: async (_: string, body: any) => { sent.push(body); throw { body: { error: 'no' } }; } }, <NewApp />, async ({ node, press, type }) => {
    const deploy = () => act(async () => { node.querySelector('form').dispatchEvent(new (globalThis as any).window.Event('submit', { bubbles: true, cancelable: true })); });
    const refused = async (why: RegExp) => {
      await deploy();
      const said = node.querySelector('[role="alert"]'), section = [...node.querySelectorAll('details')].find((d: any) => /^Access/.test(d.textContent));
      assert.match(said.textContent, why); assert.deepEqual([section.open, said.closest('details'), sent], [false, null, []]);
    };
    await press(/^Docker image$/); await type('Image', 'nginx:1.27');
    await press(/^Password$/); await refused(/Enter a password/);
    await type('Password', 'short'); await refused(/8 to 512 characters/);
    await type('Password', 'open sesame'); await deploy();
    await press(/^Token$/); await type('Token', 'let-me-in'); await deploy();
    // Public again: what was typed before does not go along.
    await press(/^Public$/); await deploy();
    assert.deepEqual(sent.map(({ access_mode, access_secret }) => [access_mode, access_secret]), [['password', 'open sesame'], ['token', 'let-me-in'], [undefined, undefined]]);
    assert.ok(!('access_mode' in sent[2] || 'access_secret' in sent[2]));
  });
  await mount({ get: async () => [], post: async (_: string, body: any) => { sent.push(body); throw { body: { error: 'no' } }; } }, <NewApp />, async ({ node, press, type }) => {
    await press(/^Docker image$/); await type('Image', 'nginx:1.27');
    await act(async () => { node.querySelector('form').dispatchEvent(new (globalThis as any).window.Event('submit', { bubbles: true, cancelable: true })); });
    assert.deepEqual([sent.length, Object.keys(sent[3]).filter((k) => /access/.test(k))], [4, []], 'left alone');
  });
});

test('a new app is given an extra port with its create; what will not do is said, and nothing is sent', async () => {
  const sent: any[] = [];
  const post = async (_: string, body: any) => { sent.push(body); throw { body: { code: 'slug_taken', error: "'shop--admin' is the name of an app already; give the port another name than 'admin'" } }; };
  await mount({ get: async (p: string) => (p === '/v1/apps' ? [{ slug: 'docs', url: 'https://docs.apps.test/' }] : []), post }, <NewApp />, async ({ node, press, type, text }) => {
    const deploy = () => act(async () => { node.querySelector('form').dispatchEvent(new (globalThis as any).window.Event('submit', { bubbles: true, cancelable: true })); });
    const box = [...node.querySelectorAll('details')].find((d: any) => /^Extra port/.test(d.textContent)), [name, port] = box.querySelectorAll('input');
    const fill = (f: any, v: string) => act(async () => { Object.getOwnPropertyDescriptor(Object.getPrototypeOf(f), 'value')!.set!.call(f, v); f.dispatchEvent(new (globalThis as any).window.Event('input', { bubbles: true })); });
    await press(/^Docker image$/); await type('Image', 'nginx:1.27');
    await fill(name, 'admin'); await deploy();
    assert.match(text(), /Enter the extra port, from 1 to 65535/);
    await fill(port, '8080'); await deploy();
    assert.match(text(), /8080 is the main port already/); assert.equal(sent.length, 0);
    await fill(port, '9000');
    assert.match(text(), /https:\/\/nginx--admin\.apps\.test\//); assert.match(box.querySelector('summary').textContent, /admin :9000$/);
    await deploy();
    // The address is another app's name: that is the port's, and not marked on the name of the app.
    assert.deepEqual(sent[0].ports, { admin: 9000 }); assert.match(text(), /give the port another name than 'admin'/); assert.doesNotMatch(text(), /That name is taken/);
    await fill(name, ''); await fill(port, ''); await deploy();
    assert.ok(!('ports' in sent[1]));
    // Without an address it has no second one either.
    await fill(name, 'admin'); await fill(port, '9000'); await press(/^No address$/);
    assert.ok(![...node.querySelectorAll('details')].some((d: any) => /^Extra port/.test(d.textContent)));
    await deploy(); assert.ok(!('ports' in sent[2]));
  });
});

test('a new app and an app\'s settings say that background jobs stop, only while sleep is on', async () => {
  const says = /Background jobs stop while your app sleeps\./;
  for (const ui of [<NewApp key="new" />, page('settings')]) await mount({ get: reads(() => APP) }, ui, async ({ text, press }) => {
    assert.doesNotMatch(text(), says, 'always on');
    for (const label of [/^15 min$/, /^Other$/]) { await press(label); assert.match(text(), says); }
    await press(/^Always on$/);
    assert.doesNotMatch(text(), says);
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

test('a deployment that failed on the wrong port offers the one the app listens on, and only where that still helps', async () => {
  const failed = { id: 'dpl_2', seq: 2, status: 'failed', trigger: 'manual', steps: [], error: { code: 'health_failed', message: 'the app listens on port 80, but it is set to 3000', hint: null, listens_on: 80 } };
  const sent: any[] = [];
  const show = (app: Partial<App>, d: any, look: (offered: boolean, press: (what: RegExp) => Promise<void>) => Promise<void> | void) => mount({
    get: async (p: string) => (p === '/v1/apps/app_1' ? { ...APP, port: 3000, deployments: [failed], ...app } : p.endsWith('/logs?cursor=0') ? { text: '', cursor: 0, done: true } : p.endsWith(`/deployments/${d.id}`) ? d : []),
    patch: async (p: string, body: any) => { sent.push([p, body]); return { ...APP, port: 80, deployment: { id: 'dpl_3', seq: 3, status: 'queued' } }; },
  }, <AppPage route={{ page: 'deployment', id: 'app_1', deployment: d.id }} />, async ({ text, press }) => {
    assert.match(text(), /The app listens on port 80, but it is set to 3000/);
    await look(/Use port 80/.test(text()), press);
  });
  await show({}, failed, async (offered, press) => { assert.equal(offered, true); await press(/^Use port 80$/); assert.match((globalThis as any).window.location.hash, /dpl_3/); });
  assert.deepEqual(sent, [['/v1/apps/app_1', { port: 80 }]]);
  for (const [app, d] of [[{ port: 80 }, failed], [{ deployments: [{ ...failed, id: 'dpl_9', seq: 9 }, failed] }, failed], [{ preview_of: { app_id: 'app_0', pull_request: 7 } }, failed],
    [{}, { ...failed, error: { ...failed.error, listens_on: undefined } }]] as any[]) await show(app, d, (offered) => assert.equal(offered, false, JSON.stringify(app)));
});

test('an app that is asleep has a button that wakes it, on its overview and in its logs; a preview has none', async () => {
  for (const tab of ['overview', 'logs'] as const) {
    let now: any = { ...APP, state: 'sleeping', health: 'sleeping', currentDeploymentId: 'dpl_1', deployments: [{ id: 'dpl_1', seq: 1, status: 'live' }] };
    const sent: string[] = [], started = held();
    await mount({ get: reads(() => now, (p) => (p.endsWith('/logs?lines=2000') ? { logs: 'hello' } : undefined)), post: (p: string) => { sent.push(p); return started.promise; } }, page(tab), async ({ press, button, text }) => {
      await press(/^Wake$/); await press(/^Wake$/);
      assert.deepEqual(sent, ['/v1/apps/app_1/start'], 'once, while it is on its way');
      now = { ...now, state: 'degraded', health: 'unknown' };   // up, and not asked for its health yet
      await started.answer({ id: 'app_1', op: 'start', state: 'degraded' });
      assert.match(text(), /Starting/); assert.doesNotMatch(text(), /asleep|health check is failing/); assert.throws(() => button(/^Wake$/));
    });
    const preview = { ...now, state: 'sleeping', health: 'sleeping', preview_of: { app_id: 'app_0', app_slug: 'shop', pull_request: 7 } };
    if (tab === 'overview') await mount({ get: reads(() => preview) }, page(tab), async ({ text, button }) => { assert.match(text(), /asleep/); assert.throws(() => button(/^Wake$/)); });
  }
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

test('an app with no address says so: nothing to open, no sleep to set, no domain to add, and no preview', async () => {
  const sent: any[] = []; let now: App = { ...APP, access_mode: 'public', has_access_secret: false, sleep_after_minutes: 5 };
  const patch = async (_: string, body: any) => { sent.push(body); now = { ...now, ...body, url: '' }; return { ...now, redeploy_queued: false }; };
  await mount({ get: reads(() => now), patch }, page('settings'), async ({ press, text }) => {
    assert.match(text(), /Sleep when idle/);
    await press(/^No address$/);
    assert.match(text(), /Nobody can open it\. For workers, bots and databases\./); assert.doesNotMatch(text(), /Sleep when idle/);
    await press(/^Save$/);
    assert.deepEqual(sent, [{ access_mode: 'none' }]);
    assert.doesNotMatch(text(), /Needs a|shop\.apps\.test/);
  });
  await mount({ get: async (p: string) => (p === '/v1/apps/app_1' ? { ...now, currentDeploymentId: 'dpl_1', deployments: [{ id: 'dpl_1', seq: 1, status: 'live' }] } : p.includes('/metrics') ? { points: [] } : []) }, <AppPage route={{ page: 'app', id: 'app_1', tab: 'overview' }} />, async ({ text }) => {
    assert.match(text(), /No address/); assert.match(text(), /Always on/);
  });
  assert.equal(previewsBlocked(now, {} as any)?.title, 'This app has no address');
  await mount({ get: async () => [], post: async (_: string, body: any) => { sent.push(body); throw { body: { error: 'no' } }; } }, <NewApp />, async ({ node, press, type }) => {
    await press(/^Docker image$/); await type('Image', 'nginx:1.27'); await press(/^5 min$/); await press(/^No address$/);
    await act(async () => { node.querySelector('form').dispatchEvent(new (globalThis as any).window.Event('submit', { bubbles: true, cancelable: true })); });
    assert.deepEqual([sent[1].access_mode, 'sleep_after_minutes' in sent[1]], ['none', false]);
  });
});

test('an app that nobody opens shows a port, and what HTTP answers will do, only while it is asked over HTTP', async () => {
  const sent: any[] = []; let now: App = { ...APP, access_mode: 'none', url: '', health_cmd: null, health_allow_auth: false };
  const api = { get: reads(() => now), patch: async (_: string, body: any) => { sent.push(body); return now; } };
  const line = 'Leave it empty if the app answers no HTTP.';
  const shown = (node: any) => [/Port/.test([...node.querySelectorAll('label')].map((l: any) => l.textContent).join()), /Healthy on 401/.test(node.textContent), node.textContent.includes(line)];
  await mount(api, page('settings'), async ({ node, type, press }) => {
    assert.deepEqual(shown(node), [true, true, true]);
    await type('Port', ''); await type('Health path', '');
    assert.deepEqual(shown(node), [false, false, false]);
    await press(/^Save/);   // the port that is not shown neither stops it nor is sent
    assert.deepEqual(sent, [{ health_path: null }]);
  });
  now = { ...now, healthPath: null };
  await mount(api, page('settings'), async ({ node, press, type }) => {
    assert.deepEqual(shown(node), [false, false, false]);
    await type('Health path', '/up'); assert.deepEqual(shown(node), [true, true, true]);
    await type('Health command', 'pg_isready'); assert.deepEqual(shown(node), [false, false, false]);
    await press(/^Public$/); assert.deepEqual(shown(node), [true, false, false], 'its address needs a port');
    await type('Health command', ''); assert.deepEqual(shown(node), [true, true, false]);
  });
});

test('the health path an app gets with an address is the one the page shows, and one that has an address already keeps what it has', async () => {
  const sent: any[] = []; let now: App = { ...APP, access_mode: 'none', url: '', healthPath: null, health_cmd: null, health_allow_auth: false };
  const api = { get: reads(() => now), patch: async (_: string, body: any) => { sent.push(body); return now; } };
  const path = (node: any) => [...node.querySelectorAll('input')].find((i: any) => i.closest('.ui-field')?.textContent.startsWith('Health path'))?.placeholder;
  const opens = async (typed: string | null, want: object) => mount(api, page('settings'), async ({ node, type, press, text }) => {
    assert.equal(path(node), 'None: its program runs');
    await press(/^Public$/); assert.equal(path(node), '/'); assert.match(text(), /Healthy on 401/);
    if (typed) await type('Health path', typed);
    await press(/^Save/); assert.deepEqual(sent.pop(), want);
  });
  await opens(null, { access_mode: 'public', health_path: '/' }); await opens('/up', { access_mode: 'public', health_path: '/up' });
  now = { ...now, health_cmd: ['ask'] };
  await mount(api, page('settings'), async ({ node, press }) => {
    await press(/^Public$/); assert.equal(path(node), undefined, 'not asked while there is a command');
    await press(/^Save/); assert.deepEqual(sent.pop(), { access_mode: 'public' });
  });
  now = { ...now, access_mode: 'public', url: 'https://shop.apps.test', health_cmd: null };
  await mount(api, page('settings'), async ({ node, type, press, text }) => {
    assert.equal(path(node), 'None: its program runs'); assert.doesNotMatch(text(), /Healthy on 401/);
    await type('Display name', 'Shop'); await press(/^Save/); assert.deepEqual(sent.pop(), { name: 'Shop' });
  });
});

test('an app that nobody opens has an extra port only if it has one saved, and that is not held against a port it does not show', async () => {
  const sent: any[] = []; let now: App = { ...APP, port: 8080, access_mode: 'none', url: '', healthPath: null, health_cmd: null, ports: {} };
  const api = { get: reads(() => now), patch: async (_: string, body: any) => { sent.push(body); return now; } };
  await mount(api, page('settings'), async ({ text, press }) => {
    assert.doesNotMatch(text(), /Extra port/); await press(/^Public$/); assert.match(text(), /Extra port/);
  });
  now = { ...now, ports: { admin: 8080 } };
  await mount(api, page('settings'), async ({ text, type, press }) => {
    assert.match(text(), /Extra port/);
    await type('Name', 'ops'); await press(/^Save/); assert.deepEqual(sent, [{ ports: { ops: 8080 } }]);
  });
});

test('how an app is asked whether it is well: a command, or whether its program runs, for one that nobody opens', async () => {
  const sent: any[] = []; let now: App = { ...APP, access_mode: 'none', url: '', health_cmd: null };
  const patch = async (_: string, body: any) => { sent.push(body); now = { ...now, ...(body.health_cmd !== undefined ? { health_cmd: body.health_cmd } : {}), ...(body.health_path !== undefined ? { healthPath: body.health_path } : {}) }; return { ...now, redeploy_queued: false }; };
  await mount({ get: reads(() => now), patch }, page('settings'), async ({ node, press, type }) => {
    await type('Health path', ''); await press(/^Save$/);
    assert.deepEqual(sent.pop(), { health_path: null });
    const cmd = node.querySelector('textarea[aria-label="Health command"]');
    await act(async () => { Object.getOwnPropertyDescriptor(Object.getPrototypeOf(cmd), 'value')!.set!.call(cmd, 'pg_isready -q'); cmd.dispatchEvent(new (globalThis as any).window.Event('input', { bubbles: true })); });
    await press(/^Save$/);
    assert.deepEqual(sent.pop(), { health_cmd: ['pg_isready', '-q'] }, 'and the path is not sent again');
  });
  const shows = (app: Partial<App>, ...says: RegExp[]) => mount({ get: async (p: string) => (p === '/v1/apps/app_1' ? { ...now, state: 'degraded', currentDeploymentId: 'dpl_1', deployments: [{ id: 'dpl_1', seq: 1, status: 'live' }], ...app } : p.includes('/metrics') ? { points: [] } : []) },
    <AppPage route={{ page: 'app', id: 'app_1', tab: 'overview' }} />, async ({ text }) => { for (const s of says) assert.match(text(), s); });
  await shows({ healthPath: null, health_cmd: null }, /Its program runs/, /The program is not running/);
  await shows({ healthPath: null, health_cmd: ['pg_isready', '-q'] }, /pg_isready -q does not exit 0/);
  await shows({ healthPath: '/up', health_cmd: null }, /:80\/up/, /\/up on port 80 does not answer 2xx or 3xx/);
  await mount({ get: async () => [], post: async (_: string, body: any) => { sent.push(body); throw { body: { error: 'no' } }; } }, <NewApp />, async ({ node, press, type, text }) => {
    const deploy = () => act(async () => { node.querySelector('form').dispatchEvent(new (globalThis as any).window.Event('submit', { bubbles: true, cancelable: true })); });
    await press(/^Docker image$/); await type('Image', 'postgres:17'); await press(/^No address$/);
    assert.doesNotMatch(text(), /Health path/);
    await deploy(); await type('Health command', 'pg_isready -q'); await deploy(); await press(/^Public$/); await deploy();
    assert.deepEqual(sent.map((b) => [b.port, b.health_path, b.health_cmd]), [[undefined, undefined, undefined], [undefined, undefined, ['pg_isready', '-q']], [8080, '/', undefined]]);
  });
});

const dom = (status: AppCustomDomain['status'], more: Partial<AppCustomDomain> = {}): AppCustomDomain => ({
  id: 'dom_1', hostname: 'www.shop.dev', status, verified_at: null, created_at: '2026-12-01T00:00:00Z', failing_since: null, reason: null,
  dns_instructions: { txt: { type: 'TXT', host: '_platinum-verify.www.shop.dev', value: 'pt-verify=abc' }, cname: { type: 'CNAME', host: 'www.shop.dev', target: 'shop.apps.test' }, is_apex: false, apex_note: null }, ...more,
});
const link = (node: any) => !!node.querySelector('a[href="https://www.shop.dev"]');
const domains = (listed: () => any) => reads(() => APP, (p) => (p.endsWith('/domains') ? listed() : undefined));

test('a release command shows its step, and a cancel, a stop and a rollback say when it may already have run', async () => {
  const steps = (release: 'running' | 'done', last: 'pending' | 'done') => [{ name: 'build' as const, status: 'done' as const }, { name: 'release' as const, status: release }, ...(['boot', 'health', 'switch'] as const).map((name) => ({ name, status: last }))];
  const app: App = { ...APP, currentDeploymentId: 'dpl_2', release_cmd: ['npm', 'run', 'migrate'], deployments: [
    { id: 'dpl_3', seq: 3, status: 'booting', steps: steps('running', 'pending') }, { id: 'dpl_2', seq: 2, status: 'live', steps: steps('done', 'done') },
    { id: 'dpl_1', seq: 1, status: 'superseded', templateId: 't', steps: steps('done', 'done') },
    { id: 'dpl_0', seq: 0, status: 'cancelled', error: { message: 'cancelled; its release command had been sent, and may have run' }, steps: steps('running', 'pending').map((s) => (s.name === 'build' ? s : { ...s, status: 'skipped' as const, started_at: s.name === 'release' ? '2026-01-01T00:00:00Z' : null })) }] };
  const of = (id: string) => <AppPage key="app_1" route={{ page: 'deployment', id: 'app_1', deployment: id }} />;
  const posts: string[] = [], post = async (p: string) => { posts.push(p.replace('/v1/apps/app_1/', '')); return { release_cmd_may_have_run: posts.length !== 4 }; };
  await mount({ get: reads(() => app, (p) => (p.includes('/logs') ? { text: '', cursor: 0, done: true } : app.deployments!.find((d) => p.endsWith(d.id)))), post }, of('dpl_3'), async ({ node, press, show, toasts, text }) => {
    assert.deepEqual([...node.querySelectorAll('.ap-step-name')].map((x: any) => x.textContent), ['Build', 'Release', 'Start', 'Health check', 'Go live']);
    assert.match(text(), /Releasing/);
    await press(/^Cancel$/);
    await show(of('dpl_0')); assert.deepEqual([...node.querySelectorAll('.ap-step-time')].map((x: any) => x.textContent), ['Done', 'Stopped', 'Skipped', 'Skipped', 'Skipped']);
    assert.match(text(), /Cancelled; its release command had been sent, and may have run\./);
    await show(of('dpl_1')); await press(/^Roll back to this$/);
    assert.equal(toasts.length, 2); for (const t of toasts) assert.match(t, /release command may already have run/);
    await press(/^Roll back to this$/); await press(/^Roll back to this$/);
    assert.equal(toasts.length, 3, 'said only when it may have');
  });
  assert.deepEqual(posts, ['deployments/dpl_3/cancel', 'rollback', 'rollback', 'rollback']);
});

test('a start says that the saved source is not live', async () => {
  const app: App = { ...APP, state: 'stopped' };
  await mount({ get: reads(() => app), post: async () => ({ id: app.id, op: 'start', state: 'running', source_not_live: true, hint: 'h' }) }, <AppPage key="app_1" route={{ page: 'app', id: 'app_1', tab: 'logs' }} />, async ({ press, toasts }) => {
    await press(/^Start$/);
    assert.equal(toasts.length, 1); assert.match(toasts[0]!, /saved source is not live\. Redeploy to deploy it/);
  });
});

test('an added domain shows its records at once, and is asked about until it is verified', async () => {
  let listed: AppCustomDomain[] = [];
  await mount({ get: domains(() => listed), post: async () => (listed = [dom('pending')])[0] }, page('overview'), async ({ node, text, polls, type, press }) => {
    assert.equal(polls.length, 0, 'nothing is waiting yet');
    await type('Domain', 'www.shop.dev'); await press(/^Add domain$/);
    assert.match(text(), /pt-verify=abc/); assert.equal(polls.length, 1);
    listed = [dom('verified')];
    await act(async () => polls.at(-1)!());
    assert.match(text(), /Verified/); assert.ok(link(node)); assert.equal(polls.length, 1, 'nothing left to wait for');
  });
});

test('the name being added is locked while it is sent, kept when it is refused, and there after a look at another tab', async () => {
  const add = held();
  await mount({ get: domains(() => []), post: () => add.promise }, page('overview'), async ({ field, type, press, show, text }) => {
    await type('Domain', 'www.shop.dev'); await press(/^Add domain$/);
    await show(page('settings')); await show(page('overview'));
    assert.equal(field('Domain').readOnly, true);
    await type('Domain', 'two.shop.dev');
    assert.equal(field('Domain').value, 'www.shop.dev');
    await add.fail({ body: { error: 'www.shop.dev is already verified for another app' } });
    assert.match(text(), /already verified for another app/); assert.deepEqual([field('Domain').value, field('Domain').readOnly], ['www.shop.dev', false]);
  });
});

test('a check that passes after its domain was removed does not bring it back', async () => {
  let listed = [dom('pending')];
  const check = held();
  await mount({ get: domains(() => listed), post: () => check.promise }, page('overview'), async ({ node, text, button, press, polls, toasts, show }) => {
    await press(/^Verify$/);
    await show(page('deployments')); await show(page('overview'));
    assert.equal(button(/^Remove www/).disabled, true, 'one thing at a time, on every visit');
    listed = [];   // removed from another window
    await act(async () => polls.at(-1)!());
    assert.doesNotMatch(text(), /www\.shop\.dev/);
    await check.answer(dom('verified'));
    assert.doesNotMatch(text(), /www\.shop\.dev/); assert.equal(link(node), false); assert.deepEqual(toasts, []);
  });
});

test('a domain that every read after its check leaves out is gone, and nothing keeps asking', async () => {
  let listed = [dom('pending')]; const check = held();
  await mount({ get: domains(() => listed), post: () => check.promise }, page('overview'), async ({ press, text, polls, settle }) => {
    await press(/^Verify$/);
    listed = []; const asked = polls.length;
    await check.answer(dom('verified')); await settle();
    assert.doesNotMatch(text(), /www\.shop\.dev/); assert.equal(polls.length, asked);
  });
});

test('a check that fails after a refresh saw the domain verified leaves no error beside it', async () => {
  let listed = [dom('pending')];
  const check = held();
  await mount({ get: domains(() => listed), post: () => check.promise }, page('overview'), async ({ text, press, polls }) => {
    await press(/^Verify$/);
    listed = [dom('verified')];
    await act(async () => polls.at(-1)!());
    await check.fail({ body: { error: 'no TXT record yet' } });
    assert.match(text(), /Verified/); assert.doesNotMatch(text(), /no TXT record/);
  });
});

test('a domain whose DNS went wrong says how, and can be checked again; it links while it still serves', async () => {
  const reason = { code: 'dns_not_pointed', message: 'www.shop.dev is a CNAME to old.example.net' };
  await mount({ get: domains(() => [dom('verified', { failing_since: '2026-12-20T00:00:00Z', reason })]) }, page('overview'), async ({ node, text }) => {
    assert.match(text(), /DNS failing/); assert.match(text(), /a CNAME to old\.example\.net/); assert.ok(link(node));
  });
  let listed = [dom('suspended', { reason })];
  await mount({ get: domains(() => listed), post: async () => (listed = [dom('verified')])[0] }, page('overview'), async ({ node, text, press }) => {
    assert.match(text(), /Suspended/); assert.match(text(), /a CNAME to old\.example\.net/); assert.equal(link(node), false);
    assert.match(text(), /pt-verify=abc/, 'the records that fix it are open'); assert.match(text(), /shop\.apps\.test/);
    await press(/^Verify$/);
    assert.match(text(), /Verified/); assert.doesNotMatch(text(), /old\.example\.net/); assert.ok(link(node));
  });
});

test('of several domains, the records are open for the newest one waiting and for one that broke', async () => {
  const listed = [dom('pending'), dom('suspended', { id: 'dom_2', hostname: 'two.shop.dev' }), dom('verified', { id: 'dom_3', hostname: 'three.shop.dev' }), dom('pending', { id: 'dom_4', hostname: 'four.shop.dev' })];
  await mount({ get: domains(() => listed) }, page('overview'), async ({ node }) => {
    assert.deepEqual([...node.querySelectorAll('.ap-domain-item')].map((r: any) => !!r.querySelector('.ap-dns')), [false, true, false, true]);
  });
});

test('an app with ten domains is not offered an eleventh until one is removed', async () => {
  let listed = Array.from({ length: 10 }, (_, i) => dom('verified', { id: `dom_${i}`, hostname: `w${i}.shop.dev` }));
  await mount({ get: domains(() => listed), del: async (p: string) => { listed = listed.filter((d) => !p.endsWith(d.id)); return { deleted: true }; } }, page('overview'), async ({ node, text, press }) => {
    assert.match(text(), /An app can have 10 domains/); assert.equal(node.querySelector('input[aria-label="Domain"]'), null);
    await press(/^Remove w3\.shop\.dev$/);
    assert.doesNotMatch(text(), /An app can have 10 domains/); assert.ok(node.querySelector('input[aria-label="Domain"]'));
  });
});

test('a removed domain is not listed again by a read that started before its removal', async () => {
  const slow = held<any>(); let n = 0;
  await mount({ get: domains(() => (n++ === 1 ? slow.promise : n > 2 ? [] : [dom('verified')])), del: async () => ({ id: 'dom_1', deleted: true }) }, page('overview'), async ({ press, text }) => {
    await act(async () => { document.dispatchEvent(new (globalThis as any).window.Event('visibilitychange')); });
    await press(/^Remove www/);
    assert.doesNotMatch(text(), /www\.shop\.dev/);
    await slow.answer([dom('verified')]);
    assert.doesNotMatch(text(), /www\.shop\.dev/); assert.equal(n, 3);
  });
});

test('an app that was never deployed can have its domains set up', async () => {
  await mount({ get: reads(() => ({ ...APP, state: 'created' })) }, page('overview'), async ({ text, button }) => {
    assert.match(text(), /Nothing deployed yet/); assert.ok(button(/^Add domain$/));
  });
});

test('copying where the page has no clipboard says so', async () => {
  await mount({ get: reads(() => APP) }, page('overview'), async ({ press, toasts }) => {
    Object.defineProperty(globalThis.navigator, 'clipboard', { value: undefined, configurable: true });
    await press(/^Copy address$/);
    assert.deepEqual(toasts, ['error: Could not copy the address. Select it and copy it yourself.']);
  });
});

const id = (n: number) => `vol_01TEST00000000000000000${String(n).padStart(3, '0')}`;
const vol = (n: number, type = 'sharedfs'): OrgVolume => ({ id: id(n), name: `data-${n}`, type });

test('a second save starts from what the first one saved: a removed mount stays removed', async () => {
  const mounts = { '/data': { volume: id(1) }, '/cache': { volume: id(2) } }, app = { ...APP, state: 'stopped', volumes: mounts };
  const slow = held(), sent: any[] = []; let first = true;
  const get = reads(() => { if (first) { first = false; return app; } return slow.promise; });
  await mount({ get, patch: async (_: string, body: any) => { sent.push(body.volumes); return { ...app, ...body, deployments: undefined, redeploy_queued: false }; } }, page('settings'), async ({ press, type }) => {
    await press(new RegExp(`^Remove ${id(1)}$`)); await press(/^Save$/);
    await type(`Where ${id(2)} is mounted`, '/second'); await press(/^Save$/);
    assert.deepEqual(sent, [{ '/cache': { volume: id(2) } }, { '/second': { volume: id(2) } }]);
  });
});

test('volumes that could not be listed are not called none, and Try again lists them', async () => {
  let answer = async (): Promise<any> => { throw { body: { error: 'the database is away' } }; };
  await mount({ get: reads(() => ({ ...APP, volumes: {} }), (p) => (p.startsWith('/v1/volumes') ? answer() : undefined)) }, page('settings'), async ({ text, press, button }) => {
    assert.match(text(), /Could not list the volumes: the database is away/); assert.doesNotMatch(text(), /no volumes yet/i);
    answer = async () => ({ volumes: [vol(1)], next_cursor: null });
    await press(/^Try again$/);
    assert.doesNotMatch(text(), /Could not list|no volumes yet/i); assert.equal(button(/^Add volume$/).disabled, false);
  });
  await mount({ get: reads(() => ({ ...APP, volumes: {} })) }, page('settings'), async ({ text }) => assert.match(text(), /no volumes yet/i));
});

test('a volume past the first page is found: the one mounted by itself, another by typing its name', async () => {
  const asked: string[] = [], all = [vol(1), vol(301, 'block'), vol(302)];
  const search = async (p: string) => {
    const q = new URL(p, 'http://x').searchParams.get('q'); asked.push(q ?? '');
    return q ? { volumes: all.filter((v) => v.id === q || v.name.includes(q)), next_cursor: null } : { volumes: [all[0]], next_cursor: id(1) };
  };
  await mount({ get: reads(() => ({ ...APP, volumes: { '/models': { volume: id(301), read_only: true } } }), (p) => (p.startsWith('/v1/volumes') ? search(p) : undefined)) }, page('settings'), async ({ node, type, press, settle }) => {
    await settle();
    assert.ok(node.querySelector('input[aria-label="Where data-301 is mounted"]'), 'the mounted volume has its name'); assert.deepEqual(asked, ['', id(301)]);
    await press(/^Add volume$/);
    await type('Volume of mount 2', '302');
    await act(async () => { await new Promise((r) => setTimeout(r, 350)); });
    assert.deepEqual(asked, ['', id(301), '302']);
  });
});

test('Try again repeats the search that failed', async () => {
  const asked: Array<string | null> = []; let down = true;
  const more = (p: string) => {
    if (!p.startsWith('/v1/volumes')) return undefined;
    const q = new URL(p, 'http://x').searchParams.get('q'); asked.push(q);
    if (q && down) throw { body: { error: 'away' } };
    return q ? { volumes: [{ id: id(302), name: 'data-302', type: 'sharedfs' }], next_cursor: null } : { volumes: [{ id: id(1), name: 'data-1', type: 'sharedfs' }], next_cursor: id(1) };
  };
  await mount({ get: reads(() => ({ ...APP, volumes: {} }), more) }, page('settings'), async ({ press, type, text }) => {
    await press(/^Add volume$/); await type('Volume of mount 1', '302');
    await act(async () => { await new Promise((r) => setTimeout(r, 350)); });
    assert.match(text(), /away/); down = false;
    await press(/^Try again$/);
    assert.deepEqual(asked, [null, '302', '302']); assert.doesNotMatch(text(), /away/);
  });
});

test('a volume row left blank is nothing to save', async () => {
  await mount({ get: reads(() => ({ ...APP, volumes: {} }), (p) => (p.startsWith('/v1/volumes') ? { volumes: [{ id: id(1), name: 'data-1' }], next_cursor: null } : undefined)) }, page('settings'), async ({ press, node }) => {
    await press(/^Add volume$/);
    assert.equal(!!node.querySelector('.ap-save'), false);
  });
});

test('an app deployed from a folder says so, and its Settings ask for no repository', async () => {
  const source = { kind: 'source', context_s3_key: 'k' };
  const get = reads(() => ({ ...APP, source, deployments: [{ id: 'dpl_1', seq: 1, status: 'failed', source, steps: [] }] }));
  await mount({ get }, page('settings'), async ({ node, text }) => {
    assert.match(text(), /Deployed from a folder with pt app deploy/);
    assert.equal([...node.querySelectorAll('button')].some((b: any) => /^(Repository|Docker image)$/.test(b.textContent)), false);
  });
  await mount({ get }, page('overview'), async ({ text }) => { assert.match(text(), /Uploaded folder/); assert.doesNotMatch(text(), /build context/i); });
});

/** The memory chart over `samples` of [used, limit, VMs], a minute apart: its axis, its line, and its caption at each sample, the latest first. */
async function memoryChart(samples: number[][], now: number) {
  const live = { id: 'dpl_1', seq: 1, status: 'live' }, t0 = Math.floor(Date.now() / 1000) - 60 * samples.length;
  const points = samples.map(([mem_mb, mem_limit_mb, vms, mem_own_mb], i) => ({ t: t0 + 60 * i, cpu_pct: 5, mem_mb, ...(vms ? { mem_limit_mb, vms } : {}), ...(mem_own_mb ? { mem_own_mb, mem_own_limit_mb: 1000 } : {}) }));
  const seen = { label: '', axis: '', line: '', captions: [] as string[] };
  await mount({ get: reads(() => ({ ...APP, ramMb: 1024, health: 'healthy', currentDeploymentId: 'dpl_1', deployments: [live] }), (p) => (p.includes('/metrics') ? { points, mem_limit_mb: now } : undefined)) }, page('overview'), async ({ node }) => {
    const chart = node.querySelectorAll('.ap-chart')[1], plot = chart.querySelector('.ap-plot');
    seen.label = chart.querySelector('figcaption span').textContent; seen.axis = chart.querySelector('.ap-max').textContent; seen.line = chart.querySelector('path').getAttribute('d');
    for (const _ of samples) {
      seen.captions.push(chart.querySelector('.ap-chart-v').textContent);
      await act(async () => plot.dispatchEvent(new (globalThis as any).window.KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true })));
    }
  });
  return { ...seen, heights: [...seen.line.matchAll(/ ([\d.]+)/g)].map((m) => Number(m[1])) };
}

test('memory is read against what the app had then: one VM, three, and one again', async () => {
  const c = await memoryChart([[512, 1024, 1], [2048, 3072, 3], [512, 1024, 1]], 1024);
  assert.equal(c.axis, '3 GiB');
  assert.deepEqual(c.captions, ['512 MiB', '2 GiB', '512 MiB'].map((m, i) => `${m} of ${i === 1 ? 3 : 1} GiB, with file cache`));
  assert.deepEqual(c.heights, [82.7, 33.7, 82.7]);
});

test('with one VM throughout, and with an API that gives no limit with a sample, memory reads as it did', async () => {
  const one = await memoryChart([[512, 1024, 1], [768, 1024, 1]], 1024), older = await memoryChart([[512], [768]], 1024);
  for (const c of [one, older]) { assert.equal(c.axis, '1 GiB'); assert.deepEqual(c.captions, ['768 MiB of 1 GiB, with file cache', '512 MiB of 1 GiB, with file cache']); assert.deepEqual(c.heights, [50, 25.5]); }
  // Kept from before the API gave limits, next to newer ones: against today's limit.
  assert.deepEqual((await memoryChart([[512], [2048, 3072, 3]], 3072)).captions, ['2 GiB of 3 GiB, with file cache', '512 MiB of 3 GiB, with file cache']);
});

test('memory is what the app\'s programs hold where the VMs say it, and only that; else it is called the VM\'s, file cache included', async () => {
  const c = await memoryChart([[900, 1024, 1], [950, 1024, 1, 250], [980, 1024, 1, 500]], 1024);
  assert.deepEqual([c.label, c.axis, c.captions, c.heights], ['Memory', '1000 MiB', ['500 MiB of 1000 MiB', '250 MiB of 1000 MiB', 'No sample'], [74.5, 50]]);
  assert.equal((await memoryChart([[900, 1024, 1], [950, 1024, 1]], 1024)).label, 'VM memory');
});

test('CPU and memory are read at the same moment, by keyboard, and a finger lifted keeps it', async () => {
  const live = { id: 'dpl_1', seq: 1, status: 'live' }, t0 = Math.floor(Date.now() / 1000) - 180;
  const points = [0, 1, 2].map((i) => ({ t: t0 + 60 * i, cpu_pct: 10 * (i + 1), mem_mb: 100 * (i + 1) }));
  await mount({ get: reads(() => ({ ...APP, ramMb: 1024, currentDeploymentId: 'dpl_1', deployments: [live] }), (p) => (p.includes('/metrics') ? { points, mem_limit_mb: 1024 } : undefined)) }, page('overview'), async ({ node }) => {
    const plots = [...node.querySelectorAll('.ap-plot')], shown = () => [...node.querySelectorAll('.ap-chart-v')].map((x: any) => x.textContent);
    const send = (plot: any, type: string, init: any) => act(async () => { plot.dispatchEvent(new (globalThis as any).window[type.startsWith('key') ? 'KeyboardEvent' : 'PointerEvent'](type, { bubbles: true, ...init })); });
    assert.deepEqual(shown(), ['30%', '300 MiB of 1 GiB, with file cache']);
    await send(plots[0], 'keydown', { key: 'Home' });
    assert.deepEqual(shown(), ['10%', '100 MiB of 1 GiB, with file cache']);
    assert.match(plots[1].getAttribute('aria-valuetext'), /^100 MiB of 1 GiB, with file cache at /);
    await send(plots[1], 'keydown', { key: 'ArrowRight' });
    assert.deepEqual(shown(), ['20%', '200 MiB of 1 GiB, with file cache']);
    await send(plots[1], 'pointerout', { pointerType: 'touch' });
    assert.deepEqual(shown(), ['20%', '200 MiB of 1 GiB, with file cache']);
    await send(plots[1], 'pointerout', { pointerType: 'mouse' });
    assert.deepEqual(shown(), ['30%', '300 MiB of 1 GiB, with file cache']);
  });
});

test('a chart of several lines names each, says which one has no sample, and breaks a line where samples are missing', async () => {
  const points = [0, 1, 2, 3, 20, 21, 22, 23].map((t) => ({ t, p50: t, p95: t === 23 ? null : 2 * t }));
  await mount({}, <Chart label="Latency" over="last hour" points={points} from={0} to={23} max={50} fmt={(v) => `${v} ms`} at={null} onAt={() => {}}
    series={[{ label: 'p50', look: 'quiet', value: (p) => p.p50 }, { label: 'p95', value: (p) => p.p95 }]} />, async ({ node }) => {
    assert.deepEqual([...node.querySelectorAll('.ap-chart-v')].map((x: any) => x.textContent), ['p50 23 ms', 'p95 No sample']);
    assert.equal(node.querySelector('[role="slider"]').getAttribute('aria-valuetext').split(' at ')[0], 'p50 23 ms, p95 no sample');
    assert.deepEqual([...node.querySelectorAll('path')].map((p: any) => p.getAttribute('d').split('M').length - 1), [2, 2]);
  });
});

test('a command that the API took is no reason to refuse another edit in Settings, however long it is as one line', async () => {
  const long = ['run', 'x'.repeat(3000), 'y'.repeat(3000)], sent: any[] = [];
  let app: App = { ...APP, start_cmd: long, release_cmd: long, health_cmd: long };
  const patch = async (_: string, body: any) => { sent.push(body); return (app = { ...app, ...body }); };
  await mount({ get: reads(() => app), patch }, page('settings'), async ({ type, press }) => { await type('Display name', 'Shop'); await press(/^Save/); });
  assert.deepEqual(sent, [{ name: 'Shop' }]);
});

test('the login of an image is asked for behind Private image, kept by its user name, and its password never comes back', async () => {
  const image = 'r.example.com/acme/web:1', sent: any[] = [];
  let app: App = { ...APP, source: { kind: 'image', image } };
  const patch = async (_: string, body: any) => { sent.push(body.source); const { token, ...s } = { image: (app.source as any).image, ...body.source }; return (app = { ...app, source: s.username ? { ...s, has_token: true } : s }); };
  const labels = (node: any) => [...node.querySelectorAll('label')].map((l: any) => l.textContent);
  await mount({ get: reads(() => app), patch }, page('settings'), async ({ node, press, type }) => {
    assert.ok(!labels(node).some((l) => /^User name/.test(l)), 'closed until it is asked for');
    await press(/^Private image$/); await type('User name', 'robot'); await press(/^Save/);
    assert.match(node.textContent, /Enter the password or access token/); assert.deepEqual(sent, []);
    await type('Password or access token', 'open sesame'); await press(/^Save/);
  });
  await mount({ get: reads(() => app), patch }, page('settings'), async ({ node, press, type }) => {
    const secret = node.querySelector('input[type="password"][autocomplete="new-password"][placeholder^="Stored"]');
    assert.equal(secret.value, ''); assert.doesNotMatch(node.innerHTML, /open sesame/);
    const offers = () => [!!node.querySelector('input[type="password"][placeholder^="Stored"]'), /Clear it to remove the login/.test(node.textContent)];
    await type('Image', 'r.example.com/acme/api:1'); assert.deepEqual(offers(), [false, true]);
    await press(/^Save/); assert.match(node.textContent, /Enter the password or access token/); assert.equal(sent.length, 1);
    await type('Image', 'r.example.com/acme/web:2'); assert.deepEqual(offers(), [true, true]); await press(/^Save/);
  });
  await mount({ get: reads(() => app), patch }, page('settings'), async ({ press, type }) => { await type('User name', ''); await press(/^Save/); });
  assert.deepEqual(sent, [{ kind: 'image', image, username: 'robot', token: 'open sesame' }, { kind: 'image', image: 'r.example.com/acme/web:2', username: 'robot' }, { kind: 'image', token: null }]);
});

test('a password typed before its user name stays, the bar says a login alone deploys nothing, and one added elsewhere shows', async () => {
  const image = 'r.example.com/acme/web:1', sent: any[] = [], live = { deployments: [{ id: 'dpl_1', seq: 1, status: 'live' } as any], currentDeploymentId: 'dpl_1' };
  let app: App = { ...APP, ...live, source: { kind: 'image', image } };
  const patch = async (_: string, body: any) => { sent.push(body); return (app = { ...app, source: { kind: 'image', image, username: 'robot', has_token: true } }); };
  await mount({ get: reads(() => app), patch }, page('settings'), async ({ press, type, field, text, button, settle }) => {
    await settle(); await press(/^Private image$/);
    for (const typed of ['o', 'op', 'open sesame']) { await type('Password or access token', typed); assert.equal(field('Password or access token').value, typed); }
    await type('User name', 'robot'); assert.equal(field('Password or access token').value, 'open sesame');
    assert.match(text(), /does not redeploy the app\. The login is used from the next deploy/); assert.doesNotMatch(text(), /Save and redeploy|Saving redeploys/); assert.ok(button(/^Save$/));
    await type('Image', 'r.example.com/acme/web:2'); assert.match(text(), /Saving redeploys the app/); assert.ok(button(/^Save and redeploy$/));
    await type('Image', image); await press(/^Save$/);
  });
  assert.deepEqual(sent, [{ source: { kind: 'image', image, username: 'robot', token: 'open sesame' } }]);
  app = { ...app, source: { kind: 'image', image } };
  await mount({ get: reads(() => app), patch }, page('settings'), async ({ settle, node, field }) => {
    await settle(); assert.equal(node.querySelector('input[type="password"]'), null);
    app = { ...app, source: { kind: 'image', image, username: 'robot', has_token: true } };
    await act(async () => { const { document: page, Event } = (globalThis as any).window; page.dispatchEvent(new Event('visibilitychange')); }); await settle();
    assert.equal(field('User name').value, 'robot');
  });
  await mount({ get: async () => [] }, <NewApp />, async ({ press, type, field }) => {
    await press(/^Docker image$/); await press(/^Private image$/); await type('Password or access token', 'open'); await type('Image', image);
    assert.equal(field('Password or access token').value, 'open');
  });
});

test('saving a login does not bring back an image that the app had when the page was opened, and keeps what was typed', async () => {
  const one = 'r.example.com/acme/web:1', two = 'r.example.com/acme/web:2', sent: any[] = [];
  let app: App = { ...APP, source: { kind: 'image', image: one, username: 'robot', has_token: true } };
  const patch = async (_: string, body: any) => { sent.push(body); return app; };
  await mount({ get: reads(() => app), patch }, page('settings'), async ({ press, type, field, text }) => {
    await type('Password or access token', 'open sesame'); await type('Display name', 'Shop');
    app = { ...app, source: { kind: 'image', image: two, username: 'robot', has_token: true } };
    await press(/^Save/);
    assert.deepEqual(sent, []); assert.match(text(), /was given another image while this page was open/);
    assert.deepEqual([field('Image').value, field('User name').value, field('Password or access token').value, field('Display name').value], [two, 'robot', 'open sesame', 'Shop']);
    await press(/^Save/);
  });
  assert.deepEqual(sent, [{ source: { kind: 'image', image: two, username: 'robot', token: 'open sesame' }, name: 'Shop' }]);
  // An image that was typed here is meant, and a repository by now takes no login of an image.
  await mount({ get: reads(() => app), patch }, page('settings'), async ({ press, type, text }) => {
    await type('Image', one); app = { ...app, source: { kind: 'image', image: 'nginx:1.27' } }; await press(/^Save/);
    assert.deepEqual(sent.splice(0).slice(1), [{ source: { kind: 'image', image: one, username: 'robot' } }]);
    assert.doesNotMatch(text(), /another image while/);
  });
  app = { ...app, source: { kind: 'image', image: one, username: 'robot', has_token: true } };
  await mount({ get: reads(() => app), patch }, page('settings'), async ({ press, type, text }) => {
    await type('Password or access token', 'open sesame'); app = { ...app, source: { kind: 'git', repo: 'https://github.com/acme/shop' } }; await press(/^Save/);
    assert.deepEqual(sent, []); assert.match(text(), /another image while/);
  });
});

test('the login of an image, a health command and no address are one edit, which redeploys the app; the login alone does not', async () => {
  const image = 'r.example.com/acme/db:1', login = { kind: 'image', image, username: 'robot', token: 'open sesame' }, sent: any[] = [];
  let app: App = { ...APP, access_mode: 'public', health_cmd: null, source: { kind: 'image', image }, deployments: [{ id: 'dpl_1', seq: 1, status: 'live' } as any], currentDeploymentId: 'dpl_1' };
  const patch = async (_: string, body: any) => { sent.push(body); return app; };
  await mount({ get: reads(() => app), patch }, page('settings'), async ({ press, type, text, button, settle }) => {
    await settle(); await press(/^Private image$/); await type('User name', 'robot'); await type('Password or access token', 'open sesame');
    assert.ok(button(/^Save$/)); assert.match(text(), /does not redeploy the app/);
    await type('Health command', 'pg_isready -q'); await press(/^No address$/); await press(/^Save and redeploy$/);
  });
  assert.deepEqual(sent, [{ source: login, health_cmd: ['pg_isready', '-q'], access_mode: 'none' }]);
});

test('a password without its user name is asked about, also when another change is saved with it', async () => {
  const sent: any[] = [];
  await mount({ get: reads(() => APP), patch: async (_: string, body: any) => { sent.push(body); return APP; } }, page('settings'), async ({ press, type, text }) => {
    await press(/^Private image$/); await type('Password or access token', 'open sesame'); await type('Display name', 'Shop'); await press(/^Save/);
    assert.deepEqual(sent, []); assert.match(text(), /Enter the user name/);
    await type('Password or access token', ''); await press(/^Save/);
  });
  assert.deepEqual(sent, [{ name: 'Shop' }]);
});

for (const [label, field] of [['Release command', 'release_cmd'], ['Start command', 'start_cmd']]) test(`the ${label.toLowerCase()} is saved from Settings, and is not there with an API that has none`, async () => {
  let app: App = { ...APP, [field]: null }; const sent: any[] = [];
  const patch = async (_: string, body: any) => { sent.push(body); return (app = { ...app, ...body }); };
  await mount({ get: reads(() => app), patch }, page('settings'), async ({ node, press }) => {
    assert.deepEqual([...node.querySelectorAll('textarea.ap-cmd')].map((x: any) => x.getAttribute('aria-label')), [label]);
    const box = node.querySelector('textarea.ap-cmd');
    await act(async () => { Object.getOwnPropertyDescriptor(Object.getPrototypeOf(box), 'value')!.set!.call(box, 'npm run migrate'); box.dispatchEvent(new (globalThis as any).window.Event('input', { bubbles: true })); });
    await press(/^Save/);
  });
  assert.deepEqual(sent, [{ [field]: ['npm', 'run', 'migrate'] }]);
});

test('an app without a size shows the one it gets, marked as the default, and only what its owner set without the mark', async () => {
  const seen = async (more: Partial<App>) => {
    let app: App = { ...APP, cpu: null, ramMb: null, diskGb: null, currentDeploymentId: 'dpl_1', deployments: [{ id: 'dpl_1', seq: 1, status: 'live', source: APP.source!, steps: [] } as any], ...more }; const sent: any[] = [];
    let fields: unknown[] = [], line = '';
    const patch = async (_: string, body: any) => { sent.push(body); return (app = { ...app, ...body }); };
    await mount({ get: reads(() => app), patch }, page('settings'), async ({ field, type, press, show, node }) => {
      const [cpu, ram] = [...node.querySelectorAll('.ap-three .pt-select-trigger')].map((x: any) => x.textContent);
      fields = [cpu, ram, field('Disk').value || field('Disk').placeholder || ''];
      await type('Display name', 'Shop'); await press(/^Save/);
      await show(page('overview'));
      line = [...node.querySelectorAll('.ap-facts div')].find((x: any) => x.textContent.startsWith('Size')).querySelector('dd').textContent;
    });
    assert.deepEqual(sent, [{ name: 'Shop' }], 'a default is shown, not sent');
    return [...fields, line];
  };
  const size = { cpu: 1, ram_mb: 512, disk_gb: 2 };
  assert.deepEqual(await seen({ size }), ['1 vCPU (default)', '512 MiB (default)', '2 (default)', '1 vCPU, 512 MiB, 2 GiB disk (default)']);
  assert.deepEqual(await seen({ ramMb: 1024, size: { ...size, ram_mb: 1024 } }), ['1 vCPU (default)', '1 GiB', '2 (default)', '1 vCPU (default), 1 GiB, 2 GiB disk (default)']);
  assert.deepEqual(await seen({ cpu: 2, ramMb: 2048, diskGb: 5, size: { cpu: 2, ram_mb: 2048, disk_gb: 5 } }), ['2 vCPU', '2 GiB', '5', '2 vCPU, 2 GiB, 5 GiB disk']);
  // An API that does not say it.
  assert.deepEqual(await seen({}), ['Default', 'Default', '', 'Default']);
});

test('the extra port is saved from Settings with its address in sight, and is not there with an API that has none', async () => {
  let app: App = { ...APP }; const sent: any[] = [], heads = (node: any) => [...node.querySelectorAll('.ap-form h2')].map((h: any) => h.textContent);
  const patch = async (_: string, body: any) => { sent.push(body); return (app = { ...app, ...body }); };
  await mount({ get: reads(() => app), patch }, page('settings'), async ({ node }) => assert.ok(!heads(node).includes('Extra port')));
  app = { ...APP, ports: {}, port_urls: {} };
  await mount({ get: reads(() => app), patch }, page('settings'), async ({ node, press, text }) => {
    assert.ok(heads(node).includes('Extra port')); assert.ok(!text().includes('shop--'));
    const [name, port] = node.querySelectorAll('input[placeholder="admin"], input[placeholder="9000"]');
    const fill = (box: any, value: string) => act(async () => { Object.getOwnPropertyDescriptor(Object.getPrototypeOf(box), 'value')!.set!.call(box, value); box.dispatchEvent(new (globalThis as any).window.Event('input', { bubbles: true })); });
    await fill(name, 'admin'); await press(/^Save/);
    assert.deepEqual(sent, []); assert.match(text(), /Enter the extra port, from 1 to 65535/);
    await fill(port, '9000');
    assert.match(text(), /https:\/\/shop--admin\.apps\.test\//); assert.match(text(), /Whoever can open the app can open this address too/);
    await press(/^Save/);
  });
  assert.deepEqual(sent, [{ ports: { admin: 9000 } }]);
});

test('the address of an extra port is a link beside the app\'s own, on the list by its name, under Domains with a copy button and on the live release', async () => {
  const live = { id: 'dpl_1', seq: 1, status: 'live', source: APP.source } as any, two = { ports: { admin: 9000 }, port_urls: { admin: 'https://shop--admin.apps.test/' } };
  const own = 'https://shop.apps.test/', second = 'https://shop--admin.apps.test/', APPS = { ...APP, currentDeploymentId: 'dpl_1', deployments: [live] };
  const links = (node: any) => [...node.querySelectorAll('a[target="_blank"]')].map((a: any) => [a.textContent.replace(' (opens in a new tab)', ''), a.getAttribute('href')]);
  const show = async (app: App, ui: any, run: (node: any, text: string) => void) => mount({ get: async (p: string) => (p === '/v1/apps/app_1' ? app : p.endsWith('/deployments/dpl_1') ? live : p.endsWith('/logs?cursor=0') ? { text: '', done: true } : []) }, ui, async ({ node, text, settle }) => { await settle(); run(node, text()); });
  const release = <AppPage key="app_1" route={{ page: 'deployment', id: 'app_1', deployment: 'dpl_1' } as any} />;
  await show({ ...APPS, ...two }, page('overview'), (node, text) => { assert.deepEqual(links(node), [['shop.apps.test', own], ['shop--admin.apps.test', second]]); assert.match(text, /shop--admin\.apps\.testPort 9000/); });
  await show({ ...APPS, ...two }, release, (node) => assert.deepEqual(links(node), [['Visit shop.apps.test', own], ['Visit admin', second]]));
  await show(APPS, <AppUrl app={{ ...APPS, ...two }} className="" brief />, (node) => assert.deepEqual(links(node), [['shop.apps.test', own], ['admin', second]]));
  // Nothing behind it: said, and no link. An app without one, an API that has none, and a site that kept one: as before.
  await show({ ...APPS, ...two, state: 'stopped' }, page('overview'), (node, text) => { assert.deepEqual(links(node), []); assert.match(text, /shop--admin\.apps\.test/); });
  for (const app of [APPS, { ...APPS, ports: {}, port_urls: {} }, { ...APPS, ...two, source: { kind: 'static', bundle_s3_key: 'k' } as const }]) await show(app, page('overview'), (node) => assert.deepEqual(links(node), [['shop.apps.test', own]]));
});

test('time limits are saved from Settings, empty as the usual one, with no redeploy, and are not there with an API that has none', async () => {
  let app: App = { ...APP, start_timeout_minutes: null, release_timeout_minutes: 20 }; const sent: any[] = [];
  const patch = async (_: string, body: any) => { sent.push(body); return (app = { ...app, ...body, redeploy_queued: false }); };
  await mount({ get: reads(() => app), patch }, page('settings'), async ({ press, type, text }) => {
    await type('Minutes to start', '16'); assert.match(text(), /Enter whole minutes from 1 to 15, or nothing for 3\./);
    await press(/^Save/); assert.deepEqual(sent, []);
    await type('Minutes to start', '10'); await type('Minutes for the release command', '');
    assert.match(text(), /A new time limit counts from the next deploy\./);
    await press(/^Save/);
  });
  assert.deepEqual(sent, [{ start_timeout_minutes: 10, release_timeout_minutes: null }]);
  await mount({ get: reads(() => APP) }, page('settings'), async ({ text }) => assert.doesNotMatch(text(), /Time limits/));
});

test('what the save bar says of a time limit: alone, with the login of an image, with what applies at once, and with what redeploys', async () => {
  const app: App = { ...APP, access_mode: 'public', replicas: 1, start_timeout_minutes: null, release_timeout_minutes: null, deployments: [{ id: 'dpl_1', seq: 1, status: 'live' } as any], currentDeploymentId: 'dpl_1' };
  await mount({ get: reads(() => app), patch: async () => app }, page('settings'), async ({ press, type, text, button, settle }) => {
    await settle(); await type('Minutes to start', '10');
    assert.match(text(), /A new time limit counts from the next deploy\./); assert.doesNotMatch(text(), /applies at once/); assert.ok(button(/^Save$/));
    await press(/^No address$/); assert.match(text(), /A new time limit counts from the next deploy\. The rest applies at once\./);
    await press(/^Discard$/); await press(/^Private image$/); await type('User name', 'robot'); await type('Password or access token', 'open sesame');
    assert.match(text(), /does not redeploy the app\. The login is used from the next deploy\./);
    await type('Minutes for the release command', '20'); assert.match(text(), /The login and the time limits count from the next deploy\./); assert.ok(button(/^Save$/));
    await type('Port', '81'); assert.match(text(), /Saving redeploys the app/); assert.doesNotMatch(text(), /count from the next deploy/); assert.ok(button(/^Save and redeploy$/));
  });
});

test('New app: how long it may take to start, and its release command to run, are sent when they are typed', async () => {
  const sent: any[] = [];
  await mount({ get: async () => [], post: async (_: string, body: any) => { sent.push(body); throw { body: { error: 'no' } }; } }, <NewApp />, async ({ node, press, type, text }) => {
    const deploy = () => act(async () => { node.querySelector('form').dispatchEvent(new (globalThis as any).window.Event('submit', { bubbles: true, cancelable: true })); });
    await press(/^Docker image$/); await type('Image', 'nginx:1.27'); await deploy();
    await type('Minutes to start', '20'); await deploy(); assert.match(text(), /Minutes to start: Enter whole minutes from 1 to 15/);
    await type('Minutes to start', '10'); await type('Minutes for the release command', '20'); await deploy();
  });
  assert.deepEqual(sent.map((b) => [b.start_timeout_minutes, b.release_timeout_minutes]), [[undefined, undefined], [10, 20]]);
});

test('Settings of a static site: where it came from, who can open it, its name and Delete, and nothing about a VM', async () => {
  let app: App = { ...APP, source: { kind: 'static', bundle_s3_key: 'k' }, volumes: {}, release_cmd: null, start_cmd: null, start_timeout_minutes: null, release_timeout_minutes: null, ports: {}, health_allow_auth: false, access_mode: 'public' }; const sent: any[] = [];
  const patch = async (_: string, body: any) => { sent.push(body); return (app = { ...app, ...body, has_access_secret: true }); };
  await mount({ get: reads(() => app), patch }, page('settings'), async ({ node, press, text, type }) => {
    assert.match(text(), /Deployed from a folder with pt app deploy/);
    assert.deepEqual([...node.querySelectorAll('.ap-form h2')].map((h: any) => h.textContent), ['Source', 'Access', 'Display name', 'Delete app']);
    await press(/^Password$/); await type('Password', 'open-sesame'); await press(/^Save/);
  });
  assert.deepEqual(sent, [{ access_mode: 'password', access_secret: 'open-sesame' }]);
});

test('a static site\'s pages show nothing that needs a VM, and offer to roll it back', async () => {
  const source = { kind: 'static' as const, bundle_s3_key: 'k' }, was = { source, templateId: null, sandboxId: null, steps: [{ name: 'switch' as const, status: 'done' as const }] };
  const app: App = { ...APP, source, health: 'healthy', ramMb: 512, currentDeploymentId: 'dpl_2', deployments: [{ id: 'dpl_2', seq: 2, status: 'live', ...was }, { id: 'dpl_1', seq: 1, status: 'superseded', can_rollback: true, ...was }] };
  const asked: string[] = [], shown = (node: any, sel: string) => [...node.querySelectorAll(sel)].map((x: any) => x.textContent);
  const seen = async (a: App) => {
    let out: any;
    await mount({ get: reads(() => a, (p) => { asked.push(p); return undefined; }) }, page('logs'), async ({ node }) => {
      const tabs = shown(node, '.ap-tabs a'), facts = shown(node, '.ap-facts dt'), charts = shown(node, 'h2').includes('Usage'), back = !!node.querySelector('[aria-label="Actions for deployment #1"]');
      out = { tabs, facts, charts, back };
    });
    return out;
  };
  assert.deepEqual(await seen(app), { tabs: ['Overview', 'Deployments', 'Alerts', 'Settings'], facts: ['Source', 'Region'], charts: false, back: true });
  assert.ok(!asked.some((p) => /logs|metrics/.test(p)), 'asked for neither a log nor metrics');
  // Its files are deployed next, but an image still serves it: that one has a VM.
  const image = { ...app, deployments: [{ ...app.deployments![0], source: APP.source }] };
  assert.deepEqual((await seen(image)).tabs, ['Overview', 'Deployments', 'Logs', 'Alerts', 'Variables', 'Settings']);
});

test('watch paths are saved without a deploy, and the last push that touched none of them is in the list with the reason', async () => {
  const sent: any[] = [], git = { ...APP, source: { kind: 'git', repo: 'https://github.com/acme/web' }, auto_deploy: true, watch_paths: ['apps/web'] } as App, sha = 'b'.repeat(40);
  const label = 'Only when these files change';
  await mount({ get: reads(() => git), patch: async (_: string, body: any) => { sent.push(body); return { ...git, ...body, redeploy_queued: false }; } }, page('settings'), async ({ press, type, text, field }) => {
    assert.equal(field(label).value, 'apps/web');
    await type(label, 'apps/web\n');
    assert.doesNotMatch(text(), /Discard/);
    await type(label, 'apps/web\n packages/ui \n');
    assert.match(text(), /applies at once, without a redeploy/);
    await press(/^Save$/);
    assert.deepEqual(sent, [{ watch_paths: ['apps/web', 'packages/ui'] }]);
  });
  for (const app of [{ ...git, watch_paths: undefined }, { ...git, auto_deploy: false }]) await mount({ get: reads(() => app) }, page('settings'), async ({ text }) => assert.doesNotMatch(text(), new RegExp(label)));
  const deployments = [{ id: 'dpl_1', seq: 1, status: 'live' }], skipped_push = { sha, message: 'Fix a typo', author: 'ada', files: 2, at: '2026-12-28T00:00:00Z' };
  await mount({ get: reads(() => ({ ...git, deployments, skipped_push })) }, page('deployments'), async ({ node }) => {
    const row = node.querySelector('.ap-row');
    assert.match(row.textContent, /Fix a typo.*No watched file changed.*bbbbbbb.*Skipped/);
    assert.equal(row.querySelector('a').getAttribute('href'), `https://github.com/acme/web/commit/${sha}`);
  });
});

test('an app the GitHub App is set up for is not asked for a webhook, and can still add one; any other is asked', async () => {
  const git = { ...APP, source: { kind: 'git', repo: 'https://github.com/acme/web' }, auto_deploy: true } as App, hook = { path: '/v1/apps/app_1/git-push', secret: 's3cret' };
  for (const via_github_app of [true, false, undefined]) {
    await mount({ get: reads(() => ({ ...git, git_webhook: { ...hook, via_github_app } })) }, page('settings'), async ({ node, press }) => {
      assert.equal(/Payload URL/.test(node.textContent), !via_github_app);
      assert.equal(/The GitHub App is set up to send/.test(node.textContent), !!via_github_app);
      if (!via_github_app) return;
      await press(/^Add a webhook instead$/);
      assert.match(node.textContent, /Payload URL/);
    });
  }
});

test('a deploy hook is made, shown once with its address, replaced and removed; an API without them shows none', async () => {
  const sent: string[] = [];
  let hook: { created_at: string } | null | undefined = null, n = 0;
  const api = {
    get: reads(() => ({ ...APP, deploy_hook: hook })),
    post: async (p: string) => { sent.push(`POST ${p}`); hook = { created_at: '2026-12-28T00:00:00.000Z' }; return { path: `${p}/run?key=k${++n}`, ...hook }; },
    del: async (p: string) => { sent.push(`DELETE ${p}`); hook = null; return { deploy_hook: null }; },
  };
  const shown = (node: any) => [...node.querySelectorAll('code')].map((x: any) => x.textContent).filter((x) => x.includes('deploy-hook'));
  // On the API's own host, not the dashboard's (platinum.dev here).
  const at = `${API_ORIGIN}/v1/apps/app_1/deploy-hook/run`, shows = (key: string) => [`curl -X POST -H "Authorization: Bearer ${key}" ${at}`, `${at}?key=${key}`];
  await mount(api, page('settings'), async ({ node, press }) => {
    await press(/^Create deploy hook$/); assert.deepEqual(shown(node), shows('k1'));
    await press(/^Replace$/); assert.deepEqual(shown(node), shows('k2'));
  });
  await mount(api, page('settings'), async ({ node, press, button }) => {
    assert.deepEqual(shown(node), []); button(/^Replace$/);
    await press(/^Remove$/); button(/^Create deploy hook$/);
  });
  assert.deepEqual(sent, ['POST /v1/apps/app_1/deploy-hook', 'POST /v1/apps/app_1/deploy-hook', 'DELETE /v1/apps/app_1/deploy-hook']);
  hook = undefined;
  await mount(api, page('settings'), async ({ text }) => { assert.doesNotMatch(text(), /deploy hook/i); });
});

// As the API sends them: `value` is null unless it fires.
const DOWN = { kind: 'app_down', on: true, is_default: true, threshold: null, unit: null, for_minutes: 2, email: true, webhook: true, state: 'ok', since: null, value: null };
const CPU = { kind: 'cpu', on: false, is_default: true, threshold: 90, unit: '%', for_minutes: 10, email: true, webhook: true, state: 'off', since: null, value: null };
const switches = (node: any) => [...node.querySelectorAll('[role="switch"]')].map((s: any) => `${s.getAttribute('aria-label')}: ${s.getAttribute('aria-checked')}`);

test('alerts: the switch turns one on, an edit sends only what changed, and Reset puts the default back', async () => {
  let rows: any[] = [DOWN, CPU]; const sent: any[] = [];
  const put = async (p: string, body: string, o: any) => {
    assert.equal(o.headers['content-type'], 'application/json');
    const kind = p.split('/').pop(), now = { ...rows.find((r) => r.kind === kind), ...JSON.parse(body), is_default: false };
    sent.push([p, JSON.parse(body)]); rows = rows.map((r) => (r.kind === kind ? now : r));
    return now;
  };
  const del = async (p: string) => { sent.push([p, null]); rows = [DOWN, CPU]; return CPU; };
  const at = '/v1/apps/app_1/alerts/cpu';
  await mount({ get: reads(() => APP, (p) => (p === '/v1/apps/app_1/alerts' ? { alerts: rows, events: [], channels: { email: true, webhook: true } } : undefined)), put, del }, page('alerts'), async ({ node, press, field, type, settle, text }) => {
    await settle();
    assert.deepEqual(switches(node), ['App down for 2 min: true', 'CPU above 90% for 10 min: false']);
    assert.match(text(), /No alert has gone off\./);
    await act(async () => node.querySelectorAll('[role="switch"]')[1].click());
    assert.deepEqual(sent, [[at, { on: true }]]);
    await press(/^Edit CPU/); await type('Above', '500'); await press(/^Save$/);
    assert.equal(sent.length, 1); assert.match(text(), /Enter a number from 1 to 100\./);
    await type('Above', '80'); await press(/^Save$/); await settle();
    assert.deepEqual(sent[1], [at, { threshold: 80 }]);
    assert.deepEqual(switches(node)[1], 'CPU above 80% for 10 min: true');
    assert.throws(() => field('Above'), /no field/, 'the form closed');
    await press(/^Edit CPU/); await press(/^Reset to default$/); await settle();
    assert.deepEqual(sent[2], [at, null]);
    assert.deepEqual(switches(node)[1], 'CPU above 90% for 10 min: false');
    // An alert with no number has none to edit, and one that is as it came has nothing to reset.
    await press(/^Edit App down/);
    assert.throws(() => field('Above'), /no field/);
    await assert.rejects(press(/^Reset to default$/), /no button/);
  });
});

test('the memory alert says that files in /tmp count, where it is set, and no other alert does', async () => {
  const rows = [CPU, { ...CPU, kind: 'memory' }];
  await mount({ get: reads(() => APP, (p) => (p.endsWith('/alerts') ? { alerts: rows, events: [] } : undefined)) }, page('alerts'), async ({ press, settle, text }) => {
    await settle();
    await press(/^Edit CPU/);
    assert.doesNotMatch(text(), /\/tmp/);
    await press(/^Edit Memory/);
    assert.match(text(), /Files in \/tmp count: they are kept in memory\./);
  });
});

test('a refused alert change says why and leaves the switch as it was', async () => {
  await mount({ get: reads(() => APP, (p) => (p.endsWith('/alerts') ? { alerts: [DOWN], events: [] } : undefined)), put: async () => { throw { body: { error: 'not yours to change' } }; } }, page('alerts'), async ({ node, settle, toasts }) => {
    await settle();
    await act(async () => node.querySelector('[role="switch"]').click()); await settle();
    assert.deepEqual(switches(node), ['App down for 2 min: true']);
    assert.deepEqual(toasts, ['error: not yours to change']);
  });
});

test('an alert that is on says so with its number, and its history leads to the release that failed', async () => {
  const ago = (min: number) => new Date(Date.now() - min * 60_000).toISOString();
  const app: App = { ...APP, currentDeploymentId: 'dpl_1', deployments: [{ id: 'dpl_2', seq: 2, status: 'failed' }, { id: 'dpl_1', seq: 1, status: 'live' }] };
  const events = [
    { id: 'ale_3', kind: 'cpu', ref: null, fired_at: ago(4), resolved_at: null, resolution: null, value: 96.4, limit: 90, detail: null, notices: [] },
    { id: 'ale_2', kind: 'deploy_failed', ref: 'dpl_2', fired_at: ago(200), resolved_at: ago(75), resolution: 'recovered', value: null, limit: null, detail: 'The build failed', notices: [] },
  ];
  await mount({ get: reads(() => app, (p) => (p.endsWith('/alerts') ? { alerts: [{ ...CPU, on: true, state: 'firing', value: 96.4 }], events, channels: { email: false, webhook: false } } : undefined)) }, page('alerts'), async ({ node, press, settle }) => {
    await settle();
    assert.match(node.querySelector('.ap-alert-row').textContent, /Shown here only.*Alerting, reached 96\.4%/);
    const [now, before] = [...node.querySelectorAll('.ap-event')] as any[];
    assert.match(now.textContent, /CPU96\.4%, limit 90%Ongoing.*View logs/);
    assert.match(before.textContent, /Deploy failed #2The build failedRecovered after 2 h 5 min/);
    assert.equal(before.querySelector('a').getAttribute('href'), '#apps/app_1/deployments/dpl_2');
    await press(/^Edit/);   // nothing to send mail with, and no webhook yet
    assert.equal(node.querySelectorAll('.ap-alert-tell [role="checkbox"]').length, 0);
    assert.equal(node.querySelector('.ap-alert-tell a').getAttribute('href'), '#webhooks');
  });
});

test('an app without alerts, like a preview, says so, with no empty list and no history', async () => {
  await mount({ get: reads(() => APP, (p) => (p.endsWith('/alerts') ? { alerts: [], events: [], channels: { email: true, webhook: true } } : undefined)) }, page('alerts'), async ({ node, settle, text }) => {
    await settle();
    assert.match(text(), /This app has no alerts/);
    assert.deepEqual([node.querySelectorAll('.ap-alert').length, node.querySelectorAll('.ap-rows').length, /History|No alert has gone off/.test(text())], [0, 0, false]);
  });
});

test('a static site has one alert, a failed deploy', async () => {
  const site = { ...APP, source: { kind: 'static', bundle_s3_key: 'x' } }, failed = { ...DOWN, kind: 'deploy_failed', for_minutes: null };
  await mount({ get: reads(() => site, (p) => (p.endsWith('/alerts') ? { alerts: [failed], events: [] } : undefined)) }, page('alerts'), async ({ node, settle }) => {
    await settle();
    assert.deepEqual([...node.querySelectorAll('.ap-alert .ap-alert-rule')].map((x: any) => x.textContent), ['Deploy failed']);
  });
});

test('an API from before alerts is not an error, and can be asked again', async () => {
  let there = false;
  await mount({ get: reads(() => APP, (p) => { if (!p.endsWith('/alerts')) return undefined; if (there) return { alerts: [DOWN], events: [] }; throw Object.assign(new Error('x'), { status: 404 }); }) }, page('alerts'), async ({ node, press, settle, text }) => {
    await settle();
    assert.match(text(), /Alerts are not available right now/);
    there = true;
    await press(/^Try again$/); await settle();
    assert.deepEqual(switches(node), ['App down for 2 min: true']);
  });
});

test('an alert with nothing to judge by is neither fine nor down, and neither is a state this page does not know', async () => {
  const rows = [{ ...DOWN, state: 'no_data' }, { ...DOWN, kind: 'deploy_failed', for_minutes: null, state: 'ok' }, { ...CPU, on: true, state: 'paused' }, { ...CPU, kind: 'disk', threshold: 80 }];
  await mount({ get: reads(() => APP, (p) => (p.endsWith('/alerts') ? { alerts: rows, events: [], channels: { email: true, webhook: true } } : undefined)) }, page('alerts'), async ({ node, settle }) => {
    await settle();
    const states = [...node.querySelectorAll('.ap-alert-row')].map((r: any) => { const s = r.querySelector('.ui-status'); return s && [s.textContent, s.getAttribute('data-tone')]; });
    assert.deepEqual(states, [['No recent data', 'neutral'], ['OK', 'ok'], ['No recent data', 'neutral'], null]);
    assert.deepEqual(switches(node)[3], 'Disk above 80% for 10 min: false');
  });
});

test('history says why each alert ended, and only a recovery is ticked off', async () => {
  const at = new Date(Date.now() - 60 * 60_000).toISOString(), end = new Date(Date.now() - 39 * 60_000).toISOString();
  const events = ['recovered', 'asleep', 'stopped', 'off', 'deleted', 'moved', null].map((resolution, i) => ({ id: `ale_${i}`, kind: 'disk', ref: null, fired_at: at, resolved_at: end, resolution, value: 91, limit: 80, detail: null, notices: [] }));
  await mount({ get: reads(() => APP, (p) => (p.endsWith('/alerts') ? { alerts: [DOWN], events } : undefined)) }, page('alerts'), async ({ node, settle }) => {
    await settle();
    assert.deepEqual([...node.querySelectorAll('.ap-event-for')].map((x: any) => x.textContent), [
      'Recovered after 21 min', 'App fell asleep after 21 min', 'App stopped after 21 min', 'Alert turned off after 21 min', 'App deleted after 21 min', 'Ended after 21 min', 'Ended after 21 min',
    ]);
    const [tick, ...rest] = [...node.querySelectorAll('.ap-event > svg')].map((x: any) => x.innerHTML);
    assert.ok(rest.every((icon) => icon === rest[0] && icon !== tick));
  });
});

test('history says who was told that an alert fired, or why nobody was', async () => {
  const n = (channel: string, sent: number, skipped: string | null = null, of = 'fired', to = sent) => ({ channel, of, at: '2026-12-27T08:00:00Z', to, sent, skipped });
  const said = [
    [[n('email', 2), n('webhook', 1)], 'Emailed 2 people|Sent to 1 webhook'],
    [[n('email', 1), n('email', 1, null, 'resolved'), n('webhook', 0, 'nobody')], 'Emailed 1 person'],
    [[n('email', 0, 'no_mail'), n('webhook', 0, 'nobody')], 'Told nobody: email is not set up'],
    [[n('email', 0, 'off'), n('webhook', 0, 'nobody')], 'Told nobody: no webhook takes it'],
    [[n('email', 0, 'nobody'), n('webhook', 0, 'off')], 'Told nobody: there is nobody to email'],
    [[n('email', 0, 'over'), n('webhook', 0, 'off')], 'Told nobody: it was over first'],
    [[n('email', 0, 'off'), n('webhook', 0, 'off')], 'Told nobody: turned off'],
    [[n('email', 0, 'some_new_reason'), n('webhook', 0, 'off')], 'Told nobody'],
    [[n('email', 0, null, 'fired', 2), n('webhook', 0, 'nobody')], ''],   // still on its way
    [[n('webhook', 0, 'nobody')], ''],   // the mail waits for its turn and is not written yet
    [[], ''],
  ] as const;
  const events = said.map(([notices], i) => ({ id: `ale_${i}`, kind: 'app_down', ref: null, fired_at: '2026-12-27T08:00:00Z', resolved_at: null, resolution: null, value: null, limit: null, detail: 'refused', notices }));
  await mount({ get: reads(() => APP, (p) => (p.endsWith('/alerts') ? { alerts: [DOWN], events } : undefined)) }, page('alerts'), async ({ node, settle }) => {
    await settle();
    assert.deepEqual([...node.querySelectorAll('.ap-event')].map((x: any) => [...x.querySelectorAll('.ap-meta-item')].map((m: any) => m.textContent).join('|')), said.map(([, words]) => words));
  });
});

test('the list of apps has those of every page', async () => {
  const many = Array.from({ length: 201 }, (_, i) => ({ ...APP, id: `app_${i}`, slug: `shop-${i}`, name: null }));
  const get = async (p: string) => (p === '/v1/apps?limit=200' ? { apps: many.slice(0, 200), next_cursor: 'at~200' } : p === '/v1/apps?limit=200&cursor=at~200' ? { apps: many.slice(200), next_cursor: null } : []);
  await mount({ get }, <AppsTab api={{ get }} ui={{ confirm: null, toast: {}, fmtDate: String, SearchInput: () => null } as any} login="" />, async ({ node, settle }) => {
    window.location.hash = '#apps'; await settle();
    assert.equal(node.querySelectorAll('.ap-row-app').length, 201);
  });
});

test('an unhealthy app says what its check saw: one line, and the rest when it is opened', async () => {
  const vm = (health: string, detail?: string | null) => ({ id: 'sbx_1', state: 'running', health, detail });
  const says = async (vms: App['vms'], see: (node: any, text: string) => void) => mount({ get: reads(() => ({ ...APP, health: 'unhealthy', vms })) }, page('overview'), async ({ node, settle }) => {
    await settle();
    const alert = [...node.querySelectorAll('.ui-alert')].find((x: any) => /The health check is failing/.test(x.textContent));
    see(alert, alert.textContent);
  });
  await says([vm('unhealthy', '/ answered 503'), vm('unhealthy', '/ answered 503'), vm('healthy', 'not said')], (alert, text) => {
    assert.equal(text, 'The health check is failing/ answered 503View logs'); assert.equal(alert.querySelector('details'), null);
  });
  await says([vm('unhealthy', 'the health command exited 1: \x1b[31mno connection\x1b[0m\n\n  at db:5432\n<b>bold</b>'), vm('unhealthy', '/ answered 500')], (alert) => {
    assert.equal(alert.querySelector('summary').textContent, 'the health command exited 1: no connection');
    assert.deepEqual([alert.querySelector('details').open, alert.querySelector('pre').textContent, alert.querySelector('b')], [false, '  at db:5432\n<b>bold</b>\n/ answered 500', null]);
  });
  // An API that does not say it.
  for (const vms of [undefined, [vm('unhealthy')]]) await says(vms, (_, text) => assert.match(text, /^The health check is failing\/ on port 80 does not answer 2xx or 3xx\./));
});

test('older deployments of all apps are shown when they are asked for, and stay when a new one comes on top', async () => {
  const release = (n: number) => ({ id: `dpl_${n}`, appId: 'app_1', seq: n, status: 'superseded', trigger: 'manual', source: APP.source, createdAt: '2026-12-27T08:00:00Z', app: { id: 'app_1', slug: 'shop', name: null, state: 'running' } });
  let newest = 5; const asked: string[] = [];
  const get = async (p: string) => {
    asked.push(p);
    const from = Number(new URLSearchParams(p.split('?')[1]).get('cursor') ?? newest);
    return { deployments: [from, from - 1].filter((n) => n > 0).map(release), next_cursor: from > 2 ? String(from - 2) : null };
  };
  await mount({ get }, <AllDeployments />, async ({ node, settle, press, polls }) => {
    const seen = () => [...node.querySelectorAll('.ap-row-dpl .tabular-nums')].map((x: any) => x.textContent).filter((x: string) => x.startsWith('#')).join(' ');
    await settle();
    assert.equal(seen(), '#5 #4');
    await press(/Show more/); await settle();
    assert.equal(seen(), '#5 #4 #3 #2');
    newest = 6;
    await act(async () => polls.at(-1)!()); await settle();
    assert.equal(seen(), '#6 #5 #4 #3');
    await press(/Show more/); await settle();
    assert.equal(seen(), '#6 #5 #4 #3 #2 #1');
    assert.doesNotMatch(node.textContent, /Show more/);
  });
  assert.equal(asked[0], '/v1/apps/deployments?limit=100');
});

test('after a switch of organization nothing of the last one stays, nor does a read that was still on its way', async () => {
  const late = held(), asked: string[] = []; let org = 'org_a';
  const api = { get: async (p: string) => {
    asked.push(`${org} ${p}`);
    if (p.startsWith('/v1/apps?')) return org === 'org_a' ? [APP] : [{ ...APP, id: 'app_2', slug: 'blog', url: 'https://blog.apps.test/' }];
    return p === '/v1/apps/app_1' ? (asked.length > 1 ? late.promise : APP) : p.includes('/metrics') ? { points: [] } : [];
  } };
  const ui: any = { confirm: null, toast: {}, fmtDate: String, SearchInput: () => null };
  const pages = () => <OfOrg org={org}><AppsTab api={api} ui={ui} login="" /></OfOrg>;
  await mount({}, null, async ({ text, show, settle }) => {
    window.location.hash = '#apps/app_1';
    await show(pages());
    assert.match(text(), /shop/);
    await act(async () => { document.dispatchEvent(new (globalThis as any).window.Event('visibilitychange')); });
    org = 'org_b'; await show(pages()); await settle();
    assert.equal(window.location.hash, '#apps');
    assert.match(text(), /blog/); assert.doesNotMatch(text(), /shop/);
    await late.answer(APP); await settle();
    assert.doesNotMatch(text(), /shop/);
    assert.deepEqual(asked.filter((a) => a.startsWith('org_b')), ['org_b /v1/apps?limit=200'], 'the old app is not asked for again');
  });
});
