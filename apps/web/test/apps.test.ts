// The Apps pages' rules (lib/apps.ts) and their wiring into the dashboard. node:test like the other web tests.
import test, { describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  addPairs, appsAgentPrompt, CLI_STEPS, afterDeployHref, appsHref, appState, canCancel, canRollBack, commitUrl, deploymentState, durationOf, elapsed, envProblem, errText, fmtDuration, hashTab, imageProblem,
  lineTone, logLines, looksSecret, metricPoints, normalizeRepo, parseAppsHash, repoLooksValid, runtimePatch, runtimeRows, slugFrom, slugProblem, SLUG_MAX, stepsOf, type AppsRoute, type Deployment, type Step,
  accessProblem, cmdWords, cmdLine, cmdProblem, limitProblem, TIME_LIMITS, fmtSleep, isAsleep, sleepForm, sleepProblem, sleepValue, type AccessForm, type App,
  needsReadOnly, volumeOf, volumeRows, volumesProblem, volumesValue, type OrgVolume, type VolumeRow,
  extraPortProblem, imageRepository, portUrl,
  dnsRecords, domainLive, domainNeedsDns, domainState, type AppCustomDomain, hostnameProblem, normalizeHostname,
} from '../lib/apps';
import { draftOf, settingsPatch } from '../app/dashboard/_apps/settings';
import { formOf, sourceOf, sourceProblem } from '../app/dashboard/_apps/source-fields';
import { MockReply, mockApps, mockAppsWrite } from '../app/dashboard/devtools-apps';

const d = (p: Partial<Deployment>): Deployment => ({ id: 'dpl', seq: 1, status: 'live', ...p });
const states = (x: Deployment) => stepsOf(x).map((s) => s.status);

describe('addresses', () => {
  test('every page reads back from its own address', () => {
    const routes: AppsRoute[] = [{ page: 'list' }, { page: 'new' }, { page: 'deployments' }, { page: 'github' }, { page: 'app', id: 'app_1', tab: 'overview' }, { page: 'app', id: 'app_1', tab: 'logs' }, { page: 'deployment', id: 'app_1', deployment: 'dpl_2' }];
    for (const r of routes) { assert.deepEqual(parseAppsHash(appsHref(r)), r); assert.equal(hashTab(appsHref(r)), 'apps'); }
    assert.deepEqual(parseAppsHash('#apps/app_1/nope'), { page: 'app', id: 'app_1', tab: 'overview' });
  });
  test('the dashboard keeps a page inside Apps instead of resetting the hash to its tab', () => {
    const page = readFileSync(resolve(import.meta.dirname, '../app/dashboard/page.tsx'), 'utf8');
    assert.ok(page.includes('if (sessionAuthed && hashTab(location.hash) !== tab) location.hash = tab;'));
    assert.ok(page.includes("setTab(hashTab(h) || 'sandboxes');"));
  });
  test('a deploy opens its deployment; an older API that only says "queued" opens the list of them', () => {
    assert.equal(afterDeployHref('a', { deployment: { id: 'dpl_9' } }), '#apps/a/deployments/dpl_9');
    assert.equal(afterDeployHref('a', { queued: true }), '#apps/a/deployments');
  });
});

test('the first app: the same three commands for a person and for an agent, signed in to this organization', () => {
  const login = 'pt login --org acme';
  assert.deepEqual(CLI_STEPS(login), ['npm install -g @platinum-dev/cli', login, 'pt app deploy . --wait']);
  for (const s of CLI_STEPS(login)) assert.ok(appsAgentPrompt(login).includes(s), s);
});

describe('variables', () => {
  const stored = { PLAIN: { secret: false, value: 'x' }, TOKEN: { secret: true }, OLD: { secret: true } };
  test('an untouched secret is sent as keep, never as a blank and never left out', () => {
    assert.deepEqual(runtimePatch(stored, runtimeRows(stored)), { PLAIN: { value: 'x' }, TOKEN: { keep: true }, OLD: { keep: true } });
  });
  test('a removed name is null, a replaced secret carries its value', () => {
    const rows = runtimeRows(stored).filter((r) => r.key !== 'OLD').map((r) => (r.key === 'TOKEN' ? { ...r, sealed: false, value: 'new' } : r));
    assert.deepEqual(runtimePatch(stored, rows), { PLAIN: { value: 'x' }, TOKEN: { value: 'new', secret: true }, OLD: null });
  });
  test('a pasted .env updates names in place, keeps a secret secret and marks new credentials', () => {
    const rows = addPairs(runtimeRows(stored), [{ key: 'TOKEN', value: 'n' }, { key: 'STRIPE_SECRET_KEY', value: 's' }, { key: 'LOG_LEVEL', value: 'info' }], true);
    const by = Object.fromEntries(rows.map((r) => [r.key, r]));
    assert.deepEqual([by.TOKEN.secret, by.TOKEN.sealed, by.STRIPE_SECRET_KEY.secret, by.LOG_LEVEL.secret, by.OLD.sealed], [true, false, true, false, true]);
    assert.equal(addPairs([], [{ key: 'A_TOKEN', value: 'x' }], false)[0].secret, false, 'build variables are never secret');
  });
  test('public prefixes are not secrets; twice the same name and bad names are refused', () => {
    assert.equal(looksSecret('NEXT_PUBLIC_API_KEY'), false); assert.equal(looksSecret('DATABASE_URL'), true);
    const row = (key: string) => ({ key, value: '1', secret: false });
    assert.match(envProblem([row('A'), row('A')])!, /twice/); assert.match(envProblem([row('1A')])!, /valid name/); assert.equal(envProblem([row('A'), row('_B2')]), null);
  });
});

