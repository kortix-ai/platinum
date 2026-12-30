// The previews of an app's pull requests: what the list says of each, and what can be done with it (apps-rig.tsx).
import test from 'node:test';
import assert from 'node:assert/strict';
import type { ReactNode } from 'react';
import { AppPage } from '../app/dashboard/_apps/app-page';
import { AppsProvider, useApps } from '../app/dashboard/_apps/parts';
import { previewsBlocked, previewsMove, previewState, previewUrls, pullCost, pullNumber, pullUrl, type Previews, type PullRequest } from '../lib/appPreviews';
import { appTabs, type App, type AppTab } from '../lib/apps';
import { mount, type Page } from './apps-rig';

const SHA = 'a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2';
const APP: App = {
  id: 'app_1', slug: 'shop', state: 'running', port: 80, url: 'https://shop.apps.test/', source: { kind: 'git', repo: 'https://github.com/acme/shop.git', ref: 'main' }, deployments: [], currentDeploymentId: 'dpl_9',
  github_access: { pull_requests: 'yes', approve_url: null }, runtime_env: { STRIPE: { secret: true }, MODE: { value: 'a' } },
};
/** What became of a pull request: the state of its preview's newest deployment, and what the preview's app says. */
const pull = (number: number, status: string | null, more: Partial<PullRequest> = {}, app: any = {}, deployment: any = {}): PullRequest => ({
  number, url: `https://github.com/acme/shop/pull/${number}`, title: `Change ${number}`, author: 'ada', branch: 'patch', sha: SHA, updated_at: '2026-12-27T10:00:00Z', waits: null, held: false,
  preview: status ? { id: `app_p${number}`, slug: `shop-pr-${number}`, url: `https://shop-pr-${number}.apps.test/`, state: 'running', health: 'healthy', live_sha: status === 'live' ? SHA : null, deployment: { id: `dpl_${number}`, seq: 1, status, ...deployment }, ...app } : null, ...more,
});
const waits = (code: string, message = 'why') => ({ waits: { code, message, until: null } });
const list = (pull_requests: PullRequest[], more: Partial<Previews> = {}): Previews => ({
  enabled: true, paused_by: null, runtime_env: {}, build_env: {}, missing: { runtime_env: [], build_env: [] }, total: pull_requests.length, pull_requests,
  estimate: { cpu: 1, ram_mb: 1024, disk_gb: 2, running_usd_per_hour: 0.0378, asleep_usd_per_day: 0.0035, build_usd_per_minute: 0.0018, note: 'An estimate.' },
  limits: { at_once: 8, organization_at_once: 20, deploys_per_day: 100, build_minutes_per_day: 240, minutes_per_build: 30, sleep_after_minutes: 15, keep_days: 14 }, ...more,
});

test('what became of a pull request, and why', () => {
  const says = (p: PullRequest) => { const s = previewState(p); return [s.group, s.label, ...(s.why ? [s.why.text, s.why.tone] : [])]; };
  const failed = { error: { code: 'build_failed', message: 'exit 1' } };
  assert.deepEqual([
    pull(1, 'live'), pull(2, 'live', {}, { state: 'sleeping', health: 'sleeping' }), pull(3, 'live', {}, { state: 'degraded' }), pull(4, 'queued'), pull(5, 'building'),
    pull(6, 'failed', {}, {}, failed), pull(7, 'cancelled'), pull(8, 'cancelled', {}, { live_sha: SHA }), pull(9, null, { held: true }),
  ].map(says), [
    ['Up', 'Live'], ['Up', 'Asleep'], ['Up', 'Unhealthy'], ['Up', 'Queued'], ['Up', 'Building'],
    ['Failed', 'Failed', 'The build failed', 'danger'], ['Held', 'Cancelled'], ['Up', 'Live', 'A newer deploy was cancelled', 'neutral'], ['Held', 'Deleted'],
  ]);
  // Those behind the first in line only say that they are in it. A limit is said, in orange. A new commit waits while the old one serves.
  assert.deepEqual([pull(1, null, waits('turn')), pull(2, null, waits('at_work')), pull(3, null, waits('day_deploys')), pull(4, 'failed', waits('turn'), {}, failed), pull(5, 'live', waits('turn')), pull(6, 'live', waits('pool'))].map(says), [
    ['Waiting', 'In line'], ['Waiting', 'In line', 'why', 'neutral'], ['Waiting', 'Waiting', 'why', 'warn'], ['Waiting', 'In line'], ['Up', 'Live', 'A new deploy is in line', 'neutral'], ['Up', 'Live', 'why', 'warn'],
  ]);
  assert.deepEqual([[], [pull(1, 'live')], [pull(1, 'building'), pull(2, null, waits('day_deploys'))], [pull(1, null, waits('turn'))], [pull(1, null, waits('turn')), pull(2, null, waits('pool'))]].map((all) => previewsMove(list(all))), [false, false, true, true, false]);
});