describe('releases', () => {
  test('without steps they follow the status, and a failure lands on the step it names', () => {
    assert.deepEqual(states(d({ status: 'booting' })), ['done', 'running', 'pending', 'pending']);
    assert.deepEqual(states(d({ status: 'failed', errorMessage: 'health check never returned 2xx', templateId: 't', sandboxId: 's' })), ['done', 'done', 'failed', 'skipped']);
    assert.deepEqual(states(d({ status: 'failed', errorMessage: 'boom' })), ['failed', 'skipped', 'skipped', 'skipped']);
  });
  test('superseded reads Replaced when it served and Skipped when a newer deploy overtook it', () => {
    const steps = (s: 'done' | 'skipped') => (['build', 'boot', 'health', 'switch'] as const).map((name) => ({ name, status: s }));
    const served = d({ status: 'superseded', steps: steps('done'), templateId: 't' }), overtaken = d({ status: 'superseded', steps: steps('skipped'), templateId: 't' });
    assert.equal(deploymentState(served).label, 'Replaced'); assert.equal(deploymentState(overtaken).label, 'Skipped');
    assert.ok(canRollBack(served)); assert.ok(!canRollBack(overtaken)); assert.ok(!canRollBack({ ...served, templateId: null }), 'its build is gone'); assert.ok(!canRollBack({ ...served, can_rollback: false }));
    assert.equal(deploymentState(d({ status: 'live' }), false).label, 'Stopped');
  });
  test('cancel is offered until the switch begins, and never on an API without steps', () => {
    const at = (sw: 'pending' | 'running') => d({ status: 'checking', steps: [{ name: 'switch', status: sw }] });
    assert.ok(canCancel(at('pending'))); assert.ok(!canCancel(at('running'))); assert.ok(!canCancel(d({ status: 'building' }))); assert.ok(!canCancel(d({ status: 'live' })));
  });
  test('unhealthy wins over running', () => {
    assert.equal(appState({ state: 'running', health: 'unhealthy' }).label, 'Unhealthy'); assert.equal(appState({ state: 'running' }).label, 'Running');
  });
  test('time never runs backwards and an unfinished old release shows none', () => {
    assert.equal(elapsed('2026-01-01T00:00:10Z', null, Date.parse('2026-01-01T00:00:05Z')), 0);
    assert.equal(durationOf(d({ status: 'failed', started_at: '2026-01-01T00:00:00Z' }), Date.now()), null);
    assert.deepEqual([fmtDuration(400), fmtDuration(59_900), fmtDuration(61_000), fmtDuration(3_720_000)], ['<1s', '59s', '1m 01s', '1h 02m']);
  });
});

describe('sleep when idle', () => {
  test('asleep reads as one word, whichever field says it', () => {
    assert.equal(appState({ state: 'sleeping', health: 'sleeping' }).label, 'Sleeping'); assert.equal(appState({ state: 'running', health: 'sleeping' }).label, 'Sleeping');
    assert.ok(isAsleep({ state: 'deploying', health: 'sleeping' }), 'a deploy queued while it sleeps: its log is still not asked for');
    assert.ok(!isAsleep({ state: 'running', health: 'healthy' }));
  });
  test('minutes from 1 to 1440; always on is null, never 0', () => {
    assert.equal(sleepForm(null), null); assert.equal(sleepForm(0), null); assert.equal(sleepForm(15), '15');
    assert.equal(sleepProblem(null), null); assert.equal(sleepProblem('1440'), null);
    for (const v of ['', '0', '1441', '2.5', '-5', '1e2', '0x10', ' 15']) assert.ok(sleepProblem(v), v);   // typed as it is, never cleaned into another number
    assert.equal(sleepValue(null), null); assert.equal(sleepValue('60'), 60);
    assert.deepEqual([fmtSleep(null), fmtSleep(5), fmtSleep(120)], ['Always on', 'After 5 min idle', 'After 2 h idle']);
  });
  test('changing it saves without a redeploy, and an API that does not know it is not sent it', () => {
    const app: App = { id: 'a', slug: 'a', state: 'running', port: 80, sleep_after_minutes: null };
    const draft = draftOf(app);
    assert.deepEqual(settingsPatch(app, { ...draft, sleep: '15' }), { body: { sleep_after_minutes: 15 }, deploys: false });
    assert.deepEqual(settingsPatch({ ...app, sleep_after_minutes: 15 }, { ...draft, from: { ...app, sleep_after_minutes: 15 }, sleep: null }).body, { sleep_after_minutes: null });
    const old = { ...app, sleep_after_minutes: undefined };
    assert.deepEqual(settingsPatch(old, { ...draftOf(old), sleep: '15' }).body, {});
  });
});

describe('who can open it', () => {
  const app: App = { id: 'a', slug: 'a', state: 'running', port: 80, access_mode: 'password', has_access_secret: true };
  const patch = (a: App, access: AccessForm) => settingsPatch(a, { ...draftOf(a), access });
  test('a change saves without a redeploy, and sends a secret only when one was typed for a mode that takes it', () => {
    assert.deepEqual(patch(app, { mode: 'token', secret: null }), { body: { access_mode: 'token' }, deploys: false });
    assert.deepEqual(patch(app, { mode: 'password', secret: '' }).body, {}, 'left blank: the stored one stays');
    assert.deepEqual(patch(app, { mode: 'password', secret: 'swordfish' }).body, { access_secret: 'swordfish' });
    assert.deepEqual(patch(app, { mode: 'public', secret: 'swordfish' }).body, { access_mode: 'public' });
    assert.deepEqual(patch(app, { mode: 'none', secret: 'swordfish' }).body, { access_mode: 'none' });
    assert.deepEqual(patch({ ...app, access_mode: undefined }, { mode: 'token', secret: 'swordfish' }).body, {}, 'an API that does not know it');
  });
  test('a secret is needed once, is 8 to 512 characters, and a token must fit in a header', () => {
    const says = (mode: AccessForm['mode'], secret: string | null, stored = false) => accessProblem({ mode, secret }, stored);
    assert.equal(says('public', ''), null); assert.equal(says('none', null), null); assert.equal(says('password', '', true), null); assert.match(says('token', '')!, /Enter a token/);
    assert.match(says('password', '1234567')!, /8 to 512/); assert.match(says('password', 'x'.repeat(513))!, /8 to 512/);
    assert.equal(says('password', ' pass wörd '), null); assert.equal(says('token', 'to ken~42'), null);
    for (const t of [' token-42', 'token-42 ', 'tökentöken', 'token\t4242']) assert.ok(says('token', t), t);
  });
});

describe('custom domains', () => {
  test('a pasted URL becomes its host name, and an international one its punycode, as the API stores it', () => {
    assert.equal(normalizeHostname(' https://WWW.Example.com/path?q=1 '), 'www.example.com'); assert.equal(normalizeHostname('example.com.'), 'example.com');
    assert.equal(normalizeHostname('Bücher.de.'), 'xn--bcher-kva.de'); assert.equal(hostnameProblem('Bücher.de.'), null);
    assert.equal(hostnameProblem('www.example.com'), null); assert.equal(hostnameProblem('xn--bcher-kva.example.org'), null);
  });
  test('what is not a public domain is refused before it is sent', () => {
    for (const v of ['', 'localhost', 'example.com..', '-a.example.com', 'a_b.example.com', '*.example.com', 'example.com:8080', '10.0.0.1', '127.0x1', '0177.1', 'Bücher.de:8080', 'xn--a.com', `${'a'.repeat(64)}.com`]) assert.match(hostnameProblem(v) ?? '', /domain/, v);
    for (const v of ['app.localhost', 'nas.local', 'svc.internal', 'router.home.arpa', 'abc.onion', 'a.invalid', 'site.test', 'www.example']) assert.match(hostnameProblem(v) ?? '', /not a public domain/, v);
    assert.match(hostnameProblem('shop.platinum.dev')!, /a domain of this platform/);
    assert.equal(hostnameProblem('1.0.0.10.in-addr.arpa'), null, 'only home.arpa is reserved, as in the API');
    const long = (n: number) => { const l = 'a'.repeat(63); return `${l}.${l}.${l}.${'a'.repeat(n - 3 * 64 - 3)}.de`; };   // n characters
    assert.equal(long(236).length, 236); assert.equal(hostnameProblem(long(236)), null); assert.match(hostnameProblem(long(237))!, /236 characters/);
  });
  test('what serves, what needs its DNS put right, and the word for each', () => {
    const say = (status: AppCustomDomain['status'], failing_since: string | null = null) => { const d = { status, failing_since }; return [domainState(d).label, domainLive(d), domainNeedsDns(d)]; };
    assert.deepEqual([say('pending'), say('verified'), say('active'), say('suspended')], [['Pending', false, true], ['Verified', true, false], ['Active', true, false], ['Suspended', false, true]]);
    assert.deepEqual(say('verified', '2026-12-20T00:00:00Z'), ['DNS failing', true, true], 'it still serves');
  });
  test('the CNAME comes before the TXT', () => {
    const dns = { txt: { type: 'TXT' as const, host: '_platinum-verify.www.example.com', value: 'pt-verify=1' }, cname: { type: 'CNAME' as const, host: 'www.example.com', target: 'shop.apps.dev' }, is_apex: false, apex_note: null };
    assert.deepEqual(dnsRecords(dns), [{ type: 'CNAME', host: 'www.example.com', value: 'shop.apps.dev' }, { type: 'TXT', host: '_platinum-verify.www.example.com', value: 'pt-verify=1' }]);
    assert.deepEqual(dnsRecords(null), []);
  });
});