test('previews are never said to be on while GitHub, the connection or the size stands in their way', () => {
  const at = (access: any, more: Partial<Previews> = {}) => { const b = previewsBlocked({ ...APP, github_access: access }, list([], more)); return b && [b.title, b.link?.href]; };
  const yes = { pull_requests: 'yes', approve_url: null }, no = { pull_requests: 'no', approve_url: null };
  assert.deepEqual([
    at(yes), at({ ...yes, pull_requests: 'unknown' }), at(no), at({ ...no, approve_url: 'https://github.com/x' }), at(yes, { enabled: false, paused_by: 'disconnected' }), at(yes, { enabled: false, paused_by: 'moved' }),
    at(yes, { limits: { ...list([]).limits, at_once: 0 } }), at(no, { enabled: false }),
  ], [
    null, null, ['Previews are paused', '#apps/github'], ['Previews are paused', 'https://github.com/x'], ['Previews are paused', '#apps/app_1/settings'], ['Previews are paused', undefined],
    ['This app is too large for previews', '#apps/app_1/settings'], ['Previews need the GitHub App', '#apps/github'],
  ]);
});

test('the number of a pull request as people type it, and what one costs', () => {
  assert.deepEqual(['231', ' #231 ', '0', '-1', '2.5', 'main', ''].map(pullNumber), [231, 231, null, null, null, null, null]);
  assert.equal(pullCost(list([]).estimate), '$0.19');   // 4 hours awake, 15 build minutes, 3 days asleep
});

test('the tab is there for an app on GitHub where previews are switched on; a preview has none of its own settings', () => {
  const image = { ...APP, source: { kind: 'image', image: 'nginx:1' } as const, github_access: undefined }, preview = { ...APP, preview_of: { app_id: 'app_0', app_slug: 'shop', pull_request: 7 } };
  assert.deepEqual([appTabs(APP, true, true).includes('previews'), appTabs(APP, true).includes('previews'), appTabs(image, true, true).includes('previews')], [true, false, false]);
  assert.deepEqual([appTabs(preview, true, true), appTabs(preview, false, true)], [['overview', 'observability', 'deployments'], ['overview', 'deployments', 'logs']]);
  assert.deepEqual([pullUrl(preview), pullUrl(APP)], ['https://github.com/acme/shop/pull/7', null]);
});

/** The pages with previews switched on. `typed`: what is entered where a dialog asks. */
function On({ children, typed, asked }: { children: ReactNode; typed: string; asked: any[] }) {
  const ctx = useApps();
  return <AppsProvider value={{ ...ctx, previews: true, ui: { ...ctx.ui, confirm: async (o: any) => { asked.push(o); await o.action(typed); return true; } } }}>{children}</AppsProvider>;
}
type Open = Page & { sent: string[]; asked: any[]; rows: () => string[] };
async function open(now: () => Previews | Promise<Previews>, run: (p: Open) => Promise<void>, { app = APP, tab = 'previews' as AppTab, typed = '', answer = async (_: string): Promise<any> => ({}) } = {}) {
  const sent: string[] = [], asked: any[] = [], send = (verb: string) => async (p: string) => { sent.push(`${verb} ${p}`); return answer(p); };
  const get = async (p: string) => (p === `/v1/apps/${app.id}` ? app : p === `/v1/apps/${app.id}/previews` ? now() : []);
  await mount({ get, post: send('POST'), del: send('DELETE'), patch: send('PATCH') }, <On typed={typed} asked={asked}><AppPage route={{ page: 'app', id: app.id, tab }} /></On>, async (p) => {
    await p.settle();
    await run({ ...p, sent, asked, rows: () => [...p.node.querySelectorAll('.ap-prs section')].map((s: any) => [s.querySelector('h2').textContent, ...[...s.querySelectorAll('.ap-pr-title')].map((a: any) => a.textContent.split(' (')[0])].join(' | ')) });
  });
}