describe('time limits', () => {
  test('are whole minutes up to the most there is, empty for the usual one', () => {
    const [start, release] = TIME_LIMITS;
    for (const v of ['', '1', '15']) assert.equal(limitProblem(v, start), null);
    for (const v of ['0', '16', '2.5', '-5', '1e1', ' 5']) assert.ok(limitProblem(v, start), v);
    assert.equal(limitProblem('30', release), null); assert.match(limitProblem('31', release)!, /1 to 30, or nothing for 5/);
  });
  test('changing one alone deploys nothing, and only what changed is sent', () => {
    const app: App = { id: 'a', slug: 'a', state: 'running', port: 80, start_timeout_minutes: 10, release_timeout_minutes: null };
    const patch = (a: App, start: string) => settingsPatch(a, { ...draftOf(a), limits: { ...draftOf(a).limits, start_timeout_minutes: start } });
    assert.deepEqual([patch(app, '10'), patch(app, '5'), patch(app, '')], [{ body: {}, deploys: false }, { body: { start_timeout_minutes: 5 }, deploys: false }, { body: { start_timeout_minutes: null }, deploys: false }]);
    assert.deepEqual(patch({ ...app, start_timeout_minutes: undefined }, '5').body, {}, 'an API that does not know it');
  });
});
describe('start and release command', () => {
  test('plain words are sent as they are, anything a shell must read goes through sh, and both read back as typed', () => {
    for (const [line, cmd] of [['npm run migrate', ['npm', 'run', 'migrate']], ['./bin/release --to=v2', ['./bin/release', '--to=v2']], ['a && b', ['sh', '-c', 'a && b']], ['echo $HOME', ['sh', '-c', 'echo $HOME']],
      ['ENV=prod migrate', ['sh', '-c', 'ENV=prod migrate']], ['a\nb', ['sh', '-c', 'a\nb']], ["echo 'a  b'", ['sh', '-c', "echo 'a  b'"]]] as const) {
      assert.deepEqual(cmdWords(` ${line}\n`), cmd); assert.equal(cmdLine([...cmd]), line);
    }
    assert.equal(cmdWords('  '), null); assert.equal(cmdLine(null), '');
    assert.equal(cmdLine(['bash', '-c', "it's $1", '']), `bash -c 'it'\\''s $1' ''`);
  });
  test('a command is held to what the API takes: 4,096 characters an argument, and 16 KiB in all', () => {
    const says = (line: string) => cmdProblem('start', cmdWords(line)), x = (n: number) => 'x'.repeat(n);
    for (const line of ['', 'node server.js', x(4096), `${x(3000)} ${x(3000)}`, `a && ${x(4091)}`, [4096, 4096, 4096, 4096].map(x).join(' ')]) assert.equal(says(line), null);
    assert.match(says(`run ${x(4097)}`)!, /^Keep each word of the start command under 4,096/);
    assert.match(says(`a && ${x(4092)}`)!, /^Keep the start command under 4,096/);
    assert.match(says([4096, 4096, 4096, 4096, 1].map(x).join(' '))!, /^Keep the start command under 16 KiB/);
  });
  test('healthy on 401 and 403 is sent only while the app is asked over HTTP', () => {
    const app: App = { id: 'a', slug: 'a', state: 'running', port: 80, health_cmd: null, health_allow_auth: false }, ticked = { ...draftOf(app), allowAuth: true };
    assert.deepEqual(settingsPatch(app, ticked).body, { health_allow_auth: true });
    assert.deepEqual(settingsPatch(app, { ...ticked, health: 'pg_isready' }).body, { health_cmd: ['pg_isready'] });
  });
  test('changing it redeploys, clearing it sends null, and leaving it alone sends nothing', () => {
    const app: App = { id: 'a', slug: 'a', state: 'running', port: 80, release_cmd: ['bash', '-c', 'a b'], start_cmd: ['node', 'a b'] };
    assert.deepEqual(settingsPatch(app, draftOf(app)).body, {});
    for (const [field, of] of [['release_cmd', 'release'], ['start_cmd', 'start']] as const) {
      const patch = (a: App, line: string) => settingsPatch(a, { ...draftOf(a), [of]: line });
      assert.deepEqual(patch(app, 'npm run it'), { body: { [field]: ['npm', 'run', 'it'] }, deploys: true });
      assert.deepEqual(patch(app, '').body, { [field]: null });
      assert.deepEqual(patch({ ...app, [field]: undefined }, 'x').body, {}, 'an API that does not know it');
    }
  });
  test('its step is there when it ran or the app has one, and not otherwise', () => {
    const of = (release: Step['status'], status = 'live') => d({ status, steps: [{ name: 'build', status: 'done' }, { name: 'release', status: release }] });
    const names = (x: Deployment, has?: boolean) => stepsOf(x, has).map((s) => s.name);
    assert.ok(names(of('failed', 'failed')).includes('release')); assert.ok(names(of('skipped'), true).includes('release'));
    assert.ok(!names({ ...of('skipped'), source: { kind: 'static', bundle_s3_key: 'k' } }, true).includes('release'), 'a static site has nowhere to run one');
    assert.ok(!names(of('skipped')).includes('release')); assert.ok(!names(of('pending', 'queued')).includes('release')); assert.ok(!names(d({ status: 'live' }), true).includes('release'), 'an older API');
    assert.deepEqual(['[release] $ npm run fail', '[release] exited 0', '[release] exited 1'].map(lineTone), ['step', 'step', 'error']);
  });
});

describe('extra port', () => {
  const app: App = { id: 'a', slug: 'shop', state: 'running', port: 80, url: 'https://shop.apps.test/', ports: { admin: 9000 } };
  test('changing it redeploys, clearing it sends null, and leaving it alone sends nothing', () => {
    const patch = (a: App, name: string, port: string) => settingsPatch(a, { ...draftOf(a), extra: { name, port } });
    assert.deepEqual(draftOf(app).extra, { name: 'admin', port: '9000' });
    assert.deepEqual(settingsPatch(app, draftOf(app)).body, {});
    assert.deepEqual(patch(app, 'admin', '9001'), { body: { ports: { admin: 9001 } }, deploys: true });
    assert.deepEqual(patch({ ...app, ports: {} }, 'admin', '9000').body, { ports: { admin: 9000 } });
    assert.deepEqual(patch(app, '', '').body, { ports: null });
    assert.deepEqual(patch({ ...app, ports: undefined }, 'admin', '1').body, {}, 'an API that does not know it');
  });
  test('its name goes behind the app\'s own, and what the API refuses is said before it is sent', () => {
    assert.equal(portUrl(app, 'admin'), 'https://shop--admin.apps.test/'); assert.equal(portUrl(app, ''), ''); assert.equal(portUrl({ url: '' }, 'admin'), '');
    const problem = (name: string, port: string) => extraPortProblem({ name, port }, '80', 'shop');
    assert.equal(problem('', ''), null); assert.equal(problem('admin', '9000'), null); assert.equal(problem('a'.repeat(57), '9000'), null);
    for (const [name, port, why] of [['', '9000', /Name the extra port/], ['admin', '', /from 1 to 65535/], ['admin', '70000', /from 1 to 65535/], ['admin', '80', /80 is the main port/],
      ['a--b', '9000', /single hyphens/], ['a_b', '9000', /single hyphens/], ['a'.repeat(58), '9000', /at most 57 characters/]] as const) assert.match(problem(name, port)!, why);
  });
});