test('the list says what failed first, then what is up, waits and is held, and beside it what one costs', async () => {
  const all = [pull(5, 'live', { title: null }), pull(4, 'building'), pull(3, 'failed', {}, {}, { error: { code: 'health_failed', message: 'x' } }), pull(2, null, waits('at_work', 'Another one is deployed now.')), pull(1, null, { held: true })];
  await open(() => list(all, { total: 9 }), async ({ rows, node, text, button }) => {
    assert.deepEqual(rows(), ['Failed 1 | Change 3', 'Up 2 | Pull request 5 | Change 4', 'Waiting 1 | Change 2', 'Held 1 | Change 1']);
    for (const part of ['$0.19', 'Another one is deployed now.', 'The first 5 of 9.']) assert.ok(text().includes(part), part);
    const links = [...node.querySelectorAll('.ap-prs a')].map((a: any) => a.getAttribute('href'));
    for (const href of ['https://github.com/acme/shop/pull/3', '#apps/app_p3/deployments/dpl_3', 'https://shop-pr-5.apps.test/']) assert.ok(links.includes(href), href);
    assert.ok(!links.includes('https://shop-pr-4.apps.test/'), 'nothing is served yet');
    assert.throws(() => button(/^Deploy #[245]$/), 'one that is up or on its way is not offered a deploy');
  });
  await open(() => list([]), async ({ text }) => assert.match(text(), /No previews yetAn open pull request gets one with its next push\./));
});

test('a pull request is deployed by its number or from its row, and stands in line at once', async () => {
  const all = [pull(7, null, { held: true })], line = { ...pull(7, null), ...waits('turn') }, never = new Promise<Previews>(() => {}); let read = 0;
  await open(() => (read++ ? never : list(all)), async ({ press, sent, toasts, rows, asked }) => {
    await press(/^Deploy a pull request$/);
    assert.deepEqual([asked[0].input.validate('main') !== null, asked[0].input.validate('#7')], [true, null]);
    assert.deepEqual([sent, toasts, rows()], [['POST /v1/apps/app_1/previews/7/deploy'], ['#7 is in line'], ['Waiting 1 | Change 7']]);
  }, { typed: ' #7', answer: async () => line });
  await open(() => list(all), async ({ press, sent, toasts }) => {
    await press(/^Deploy #7$/);
    assert.deepEqual([sent, toasts], [['POST /v1/apps/app_1/previews/7/deploy'], ['error: the pull request is closed']]);
  }, { answer: async () => { throw { body: { error: 'the pull request is closed' } }; } });
});

test('a preview answers on the extra port of its app too, at its own address', () => {
  const two: App = { ...APP, ports: { admin: 9000 }, port_urls: { admin: 'https://shop--admin.apps.test/' } }, urls = (of: App, slug = 'shop-pr-5') => previewUrls(of, pull(5, 'live', {}, { slug, url: `https://${slug}.apps.test/` }).preview!);
  assert.deepEqual([urls(two), urls(APP)], [[['admin', 'https://shop-pr-5--admin.apps.test/']], []]);
  // An address is 63 characters at most before its first dot. The API gives a preview no second one that is longer.
  assert.deepEqual([urls(two, 'a'.repeat(56)).length, urls(two, 'a'.repeat(57)).length], [1, 0]);
});

test('while GitHub does not let the App in, the list says so and deploys nothing', async () => {
  await open(() => list([pull(5, 'live')]), async ({ text, button, press, sent }) => {
    assert.match(text(), /Previews are paused/);
    assert.equal(button(/^Deploy a pull request$/).disabled, true);
    await press(/^Deploy a pull request$/);
    assert.deepEqual(sent, []);
  }, { app: { ...APP, github_access: { pull_requests: 'no', approve_url: null } } });
});

test('a preview\'s own page leads back to its app, and deploys through it', async () => {
  const preview: App = { ...APP, id: 'app_p5', slug: 'shop-pr-5', preview_of: { app_id: 'app_1', app_slug: 'shop', pull_request: 5 }, auto_deploy: false, deployments: [{ id: 'dpl_9', seq: 1, status: 'live' }] };
  await open(() => list([]), async ({ node, text, press, sent }) => {
    assert.deepEqual([...node.querySelectorAll('.ap-crumbs a, .ap-crumbs [aria-current]')].map((a: any) => `${a.textContent} ${a.getAttribute('href') ?? ''}`), ['Apps #apps', 'shop #apps/app_1', 'Previews #apps/app_1/previews', '#5 ']);
    assert.doesNotMatch(text(), /Settings|Variables|Domains|Auto-deploy/);
    await press(/^Redeploy$/);
    assert.deepEqual([sent, (globalThis as any).window.location.hash], [['POST /v1/apps/app_1/previews/5/deploy'], '#apps/app_1/previews']);
  }, { app: preview, tab: 'overview' });
});