describe('volumes', () => {
  const id = (n: number) => `vol_01TEST0000000000000000000${n}`, [DATA, MODELS, OLD, GONE] = [1, 2, 3, 4].map(id);
  const vols: OrgVolume[] = [{ id: DATA, name: 'data', type: 'sharedfs' }, { id: MODELS, name: 'Models', type: 'block' }, { id: OLD, name: 'old' }];
  const row = (p: Partial<VolumeRow>): VolumeRow => ({ path: '/data', volume: DATA, subdir: '', readOnly: false, ...p });
  test('rows read back as the same map; read-only and a folder are sent only when set, a blank row not at all', () => {
    const map = { '/data': { volume: DATA }, '/models': { volume: MODELS, read_only: true, subdir: '/v2' } };
    assert.deepEqual(volumesValue(volumeRows(map)), map);
    assert.deepEqual(volumesValue([row({ path: '', volume: '' })]), {});
  });
  test('a folder is kept as typed, and one stored without its leading slash reads with it', () => {
    assert.deepEqual(volumesValue([row({ subdir: '/ ' })])['/data'], { volume: DATA, subdir: '/ ' });
    assert.equal(volumeRows({ '/w': { volume: DATA, subdir: 'public' } })[0].subdir, '/public');
    assert.equal(volumesProblem(volumeRows({ '/w': { volume: DATA, subdir: 'public' } }), vols), null);
  });
  test('a mount names its volume by id as the API stores it, or by name; the list is read either way', () => {
    assert.equal(volumeOf(vols, MODELS)?.name, 'Models'); assert.equal(volumeOf(vols, 'models')?.id, MODELS, 'a name in any case, as the API reads it'); assert.equal(volumeOf(vols, DATA.toLowerCase()), undefined, 'an id exactly'); assert.equal(volumeOf(vols, GONE), undefined);
    assert.ok(needsReadOnly(row({ volume: MODELS }), vols)); assert.ok(needsReadOnly(row({ volume: 'mODELS' }), vols));
  });
  test('writing needs a shared volume; a block one must be read-only, an unknown type is left to the API', () => {
    assert.ok(!needsReadOnly(row({ volume: MODELS, readOnly: true }), vols));
    assert.ok(!needsReadOnly(row({ volume: OLD }), vols)); assert.ok(!needsReadOnly(row({ volume: GONE }), vols));
    assert.match(volumesProblem([row({ volume: MODELS })], vols)!, /^Models is a block volume/);
    assert.match(errText({ body: { code: 'volume_not_shared', error: 'x' } }), /shared volume/);
  });
  test('a mount needs a volume and its own absolute folder', () => {
    assert.equal(volumesProblem([row({}), row({ path: '/cache', volume: MODELS, readOnly: true, subdir: '/v2' })], vols), null);
    assert.match(volumesProblem([row({ volume: '' })], vols)!, /Choose a volume/);
    for (const path of ['data', '/', '/a/../b']) assert.match(volumesProblem([row({ path })], vols)!, /folder like/, path);
    assert.match(volumesProblem([row({}), row({})], vols)!, /Two volumes/);
    assert.match(volumesProblem([row({ subdir: 'x' })], vols)!, /starts with \//);
  });
  test('saving a change of mounts sends the whole map', () => {
    const app: App = { id: 'a', slug: 'a', state: 'running', port: 80, volumes: { '/data': { volume: DATA } } };
    assert.deepEqual(settingsPatch(app, { ...draftOf(app), volumes: [] }).body, { volumes: {} });
    assert.deepEqual(settingsPatch(app, draftOf(app)).body, {});
    const two = { ...app, volumes: { '/data': { volume: DATA }, '/cache': { volume: OLD } } };
    assert.deepEqual(settingsPatch(two, { ...draftOf(two), volumes: volumeRows(two.volumes).reverse() }).body, {}, 'the same mounts in another order: no deploy, no new webhook secret');
  });
});

describe('sources', () => {
  test('what people paste becomes a repository URL', () => {
    for (const v of ['acme/web', 'github.com/acme/web', 'git@github.com:acme/web', 'https://github.com/acme/web']) { assert.equal(normalizeRepo(v), 'https://github.com/acme/web'); assert.ok(repoLooksValid(v)); }
    assert.ok(!repoLooksValid('https://github.com/acme'));
  });
  test('a name comes from the source and always passes its own check', () => {
    assert.equal(slugFrom('https://github.com/acme/My_App.git'), 'my-app'); assert.equal(slugFrom('ghcr.io/acme/api:2.1@sha256:ab'), 'api');
    assert.equal(slugProblem(slugFrom(`x/${'a'.repeat(SLUG_MAX - 1)}-b`)), null); assert.ok(slugProblem('a-')); assert.ok(slugProblem('a'.repeat(SLUG_MAX + 1)));
  });
  test('floating images are refused, a registry port is not a tag', () => {
    assert.equal(imageProblem('nginx:1.27'), null); assert.equal(imageProblem('r.io:5000/a@sha256:ab'), null);
    assert.ok(imageProblem('nginx:latest')); assert.ok(imageProblem('localhost:5000/app'));
  });
  test('commits link only where the layout is known', () => {
    assert.equal(commitUrl({ kind: 'git', repo: 'https://github.com/acme/web.git' }, 'abc'), 'https://github.com/acme/web/commit/abc'); assert.equal(commitUrl({ kind: 'git', repo: 'https://git.acme.dev/a/b' }, 'abc'), null);
  });
});

test('log text: colours go, a redrawn progress line keeps its last frame, tones find errors', () => {
  assert.deepEqual(logLines('\x1b[31mred\x1b[0m\r\n10%\r55%\r100%\nend\n'), ['red', '100%', 'end']);
  assert.equal(lineTone('npm ERR! fatal: no'), 'error'); assert.equal(lineTone('0 errors'), undefined); assert.equal(lineTone('==> Starting'), 'step');
});
test('samples read ISO, seconds and milliseconds, in order', () => {
  assert.deepEqual(metricPoints({ points: [{ t: 1_800_000_060, cpu_pct: 2, mem_mb: null }, { t: 1_800_000_000_000, cpu_pct: '1' }] }), [{ t: 1_800_000_000_000, cpu: 1, mem: null }, { t: 1_800_000_060_000, cpu: 2, mem: null }]);
  assert.deepEqual(metricPoints({ points: [{ t: 1_800_000_000, cpu_pct: 1, mem_mb: 900, mem_limit_mb: 3072, vms: 3 }, { t: 1_800_000_060, cpu_pct: 1, mem_mb: null, mem_limit_mb: null, vms: 1 }] }),
    [{ t: 1_800_000_000_000, cpu: 1, mem: 900, limit: 3072, vms: 3 }, { t: 1_800_000_060_000, cpu: 1, mem: null, vms: 1 }]);
  assert.deepEqual(metricPoints(null), []);
});
test('a refusal reads as a sentence', () => {
  assert.match(errText({ body: { code: 'slug_taken', error: "slug 'x'" } }), /taken/); assert.equal(errText({ body: { issues: [{ path: ['port'], message: 'Too big' }] } }), 'port: Too big');
});

describe('the dev tools mock', () => {
  const get = (p: string) => mockApps(p.split('?')[0], new URL('http://x' + p), null, 25);
  test('a deploy plays forward and its log only grows, read by cursor', () => {
    const real = Date.now; let now = real(); Date.now = () => now;
    try {
    const r = mockAppsWrite('POST', '/v1/apps', { slug: 'clock', source: { kind: 'image', image: 'a/b:1' }, port: 80 }) as MockReply;
    const url = `/v1/apps/${r.body.id}/deployments/${r.body.deployment.id}`, seen: string[] = [];
    let cursor = 0, text = '';
    for (let i = 0; i < 60; i++) {
      const s = get(url).status; if (seen.at(-1) !== s) seen.push(s);
      const l = get(`${url}/logs?cursor=${cursor}`); text += l.text; assert.ok(l.cursor >= cursor); cursor = l.cursor;
      if (l.done) break;
      now += 1000;
    }
    assert.deepEqual(seen, ['queued', 'building', 'booting', 'checking', 'live']);
    assert.equal(text, get(url).build_logs); assert.match(text, /Live at/);
    } finally { Date.now = real; }
  });
  test('who can open it follows the API: a secret once, none kept for public, no release', () => {
    const id = get('/v1/apps').find((a: any) => a.access_mode === 'password').id, patch = (body: any) => mockAppsWrite('PATCH', `/v1/apps/${id}`, body);
    const open = patch({ access_mode: 'public' });
    assert.deepEqual([open.access_mode, open.has_access_secret, open.redeploy_queued], ['public', false, false]);
    assert.equal(patch({ access_mode: 'token' }).body.code, 'access_secret_required');
    assert.equal(patch({ access_mode: 'token', access_secret: 'long-enough' }).has_access_secret, true);
    const none = patch({ access_mode: 'none' });
    assert.deepEqual([none.access_mode, none.has_access_secret, none.url], ['none', false, '']);
  });
  test('a rollback brings back how its release is asked whether it is well, and how long it may take', () => {
    const real = Date.now; let now = real(); Date.now = () => now;
    try {
      const limits = { start_timeout_minutes: 10, release_timeout_minutes: 20 };
      const { id } = (mockAppsWrite('POST', '/v1/apps', { slug: 'asked', source: { kind: 'image', image: 'a/b:1' }, port: 80, health_path: '/up', ...limits }) as MockReply).body, path = `/v1/apps/${id}`;
      const asked = () => { const a = get(path); return [a.healthPath, a.health_cmd, a.health_allow_auth, a.start_timeout_minutes, a.release_timeout_minutes]; };
      assert.deepEqual(asked(), ['/up', null, false, 10, 20]);
      now += 600_000; get(path);
      assert.equal(mockAppsWrite('PATCH', path, { start_timeout_minutes: 12 }).redeploy_queued, false);
      mockAppsWrite('PATCH', path, { health_cmd: ['ready'], health_path: null, health_allow_auth: true, release_timeout_minutes: null });
      now += 600_000; assert.deepEqual(asked(), [null, ['ready'], true, 12, null]);
      mockAppsWrite('POST', `${path}/rollback`, { to_release: 1 });
      assert.deepEqual(asked(), ['/up', null, false, 10, 20]);
    } finally { Date.now = real; }
  });
  test('a release command runs before the start, stops a deploy that it fails, and a cancel says it may have run', () => {
    const real = Date.now; let now = real(); Date.now = () => now;
    try {
      const a = get('/v1/apps').find((x: any) => x.slug === 'orders-api'), path = `/v1/apps/${a.id}`;
      const failed = get(path).deployments[0];
      assert.deepEqual([failed.status, failed.error.code, failed.steps.map((s: any) => s.status).join()], ['failed', 'release_failed', 'done,failed,skipped,skipped,skipped']);
      assert.match(get(`${path}/deployments/${failed.id}`).build_logs, /\[release\] exited 1/);
      const d = mockAppsWrite('POST', `${path}/deploy`, {}).body.deployment, seen = () => get(`${path}/deployments/${d.id}`);
      while (seen().steps[1].status !== 'running') now += 1000;
      assert.equal(seen().status, 'booting');
      assert.equal(mockAppsWrite('POST', `${path}/deployments/${d.id}/cancel`, null).body.release_cmd_may_have_run, true);
      assert.match(seen().error.message, /may have run/);
      assert.equal(mockAppsWrite('POST', `${path}/stop`, null).release_cmd_may_have_run, undefined, 'nothing was running');
    } finally { Date.now = real; }
  });
  test('it refuses to answer in a production build, and the bundle has no other way in', () => {
    const src = readFileSync(resolve(import.meta.dirname, '../app/dashboard/devtools-apps.ts'), 'utf8');
    assert.ok(src.includes("const PROD = process.env.NODE_ENV === 'production';")); assert.equal(src.match(/if \(PROD\) return undefined;/g)?.length, 2);
    const tools = readFileSync(resolve(import.meta.dirname, '../app/dashboard/devtools.tsx'), 'utf8');
    assert.ok(tools.includes("export const DEVTOOLS_ON = process.env.NODE_ENV === 'development';")); assert.ok(tools.includes('if (!DEVTOOLS_ON || installed || !isLocal()) return;'));
  });
});

test('an image with a login: what is saved, kept, changed and removed, and what is asked for', () => {
  const image = 'r.example.com/acme/web:1', blank = { ...formOf(), kind: 'image' as const, image }, kept = formOf({ kind: 'image', image, username: 'robot', has_token: true });
  assert.deepEqual([kept.user, kept.password, kept.stored], ['robot', '', { user: 'robot', image }]);
  assert.deepEqual(sourceOf(blank), { kind: 'image', image });
  for (const [form, source, problem] of [
    [{ ...blank, user: ' robot ', password: ' p ' }, { kind: 'image', image, username: 'robot', token: ' p ' }, null],
    [kept, { kind: 'image', image, username: 'robot' }, null],
    [{ ...kept, password: 'new' }, { kind: 'image', image, username: 'robot', token: 'new' }, null],
    // A login is removed from the image the app has by then; one that is changed with it is named.
    [{ ...kept, user: '' }, { kind: 'image', token: null }, null],
    [{ ...kept, user: '', image: 'nginx:1.27' }, { kind: 'image', image: 'nginx:1.27', token: null }, null],
    // Kept for another tag, asked for again for another repository.
    [{ ...kept, image: 'r.example.com/acme/web:2' }, { kind: 'image', image: 'r.example.com/acme/web:2', username: 'robot' }, null],
    [{ ...kept, image: 'r.example.com/acme/api:1' }, { kind: 'image', image: 'r.example.com/acme/api:1', username: 'robot' }, 'Enter the password or access token.'],
    [{ ...kept, image: 'r.example.com/acme/api:1', password: 'p' }, { kind: 'image', image: 'r.example.com/acme/api:1', username: 'robot', token: 'p' }, null],
    [{ ...kept, user: 'eve' }, { kind: 'image', image, username: 'eve' }, 'Enter the password or access token.'],
    [{ ...blank, password: 'p' }, { kind: 'image', image }, 'Enter the user name.'],
    [{ ...blank, user: 'a:b', password: 'p' }, { kind: 'image', image, username: 'a:b', token: 'p' }, 'A user name has no colon.'],
  ] as const) assert.deepEqual([sourceOf(form), sourceProblem(form)], [source, problem]);
  // No release has the login, so with the same image nothing is deployed for it.
  const app = (source: any) => ({ id: 'app_1', slug: 'shop', state: 'running', port: 80, url: '', source } as App);
  const open = app({ kind: 'image', image }), locked = app({ kind: 'image', image, username: 'robot', has_token: true });
  for (const [a, edit, more, deploys] of [
    [open, { user: 'robot', password: 'p' }, {}, false], [locked, { password: 'new' }, {}, false], [locked, { user: '' }, {}, false], [locked, { user: '' }, { name: 'Shop' }, false],
    [locked, { user: '', image: 'nginx:1.27' }, {}, true], [locked, { password: 'new', image: 'r.example.com/acme/web:2' }, {}, true], [locked, { password: 'new' }, { start: 'node a.js' }, true],
  ] as const) {
    const d = draftOf({ ...a, start_cmd: null }), patch = settingsPatch({ ...a, start_cmd: null }, { ...d, ...more, source: { ...d.source, ...edit } });
    assert.deepEqual([!!patch.body.source, patch.deploys], [true, deploys], JSON.stringify([edit, more]));
  }
  for (const one of ['web:1', 'docker.io/library/web:2', 'index.docker.io/web@sha256:ab']) assert.equal(imageRepository(one), 'docker.io/library/web');
  assert.equal(imageRepository('R.example.com:5000/acme/web'), 'r.example.com:5000/acme/web');
  // A token typed for a repository is not sent to a registry, nor the other way round.
  assert.doesNotMatch(JSON.stringify([sourceOf({ ...blank, token: 'of-the-repository' }), sourceOf({ ...formOf(), repo: 'https://github.com/a/b', user: 'u', password: 'of-the-registry' })]), /of-the-/);
});
