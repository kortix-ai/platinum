// The New browser panel (app/dashboard/NewBrowserPanel.tsx) and its body builder
// (app/dashboard/browser-create.ts): every POST /v1/browsers option, alone and together, the
// checks that refuse a form before the API would, the cost line, and the controls the API gates.
// The panel's code (Connect) is test/browser-connect.test.ts; its globe, test/browser-globe.test.ts.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  API_CREATE_FIELDS, API_ONLY_CREATE_FIELDS, DEFAULT_FORM, EXPIRY_SWEEP_MINUTES, FINGERPRINT_DEFAULT_COUNTRY, IDLE_MAX, MAX_DURATION_MAX, MAX_EXTENSIONS, PLATFORMS,
  PROXY_COUNTRIES, PROXY_STATES, START_URL_MAX, SUPPORTED_COUNTRIES, TIMEOUT_PRESETS, VIEWPORT_LIMITS, apiHas, buildCreateBody, costLine, countriesByName, countryLabel,
  countryName, durationLabel, fieldCount, flagOf, money, noLocaleNote, regionChoices, residentialCostLine, residentialNote,
  runCost, startSeconds, timeoutMinutes, type CreateForm,
} from '../app/dashboard/browser-create';
import { snippet } from '../app/dashboard/browser-connect';

const read = (rel: string) => readFileSync(new URL(rel, import.meta.url), 'utf8');
/** The whole body the form posts. The org may target (me.features.residentialTargetingEnabled) unless a test says otherwise. */
const full = (form: Partial<CreateForm>, targeting = true) => {
  const out = buildCreateBody(form, { targeting });
  assert.equal(out.error, undefined, `unexpected refusal: ${out.error}`);
  return out.body!;
};
// Every create carries the timeout (max_duration_minutes, 15 unless set). body() checks it is there and
// leaves it out, so each test below reads as the options it sets.
const body = (form: Partial<CreateForm>, targeting = true) => {
  const { max_duration_minutes, ...rest } = full(form, targeting);
  assert.equal(max_duration_minutes, timeoutMinutes(form) ?? 15);
  return rest;
};
const refused = (form: Partial<CreateForm>, field: keyof CreateForm, says: RegExp, row?: number) => {
  const out = buildCreateBody(form, { targeting: true });
  assert.equal(out.body, undefined, `expected a refusal for ${JSON.stringify(form)}`);
  assert.equal(out.field, field);
  assert.match(out.error!, says);
  assert.equal(out.row, row);
};

// Every option set, the way a user who opened every section would leave the panel.
const FULL: Partial<CreateForm> = {
  name: 'checkout-bot', profileId: 'bpf_01', display: 'headful', startUrl: ' https://example.com/login?next=%2Fcart ',
  network: 'custom', proxyServer: 'socks5://proxy.example.com:1080', proxyUsername: 'me', proxyPassword: 's3cret', proxyCountry: 'de',
  identity: 'custom', fpCountry: 'DE', fpTimezone: 'Europe/Berlin', fpLocale: 'de-DE', fpPlatform: 'windows',
  region: 'eu-west', idle: '15', webBotAuth: true, record: true, extensions: ['bex_01KZ00000000000000000000AA'],
  timeout: 'custom', timeoutCustom: '90', onExpire: 'delete', cdpRestricted: true, consoleEvents: true,
  metadata: [{ key: 'user.id', value: 'u_1' }, { key: '', value: '  ' }, { key: 'tier', value: 'pro' }],
};
// The same with a headless display and a viewport, which a headful browser cannot take.
const FULL_HEADLESS: Partial<CreateForm> = { ...FULL, display: 'headless', viewportWidth: '1280', viewportHeight: '720' };

test('a form left at its defaults asks only for the 15-minute timeout', () => {
  assert.deepEqual(full({}), { max_duration_minutes: 15 });
  assert.deepEqual(full({ ...DEFAULT_FORM }), { max_duration_minutes: 15 });
  assert.deepEqual(body({}), {});
  // Blank text and whitespace are "not set".
  assert.deepEqual(body({ name: '   ', profileId: '', region: ' ', metadata: [{ key: ' ', value: '' }] }), {});
  // The default form is frozen, its metadata rows too: a panel that edits it in place edits a copy.
  assert.ok(Object.isFrozen(DEFAULT_FORM) && Object.isFrozen(DEFAULT_FORM.metadata));
});

test('each option alone sets exactly its field', () => {
  assert.deepEqual(body({ name: '  checkout-bot ' }), { name: 'checkout-bot' });
  assert.deepEqual(body({ profileId: 'bpf_01JABC' }), { profile_id: 'bpf_01JABC' });
  assert.deepEqual(body({ display: 'headful' }), { headful: true });
  assert.deepEqual(body({ display: 'headless' }), {});
  assert.deepEqual(body({ startUrl: ' https://example.com/login ' }), { start_url: 'https://example.com/login' });
  assert.deepEqual(body({ startUrl: 'HTTP://intranet.example:8080/a?b=c#d' }), { start_url: 'HTTP://intranet.example:8080/a?b=c#d' });
  assert.deepEqual(body({ startUrl: '   ' }), {});
  assert.deepEqual(body({ network: 'managed' }), { proxy: { type: 'managed' } });
  assert.deepEqual(body({ network: 'managed', managedCountry: 'us' }), { proxy: { type: 'managed', country: 'US' } });
  // An exit country the identity has no table for is still an exit country (proxy.ts takes every ISO code).
  assert.deepEqual(body({ network: 'managed', managedCountry: 'MC' }), { proxy: { type: 'managed', country: 'MC' } });
  assert.deepEqual(body({ network: 'custom', proxyServer: 'http://proxy.example.com:8080' }),
    { proxy: { type: 'custom', server: 'http://proxy.example.com:8080' } });
  assert.deepEqual(body({ identity: 'off' }), { fingerprint: false });
  assert.deepEqual(body({ identity: 'custom', fpCountry: 'de' }), { fingerprint: { country: 'DE' } });
  assert.deepEqual(body({ identity: 'custom', fpTimezone: 'Asia/Tokyo' }), { fingerprint: { timezone: 'Asia/Tokyo' } });
  assert.deepEqual(body({ identity: 'custom', fpLocale: 'ja-JP' }), { fingerprint: { locale: 'ja-JP' } });
  assert.deepEqual(body({ identity: 'custom', fpPlatform: 'mac' }), { fingerprint: { platform: 'mac' } });
  assert.deepEqual(body({ region: 'eu-west' }), { region: 'eu-west' });
  assert.deepEqual(body({ idle: '5' }), { idle_timeout_minutes: 5 });
  assert.deepEqual(body({ idle: '15' }), { idle_timeout_minutes: 15 });
  assert.deepEqual(body({ idle: '60' }), { idle_timeout_minutes: 60 });
  assert.deepEqual(body({ solveCaptchas: true }), { solve_captchas: true });
  assert.deepEqual(body({ captchaAuto: true }), { captcha: { solve: 'auto' } });
  refused({ captchaAuto: true, webBotAuth: true }, 'captchaAuto', /not with request signing/);
  assert.deepEqual(body({ idle: 'custom', idleCustom: '120' }), { idle_timeout_minutes: 120 });
  assert.deepEqual(body({ idle: 'custom', idleCustom: String(IDLE_MAX) }), { idle_timeout_minutes: IDLE_MAX });
  assert.deepEqual(body({ webBotAuth: true }), { web_bot_auth: true });
  for (const m of TIMEOUT_PRESETS) assert.deepEqual(full({ timeout: m }), { max_duration_minutes: Number(m) });
  assert.deepEqual(full({ timeout: 'custom', timeoutCustom: '1' }), { max_duration_minutes: 1 });
  assert.deepEqual(full({ timeout: 'custom', timeoutCustom: ` ${MAX_DURATION_MAX} ` }), { max_duration_minutes: MAX_DURATION_MAX });
  assert.deepEqual(body({ onExpire: 'delete' }), { on_expire: 'delete' });
  assert.deepEqual(body({ cdpRestricted: true }), { cdp_access: 'restricted' });
  assert.deepEqual(body({ consoleEvents: true }), { console_events: true });
  assert.deepEqual(body({ metadata: [{ key: ' user.id ', value: ' u 1 ' }] }), { metadata: { 'user.id': ' u 1 ' } });
  // A key that names Object.prototype's accessor is a tag like any other.
  assert.equal(JSON.stringify(body({ metadata: [{ key: '__proto__', value: 'x' }] })), '{"metadata":{"__proto__":"x"}}');
  assert.equal(Object.getPrototypeOf(body({ metadata: [{ key: '__proto__', value: 'x' }] }).metadata), Object.prototype);
  assert.deepEqual(body({ profileId: 'bpf_01', persist: true }), { profile_id: 'bpf_01', persist: true });
  assert.deepEqual(body({ record: true }), { record: true });
  assert.deepEqual(body({ viewportWidth: ' 1280 ', viewportHeight: '720' }), { viewport: { width: 1280, height: 720 } });
  const L = VIEWPORT_LIMITS;
  assert.deepEqual(body({ viewportWidth: String(L.minWidth), viewportHeight: String(L.minHeight) }), { viewport: { width: L.minWidth, height: L.minHeight } });
  assert.deepEqual(body({ viewportWidth: String(L.maxWidth), viewportHeight: String(L.maxHeight) }), { viewport: { width: L.maxWidth, height: L.maxHeight } });
});

test('a choice equal to the API default is left out', () => {
  // linux is the default platform, 0 minutes the default idle timeout, {} the automatic fingerprint.
  assert.deepEqual(body({ identity: 'custom', fpPlatform: 'linux' }), {});
  assert.deepEqual(body({ identity: 'custom' }), {});
  assert.deepEqual(body({ idle: 'custom', idleCustom: '0' }), {});
  assert.deepEqual(body({ idle: 'never', idleCustom: 'garbage' }), {});
  assert.deepEqual(body({ webBotAuth: false }), {});
  // pause is what the API does at the timeout when told nothing; restricted CDP is off by default.
  assert.deepEqual(body({ onExpire: 'pause', cdpRestricted: false, persist: false }), {});
  assert.deepEqual(body({ record: false }), {});
  assert.deepEqual(body({ viewportWidth: ' ', viewportHeight: '' }), {});
});

test('fields of a mode the user did not pick are ignored', () => {
  const leftovers = { proxyServer: 'nonsense', proxyPassword: 'x', managedCountry: 'USA', fpCountry: 'XX', fpTimezone: 'Mars/Base', timeoutCustom: 'abc', idleCustom: '-1' };
  assert.deepEqual(body({ ...leftovers, network: 'direct', identity: 'auto' }), {});
  assert.deepEqual(body({ ...leftovers, network: 'direct', identity: 'off' }), { fingerprint: false });
  // A viewport typed before switching to headful is not sent: the API refuses one with headful.
  assert.deepEqual(body({ viewportWidth: '1280', viewportHeight: '720', display: 'headful' }), { headful: true });
  assert.deepEqual(body({ viewportWidth: 'x', display: 'headful' }), { headful: true });
});

test('managed proxy with the automatic fingerprint: the fingerprint is left to follow the proxy', () => {
  assert.deepEqual(body({ network: 'managed', managedCountry: 'US', identity: 'auto' }), { proxy: { type: 'managed', country: 'US' } });
});

test('your own proxy with credentials and a country', () => {
  assert.deepEqual(body({
    network: 'custom', proxyServer: ' socks5://proxy.example.com:1080 ', proxyUsername: ' me ', proxyPassword: ' pass word ', proxyCountry: 'de',
  }), { proxy: { type: 'custom', server: 'socks5://proxy.example.com:1080', username: 'me', password: ' pass word ', country: 'DE' } });
  // A username alone is allowed; the password is never trimmed.
  assert.deepEqual(body({ network: 'custom', proxyServer: 'https://[2001:db8::1]:443', proxyUsername: 'u' }),
    { proxy: { type: 'custom', server: 'https://[2001:db8::1]:443', username: 'u' } });
  assert.deepEqual(body({ network: 'custom', proxyServer: 'http://10.0.0.1:3128/' }),
    { proxy: { type: 'custom', server: 'http://10.0.0.1:3128/' } });
});

test('fingerprint off with a proxy and the rest: every option at once', () => {
  assert.deepEqual(body({ network: 'custom', proxyServer: 'http://p.example:8080', identity: 'off', display: 'headful' }),
    { proxy: { type: 'custom', server: 'http://p.example:8080' }, fingerprint: false, headful: true });
  const all = full(FULL);
  assert.deepEqual(all, {
    name: 'checkout-bot', profile_id: 'bpf_01', headful: true, start_url: 'https://example.com/login?next=%2Fcart',
    proxy: { type: 'custom', server: 'socks5://proxy.example.com:1080', username: 'me', password: 's3cret', country: 'DE' },
    fingerprint: { country: 'DE', timezone: 'Europe/Berlin', locale: 'de-DE', platform: 'windows' },
    region: 'eu-west', idle_timeout_minutes: 15, max_duration_minutes: 90, on_expire: 'delete', cdp_access: 'restricted',
    console_events: true, metadata: { 'user.id': 'u_1', tier: 'pro' }, web_bot_auth: true, record: true, extensions: ['bex_01KZ00000000000000000000AA'],
  });
  assert.equal(fieldCount(all), 16);
  const { headful: _, ...headless } = all;
  assert.deepEqual(full(FULL_HEADLESS), { ...headless, viewport: { width: 1280, height: 720 } });
});

test('the checks refuse what the API would, and name the field', () => {
  refused({ name: 'x'.repeat(65) }, 'name', /at most 64/);
  // CreateBody start_url: an http(s) URL of at most START_URL_MAX characters (startUrl.ts).
  for (const bad of ['example.com/login', 'ftp://example.com/', 'javascript:alert(1)', 'file:///etc/passwd', 'https://', 'http://exa mple.com/']) {
    refused({ startUrl: bad }, 'startUrl', /http or https address/);
  }
  refused({ startUrl: `https://example.com/${'a'.repeat(START_URL_MAX)}` }, 'startUrl', new RegExp(`at most ${START_URL_MAX} characters`));
  assert.equal(body({ startUrl: `https://example.com/${'a'.repeat(START_URL_MAX - 20)}` }).start_url!.length, START_URL_MAX);
  refused({ solveCaptchas: true, webBotAuth: true }, 'solveCaptchas', /request signing/);
  refused({ solveCaptchas: true, identity: 'off' }, 'solveCaptchas', /identity on/);
  refused({ network: 'managed', managedCountry: 'USA' }, 'managedCountry', /2-letter/);
  refused({ network: 'managed', managedCountry: 'U1' }, 'managedCountry', /2-letter/);
  refused({ network: 'managed', managedCountry: 'uk' }, 'managedCountry', new RegExp(`UK is not one of the ${PROXY_COUNTRIES.length} countries`));
  refused({ network: 'managed', managedCountry: 'ZZ' }, 'managedCountry', /ZZ is not one of the 249 countries/);
  refused({ network: 'custom' }, 'proxyServer', /scheme:\/\/host:port/);
  refused({ network: 'custom', proxyServer: 'ftp://proxy.example.com:21' }, 'proxyServer', /http, https or socks5/);
  refused({ network: 'custom', proxyServer: 'socks4://proxy.example.com:1080' }, 'proxyServer', /http, https or socks5/);
  refused({ network: 'custom', proxyServer: 'proxy.example.com:8080' }, 'proxyServer', /scheme:\/\/host:port/);
  refused({ network: 'custom', proxyServer: 'http://proxy.example.com' }, 'proxyServer', /scheme:\/\/host:port/);
  refused({ network: 'custom', proxyServer: 'http://proxy.example.com:8080/path' }, 'proxyServer', /scheme:\/\/host:port/);
  refused({ network: 'custom', proxyServer: 'http://proxy.example.com:70000' }, 'proxyServer', /1 to 65535/);
  refused({ network: 'custom', proxyServer: 'http://proxy.example.com:0' }, 'proxyServer', /1 to 65535/);
  refused({ network: 'custom', proxyServer: 'http://me:pw@proxy.example.com:8080' }, 'proxyServer', /their own fields/);
  refused({ network: 'custom', proxyServer: 'http://p.example:8080', proxyPassword: 'pw' }, 'proxyUsername', /needs a username/);
  refused({ network: 'custom', proxyServer: 'http://p.example:8080', proxyUsername: 'é'.repeat(128) }, 'proxyUsername', /255 bytes/);
  refused({ network: 'custom', proxyServer: 'http://p.example:8080', proxyUsername: 'u', proxyPassword: 'a\nb' }, 'proxyPassword', /control/);
  refused({ network: 'custom', proxyServer: 'http://p.example:8080', proxyCountry: 'Germany' }, 'proxyCountry', /2-letter/);
  refused({ identity: 'custom', fpCountry: 'XX' }, 'fpCountry', new RegExp(`XX is not one of the ${SUPPORTED_COUNTRIES.length} countries`));
  refused({ identity: 'custom', fpTimezone: 'Mars/Olympus_Mons' }, 'fpTimezone', /IANA/);
  refused({ identity: 'custom', fpTimezone: 'Europe/Berlin; rm -rf' }, 'fpTimezone', /IANA/);
  refused({ identity: 'custom', fpLocale: 'DE' }, 'fpLocale', /BCP 47/);
  refused({ identity: 'custom', fpLocale: 'english' }, 'fpLocale', /BCP 47/);
  refused({ identity: 'custom', fpPlatform: 'beos' as never }, 'fpPlatform', /linux, windows, mac/);
  refused({ region: 'r'.repeat(65) }, 'region', /region/);
  // The API's VIEWPORT_LIMITS, whole pixels, and both sides.
  refused({ viewportWidth: '390', viewportHeight: '844' }, 'viewportWidth', /Viewport width: whole pixels from 500 to 1920/);
  refused({ viewportWidth: '1921', viewportHeight: '720' }, 'viewportWidth', /from 500 to 1920/);
  refused({ viewportWidth: '1280.5', viewportHeight: '720' }, 'viewportWidth', /whole pixels/);
  refused({ viewportWidth: '-1280', viewportHeight: '720' }, 'viewportWidth', /whole pixels/);
  refused({ viewportWidth: '1280', viewportHeight: '4000' }, 'viewportHeight', /Viewport height: whole pixels from 300 to 1080/);
  refused({ viewportWidth: '1280', viewportHeight: '299' }, 'viewportHeight', /from 300 to 1080/);
  refused({ viewportWidth: '1280' }, 'viewportHeight', /Viewport height/);
  refused({ viewportHeight: '720' }, 'viewportWidth', /Viewport width/);
  for (const bad of ['', ' ', '-1', '1.5', 'abc', String(IDLE_MAX + 1)]) {
    refused({ idle: 'custom', idleCustom: bad }, 'idleCustom', /whole minutes from 0 to 43200/);
  }
  for (const bad of ['', '0', '-5', '2.5', 'ten', String(MAX_DURATION_MAX + 1)]) {
    refused({ timeout: 'custom', timeoutCustom: bad }, 'timeoutCustom', /whole minutes from 1 to 10080/);
  }
  refused({ persist: true }, 'persist', /pick a profile/);
  refused({ metadata: [{ key: 'ok', value: 'v' }, { key: 'bad key', value: 'v' }] }, 'metadata', /a key is 1 to 64/, 1);
  refused({ metadata: [{ key: 'k'.repeat(65), value: 'v' }] }, 'metadata', /a key is 1 to 64/, 0);
  refused({ metadata: [{ key: '', value: 'orphan value' }] }, 'metadata', /a key is/, 0);
  refused({ metadata: [{ key: 'k', value: '' }] }, 'metadata', /a value is 1 to 512/, 0);
  refused({ metadata: [{ key: 'k', value: 'x'.repeat(513) }] }, 'metadata', /a value is 1 to 512/, 0);
  refused({ metadata: [{ key: 'k', value: 'a' }, { key: ' k ', value: 'b' }] }, 'metadata', /k is set twice/, 1);
  refused({ metadata: Array.from({ length: 51 }, (_, i) => ({ key: `k${i}`, value: 'v' })) }, 'metadata', /at most 50 keys/);
  refused({ metadata: Array.from({ length: 40 }, (_, i) => ({ key: `k${i}`, value: 'v'.repeat(500) })) }, 'metadata', /16 KiB/);
});

// Fields an open PR adds to the API, which the panel offers only once API_CREATE_FIELDS has them (the
// commit's own CreateBody): solve_captchas (#3996) and persist (#3994). Each maps to these form fields.
const GATED: Record<string, Partial<CreateForm>> = {
  solve_captchas: { solveCaptchas: true },
  captcha: { captchaAuto: true },
  persist: { profileId: 'bpf_01', persist: true },
  credentials: { credentials: 'shop' },
};

test('saved logins: names, deduplicated; refused on a headful browser and behind your own proxy, as the API refuses them', () => {
  assert.deepEqual(body({ credentials: ' shop, mail  shop ' }), { credentials: ['shop', 'mail'] });
  assert.deepEqual(body({ credentials: 'shop', network: 'managed' }), { credentials: ['shop'], proxy: { type: 'managed' } });
  refused({ credentials: 'shop', display: 'headful' }, 'credentials', /not on a headful/);
  refused({ credentials: 'shop', network: 'custom', proxyServer: 'http://p.example.com:8080' }, 'credentials', /own proxy/);
  refused({ credentials: 'shop/../x' }, 'credentials', /letters, digits/);
  refused({ credentials: Array.from({ length: 21 }, (_, i) => `c${i}`).join(',') }, 'credentials', /at most 20/);
});

// The copies of the API's lists and limits must agree with apps/api. The panel never offers what the
// API refuses (a field, platform or country it does not have), and every create field the API has is
// in the panel. API_CREATE_FIELDS is exactly CreateBody's keys, so a PR that adds a field adds it there
// too, and the panel's control for it appears. The panel offers exactly the API's countries.
test('the panel follows the API contract on main', () => {
  const fp = read('../../api/src/browsers/fingerprint.ts');
  const platforms = /export const PLATFORMS: readonly Platform\[\] = \[([^\]]*)\]/.exec(fp)![1];
  assert.deepEqual([...PLATFORMS], [...platforms.matchAll(/'(\w+)'/g)].map((m) => m[1]));
  const table = fp.slice(fp.indexOf('const COUNTRIES: Record<string, Locale> = {'), fp.indexOf('export const SUPPORTED_COUNTRIES'));
  const apiCountries = new Set([...table.matchAll(/^\s{2}([A-Z]{2}): \{/gm)].map((m) => m[1]));
  assert.deepEqual([...SUPPORTED_COUNTRIES].filter((c) => !apiCountries.has(c)), [], 'every panel country is one the API supports');
  assert.deepEqual([...apiCountries].filter((c) => !(SUPPORTED_COUNTRIES as readonly string[]).includes(c)), [], 'every API country is offered by the panel');

  const api = read('../../api/src/api/browsers.ts');
  // CreateBody is `z.object({...}).strict()`, or built from one as `CreateFields.extend({...})`:
  // its keys are then the base object's plus the ones the extend adds.
  const objectSrc = (name: string) => {
    const i = api.indexOf(`const ${name} = z.object({`);
    return i < 0 ? '' : api.slice(i, api.indexOf('}).strict();', i));
  };
  const ext = /const CreateBody = (\w+)\.extend\(\{/.exec(api);
  const create = objectSrc(ext ? ext[1] : 'CreateBody');
  assert.ok(create, 'CreateBody, or the object it extends, is found in api/browsers.ts');
  let extKeys: string[] = [];
  if (ext) {
    const open = ext.index + ext[0].length - 1;
    let depth = 0, end = open;
    for (let i = open; i < api.length; i++) {
      if (api[i] === '{') depth++;
      else if (api[i] === '}' && --depth === 0) { end = i; break; }
    }
    let inner = api.slice(open + 1, end), prev = '';
    while (inner !== prev) { prev = inner; inner = inner.replace(/\([^()]*\)|\{[^{}]*\}|\[[^[\]]*\]/g, ''); }
    extKeys = [...inner.matchAll(/(\w+)\s*:/g)].map((m) => m[1]);
  }
  const createKeys = [...new Set([...create.matchAll(/^\s{2}(\w+): /gm)].map((m) => m[1]).concat(extKeys))].sort();
  assert.deepEqual([...API_CREATE_FIELDS].sort(), createKeys, 'API_CREATE_FIELDS is exactly the API\'s CreateBody');
  const gated = Object.entries(GATED).filter(([k]) => apiHas(k)).flatMap(([, form]) => Object.keys(full(form)));
  // Headful and a viewport exclude each other, so the panel's fields are those of both full forms.
  const panelKeys = [...new Set([...Object.keys(full(FULL)), ...Object.keys(full(FULL_HEADLESS)), ...gated])].sort();
  assert.deepEqual(panelKeys.filter((k) => !createKeys.includes(k)), [], 'every panel field is a CreateBody field');
  const apiOnly: readonly string[] = API_ONLY_CREATE_FIELDS;
  assert.deepEqual(createKeys.filter((k) => !panelKeys.includes(k) && !apiOnly.includes(k)), [],
    'every CreateBody field is settable from the panel, or listed in API_ONLY_CREATE_FIELDS with why');
  assert.deepEqual(apiOnly.filter((k) => panelKeys.includes(k) || !createKeys.includes(k)), [],
    'an API-only field is a CreateBody field the panel does not set');
  for (const k of Object.keys(GATED)) assert.equal(apiHas(k), createKeys.includes(k), `${k}: offered exactly when the API has it`);
  assert.match(create, new RegExp(`max_duration_minutes: z\\.number\\(\\)\\.int\\(\\)\\.min\\(1\\)\\.max\\(${MAX_DURATION_MAX}\\)`));
  assert.match(create, /on_expire: z\.enum\(\['pause', 'delete'\]\)/);
  assert.match(create, /cdp_access: z\.enum\(\['full', 'restricted'\]\)/);
  assert.match(read('../../api/src/browsers/startUrl.ts'), new RegExp(`export const START_URL_MAX_LENGTH = ${START_URL_MAX};`));
  const meta = read('../../api/src/browsers/metadata.ts');
  assert.match(meta, /export const METADATA_MAX_KEYS = 50;/);
  assert.match(meta, /export const METADATA_KEY_MAX = 64;/);
  assert.match(meta, /export const METADATA_VALUE_MAX = 512;/);
  assert.match(meta, /const KEY_RE = \/\^\[A-Za-z0-9_\.:-\]\+\$\/;/);
  assert.match(read('../../api/src/callerMetadata.ts'), /METADATA_MAX_BYTES = 16 \* 1024;/);
  assert.match(create, new RegExp(`idle_timeout_minutes: z\\.number\\(\\)\\.int\\(\\)\\.min\\(0\\)\\.max\\(${IDLE_MAX}\\)`));
  const fpBody = api.slice(api.indexOf('const FingerprintBody'), api.indexOf('}).strict()]);'));
  const fpKeys = [...fpBody.matchAll(/^\s{2}(\w+): /gm)].map((m) => m[1]).sort();
  assert.deepEqual(Object.keys(full(FULL).fingerprint as object).sort(), fpKeys);
  // record is a boolean; the viewport is whole width and height, within fingerprint.ts VIEWPORT_LIMITS.
  assert.match(create, /^\s{2}record: z\.boolean\(\)\.optional\(\),$/m);
  assert.match(create, /^\s{2}viewport: z\.object\(\{ width: z\.number\(\)\.int\(\), height: z\.number\(\)\.int\(\) \}\)\.strict\(\)\.optional\(\),$/m);
  assert.deepEqual(Object.keys(full(FULL_HEADLESS).viewport as object).sort(), ['height', 'width']);
  const limits = /export const VIEWPORT_LIMITS = (\{[^}]*\}) as const;/.exec(fp)![1];
  assert.deepEqual({ ...VIEWPORT_LIMITS }, JSON.parse(limits.replace(/(\w+):/g, '"$1":')));

  const proxy = read('../../api/src/browsers/proxy.ts');
  // A proxy country is checked against isoCountry.ts and nothing else, so the exit country list is that list.
  assert.match(proxy, /const Country = z\.string\(\)\.superRefine\(\(s, ctx\) => \{\n\s+const why = [^\n]*isoCountryProblem\(s\)/);
  const iso = read('../../api/src/isoCountry.ts');
  const assigned = iso.slice(iso.indexOf('const ASSIGNED = ('), iso.indexOf(").split(' ')"));
  assert.deepEqual([...PROXY_COUNTRIES], [...assigned.matchAll(/\b[A-Z]{2}\b/g)].map((m) => m[0]), 'the panel offers exactly the countries a proxy may name, in the API order');
  const keysOf = (name: string) => {
    const from = proxy.indexOf(`const ${name} = z.object({`);
    return [...proxy.slice(from, proxy.indexOf('}).strict();', from)).matchAll(/^\s{2}(\w+): /gm)].map((m) => m[1]).sort();
  };
  assert.deepEqual(Object.keys(full(FULL).proxy as object).sort(), keysOf('Custom'));
  // Every key of a managed proxy, targeting included, is settable from the panel.
  const managedFull = { network: 'managed', managedCountry: 'US', managedState: 'US-CA', managedCity: 'Los Angeles', managedAsn: 'AS7922', managedNetwork: 'mobile', managedStrict: true } as const;
  assert.deepEqual(Object.keys(body(managedFull).proxy as object).sort(), keysOf('Managed'));
  // The states the panel offers are the API's full tables (residentialTargeting.ts US, CA, AU), in its order.
  const targeting = read('../../api/src/residentialTargeting.ts');
  for (const cc of ['US', 'CA', 'AU']) {
    const from = targeting.indexOf(`const ${cc}: Record<string, [string, string]> = {`);
    const table = targeting.slice(from, targeting.indexOf('};', from));
    const api = [...table.matchAll(/(\w+): \['([^']+)', '[^']+'\]/g)].map((m) => [`${cc}-${m[1]}`, m[2]]);
    assert.ok(api.length > 5, `the API's ${cc} table was read`);
    assert.deepEqual(PROXY_STATES[cc]!.map(([c, n]) => [c, n]), api, `the panel's ${cc} states are the API's`);
  }
});

test('a managed proxy\'s state, city, ASN and pool: sent as the API takes them, refused as it would refuse them', () => {
  assert.deepEqual(body({ network: 'managed', managedCountry: 'us', managedState: 'us-ca' }), { proxy: { type: 'managed', country: 'US', state: 'US-CA' } });
  assert.deepEqual(body({ network: 'managed', managedCountry: 'DE', managedCity: '  Frankfurt   am Main ' }), { proxy: { type: 'managed', country: 'DE', city: 'Frankfurt am Main' } });
  assert.deepEqual(body({ network: 'managed', managedAsn: 'as7922' }), { proxy: { type: 'managed', asn: 7922 } });
  assert.deepEqual(body({ network: 'managed', managedNetwork: 'mobile' }), { proxy: { type: 'managed', network: 'mobile' } });
  // Left at their defaults, they add nothing: the body is what it was.
  assert.deepEqual(body({ network: 'managed', managedCountry: 'US', managedNetwork: 'residential' }), { proxy: { type: 'managed', country: 'US' } });
  // Only for the managed proxy.
  assert.deepEqual(body({ network: 'direct', managedState: 'US-CA', managedCity: 'Austin', managedAsn: '7922', managedNetwork: 'mobile' }), {});
  refused({ network: 'managed', managedState: 'US-CA' }, 'managedState', /pick the exit country first/);
  refused({ network: 'managed', managedCountry: 'DE', managedState: 'US-CA' }, 'managedState', /not a state of DE/);
  refused({ network: 'managed', managedCity: 'Paris' }, 'managedCity', /pick the exit country first/);
  refused({ network: 'managed', managedCountry: 'FR', managedCity: 'Paris; rm' }, 'managedCity', /letters, spaces/);
  refused({ network: 'managed', managedAsn: 'AS0' }, 'managedAsn', /autonomous system number/);
  refused({ network: 'managed', managedAsn: '4294967296' }, 'managedAsn', /autonomous system number/);
  refused({ network: 'managed', managedNetwork: 'satellite' as any }, 'managedNetwork', /residential or mobile/);
  // The panel's cURL code carries them as the panel sends them.
  const code = snippet({ lang: 'curl', client: 'playwright', body: full({ network: 'managed', managedCountry: 'US', managedCity: 'Austin', managedNetwork: 'mobile' }), apiUrl: 'https://api.example.com' }).code.replace(/\s+/g, '');
  assert.match(code, /"proxy":\{"type":"managed","country":"US","city":"Austin","network":"mobile"\}/);
});

test('the panel picks a state from the country\'s list, and another country clears it', () => {
  const src = read('../app/dashboard/NewBrowserPanel.tsx');
  assert.match(src, /const states = PROXY_STATES\[form\.managedCountry\];/);
  assert.match(src, /states && field\('managedState', 'State', h\(NativeSelect, /);
  assert.match(src, /'managedCountry' in patch && patch\.managedCountry !== f\.managedCountry \? \{ managedState: '' \} : \{\}/);
  assert.match(src, /options: \[\{ value: 'residential', label: 'Residential' \}, \{ value: 'mobile', label: 'Mobile' \}\]/);
});

// The tab opens the panel, and the panel posts what browser-create.ts builds.
test('BrowsersTab opens NewBrowserPanel, and the panel launches what browser-create.ts builds', () => {
  const tab = read('../app/dashboard/BrowsersTab.tsx');
  assert.ok(!tab.includes('NewBrowserModal'), 'the name-only modal is gone');
  assert.ok(!tab.includes('function NewBrowserPanel('), 'the panel lives in its own file');
  assert.match(tab, /import \{ NewBrowserPanel \} from '\.\/NewBrowserPanel';/);
  assert.match(tab, /showNew && h\(NewBrowserPanel, \{ api, ui, me,/);
  // Launch & open: the new browser opens once it answers, in its full-size view, where a click takes control: in the
  // browser tab the click opened (onLaunch), or here when that tab was blocked (browser-view.test.ts has the rest).
  assert.match(tab, /onCreated: \(b, open, tab\) => \{\n        if \(open\) setShowNew\(false\);\n        if \(b\?\.id && tab && !tab\.closed\) tab\.location\.replace\(viewHref\(b\.id\)\); else if \(open && b\?\.id\) openView\(b\.id\);\n        reload\(\);/);
  const src = read('../app/dashboard/NewBrowserPanel.tsx');
  const start = src.indexOf('export function NewBrowserPanel(');
  assert.ok(start > 0, 'NewBrowserPanel exists');
  const panel = src.slice(start);
  assert.match(panel, /return h\(Drawer, \{ title: 'New browser', onClose, width: 'min\(1180px, 100vw\)', flush: true, footer \}/);
  // The form on screen, or the one the credits callout launches instead (the same form with no proxy).
  assert.match(panel, /const f = next && typeof next === 'object' && 'network' in next \? next : form;/);
  assert.match(panel, /const out = buildCreateBody\(f, \{ targeting \}\);/);
  assert.match(panel, /onClick: \(\) => launch\(\{ \.\.\.form, network: 'direct' \}\) \}, 'Launch with no proxy'\)/);
  assert.match(panel, /api\.post\('\/v1\/browsers', out\.body, \{ quiet: true \}\)/);
  // The button counts the start up live; it never promises a worst case ("up to 90 s").
  assert.match(panel, /idle: 'Launch & open', working: `Launching… \$\{startSeconds\(elapsed\)\}`/);
  assert.ok(!/up to 90/.test(panel));
  // A refusal shows next to its field; one about a field with no slot of its own shows above the footer.
  assert.match(panel, /h\(InlineError, \{ msg: INLINE\.has\(bad\) \? '' : err, busy/);
  for (const key of Object.keys(DEFAULT_FORM)) {
    const inline = /const INLINE = new Set\(\[([^\]]*)\]\)/.exec(src)![1];
    if (new RegExp(`'${key}'`).test(inline)) assert.match(panel, new RegExp(`(fieldErr\\('${key}'\\)|field\\('${key}'|sw\\('${key}'|bad === '${key}')`), `${key} shows its refusal`);
  }
  // Every form field has a control in the panel.
  for (const key of Object.keys(DEFAULT_FORM)) {
    assert.ok(new RegExp(`(form\\.${key}\\b|'${key}')`).test(panel), `the panel has a control for ${key}`);
  }
  // A refusal is shown next to its field (and opens Advanced when the field is there), not only in the footer.
  assert.match(panel, /const refuse = \(out\) => \{/);
  assert.match(panel, /if \(ADVANCED\.has\(out\.field\)\) setAdvanced\(true\);/);
  assert.match(panel, /const field = \(key, label, control, help, extra = \{\}\) => h\(Field, \{ id: fid\(key\), label, help, error: fieldErr\(key\), \.\.\.extra \}, control\);/);
  // The code follows the form; a password never reaches it (browser-connect.test.ts runs that).
  assert.match(panel, /snippet\(\{ lang, client: shownClient, body: lastGood\.current, apiUrl: API_ORIGIN \}\)/);
});

test('controls for fields an open PR adds appear only when the API has them; persist only with a profile', () => {
  const src = read('../app/dashboard/NewBrowserPanel.tsx');
  assert.match(src, /apiHas\('persist'\) && form\.profileId && h\('div', \{ className: 'nb-sub' \},/);
  assert.match(src, /apiHas\('solve_captchas'\) && sw\('solveCaptchas',/);
  // Picking "No profile" turns persist off, so a hidden switch never sends it.
  assert.match(src, /onChange: \(v\) => set\(\{ profileId: v, \.\.\.\(v \? \{\} : \{ persist: false \}\) \}\)/);
  // Whether they show is the API's own CreateBody on this commit (pinned in the contract test above).
  assert.equal(apiHas('max_duration_minutes'), true);
  assert.equal(apiHas('no_such_field'), false);
});

test('the location is every country a managed proxy may name, by name with its flag, after No proxy and Any country', () => {
  const src = read('../app/dashboard/NewBrowserPanel.tsx');
  assert.match(src, /countriesByName\(PROXY_COUNTRIES\)\.map\(\(c\) => \(\{ value: c, label: countryName\(c\), icon: flagOf\(c\), hint: c \}\)\)/);
  assert.match(src, /\{ value: 'direct', label: 'No proxy',/);
  assert.match(src, /\{ value: 'any', label: 'Any country',/);
  assert.match(src, /\{ value: 'detect', label: 'Detect from the exit IP',/);
  // The location sets the managed proxy's country, or with a custom proxy the proxy's own country.
  assert.match(src, /if \(custom\) return set\(\{ proxyCountry: v === 'detect' \? '' : v \}\);/);
  assert.match(src, /set\(\{ network: 'managed', managedCountry: v === 'any' \? '' : v \}\);/);
  const listed = countriesByName(PROXY_COUNTRIES);
  assert.equal(listed.length, 249);
  assert.deepEqual([...listed].sort(), [...PROXY_COUNTRIES].sort());
  const names = listed.map((c) => countryLabel(c).replace(/^[A-Z]{2} · /, ''));
  assert.deepEqual(names, [...names].sort((a, b) => a.localeCompare(b, 'en')));
  // A caller that changes the list it got back changes nothing for the next render.
  const first = listed[0];
  listed.reverse();
  assert.equal(countriesByName(PROXY_COUNTRIES)[0], first);
  assert.equal(countryName('US'), 'United States');
  assert.equal(flagOf('US'), '\u{1F1FA}\u{1F1F8}');
  assert.equal(flagOf('de'), '');
});

test('the residential note shows the live per-GiB prices, and the same words without a number when they are missing', () => {
  assert.equal(residentialNote({ residential_gib_usd: 8, egress_gib_usd: 0.04 }),
    'Residential IP from Platinum’s proxy: $8.00 per GiB (both directions), plus egress at $0.04 per GiB sent. Needs an organization that has bought credits.');
  assert.match(residentialNote({ residential_gib_usd: 6.5, egress_gib_usd: 0.0035 }), /: \$6\.50 per GiB \(both directions\), plus egress at \$0\.0035 per GiB sent\./);
  const without = 'Platinum’s residential proxy. Billed per GiB, like the residential proxy for sandboxes. Needs an organization that has bought credits.';
  for (const missing of [null, undefined, {}, { residential_gib_usd: 8 }, { residential_gib_usd: Number.NaN, egress_gib_usd: 0.04 },
    { residential_gib_usd: -1, egress_gib_usd: 0.04 }, { residential_gib_usd: '8' as never, egress_gib_usd: 0.04 }]) {
    assert.equal(residentialNote(missing), without);
  }
  // The panel reads them from the API (GET /v1/browsers/limits, live pricing config), never from a copy.
  const src = read('../app/dashboard/NewBrowserPanel.tsx');
  assert.match(src, /const prices = useGet\(api, '\/v1\/browsers\/limits', \(r\) => r\?\.prices \?\? null, null\);/);
  assert.match(src, /\? residentialNote\(prices\)/);
  assert.match(src, /h\('span', \{ className: 'nb-cost-main' \}, costLine\(prices, minutes\)\)/);
  assert.match(src, /managed && h\('span', \{ className: 'nb-cost-sub' \}, residentialCostLine\(prices\)\)/);
  assert.ok(!/\$\d+(\.\d+)?/.test(src.replace(/\$\{[^}]*\}/g, '')), 'no price is typed into the panel');
  const limits = read('../../api/src/browsers/limits.ts');
  // At the org's browser size (config.ts browserVcpuFor): the same function, given that size.
  assert.match(limits, /prices: browserPrices\(size\),/);
  assert.match(limits, /residential_gib_usd: meterPrice\(K\.RESIDENTIAL_PRICE\) \/ 1_000_000/);
  assert.match(limits, /egress_gib_usd: meterPrice\(K\.EGRESS_PRICE\) \/ 1_000_000/);
  assert.match(limits, /running_hour_usd: microsPerHour \/ 1_000_000/);
});

// The footer's line: the most a run with the timeout bills, at the API's own price, and egress on top.
test('the cost line is the timeout plus one expiry sweep times the API\'s running price, with egress on top, and says how billing works without one', () => {
  const prices = { residential_gib_usd: 8, egress_gib_usd: 0.04, running_hour_usd: 0.08712 };
  // 16 min at $0.08712 an hour: the sweep that pauses the browser runs once a minute, so a run bills up to a minute past its timeout.
  assert.equal(costLine(prices, 15), 'Up to $0.023 with the timeout at 15 min · plus egress at $0.04 per GiB');
  assert.equal(costLine(prices, 5), 'Up to $0.0087 with the timeout at 5 min · plus egress at $0.04 per GiB');
  assert.equal(costLine(prices, 30), 'Up to $0.045 with the timeout at 30 min · plus egress at $0.04 per GiB');
  assert.equal(costLine(prices, 60), 'Up to $0.089 with the timeout at 1 h · plus egress at $0.04 per GiB');
  assert.equal(costLine(prices, 90), 'Up to $0.13 with the timeout at 1 h 30 min · plus egress at $0.04 per GiB');
  assert.equal(costLine(prices, MAX_DURATION_MAX), 'Up to $14.64 with the timeout at 7 days · plus egress at $0.04 per GiB');
  for (const m of [1, 5, 15, 60, 1441, MAX_DURATION_MAX]) {
    assert.ok(costLine(prices, m).startsWith(`Up to ${money(runCost(prices, m + EXPIRY_SWEEP_MINUTES)!)} `), `${m} min`);
  }
  // The sweep's interval is the API's (apps/api/src/browsers/expiry.ts), not a copy that drifts.
  const sweep = /export const EXPIRY_SWEEP_MS = ([\d_]+);/.exec(read('../../api/src/browsers/expiry.ts'));
  assert.ok(sweep, 'expiry.ts names EXPIRY_SWEEP_MS');
  assert.equal(EXPIRY_SWEEP_MINUTES * 60_000, Number(sweep[1].replace(/_/g, '')));
  // Egress with no price named: an API that sends none, or one that bills none.
  assert.equal(costLine({ running_hour_usd: 0.08712 }, 15), 'Up to $0.023 with the timeout at 15 min · plus egress');
  assert.equal(costLine({ ...prices, egress_gib_usd: 0 }, 15), 'Up to $0.023 with the timeout at 15 min');
  // An API before running_hour_usd, a failed read, or a price that is not one: the same without a number.
  for (const p of [null, undefined, {}, { running_hour_usd: -1 }, { running_hour_usd: Number.NaN }]) {
    assert.equal(costLine(p, 15), 'Timeout 15 min · billed per second while it runs · plus egress');
  }
  assert.equal(costLine({ residential_gib_usd: 8, egress_gib_usd: 0.04 }, 15), 'Timeout 15 min · billed per second while it runs · plus egress at $0.04 per GiB');
  assert.equal(costLine(prices, null), 'Billed per second while it runs · plus egress at $0.04 per GiB');
  assert.equal(runCost(prices, 0), null);
  assert.ok(Math.abs(runCost(prices, 60)! - 0.08712) < 1e-12);
  assert.equal(residentialCostLine(prices), '+ $8.00 per GiB of residential traffic, both directions');
  assert.equal(residentialCostLine(null), '+ residential traffic, billed per GiB');
  assert.equal(money(0), '$0');
  assert.equal(money(0.1), '$0.10');
  assert.equal(money(0.0999), '$0.1');
  assert.equal(money(1234.5), '$1234.50');
  assert.deepEqual([1, 59, 60, 61, 120, 1440, 2880].map(durationLabel), ['1 min', '59 min', '1 h', '1 h 1 min', '2 h', '1 day', '2 days']);
  assert.equal(timeoutMinutes({}), 15);
  assert.equal(timeoutMinutes({ timeout: '60' }), 60);
  assert.equal(timeoutMinutes({ timeout: 'custom', timeoutCustom: '0' }), null);
});

test('the location warns when the exit has no fingerprint locale data, naming the country the fingerprint presents', () => {
  const exit = 'AD';
  assert.ok((PROXY_COUNTRIES as readonly string[]).includes(exit) && !(SUPPORTED_COUNTRIES as readonly string[]).includes(exit));
  const us = `The fingerprint has no locale data for Andorra, so the browser presents a ${FINGERPRINT_DEFAULT_COUNTRY} desktop.`;
  const de = 'The fingerprint has no locale data for Andorra. The browser presents the identity’s country: Germany.';
  assert.equal(noLocaleNote({ network: 'managed', managedCountry: exit }), us);
  assert.equal(noLocaleNote({ network: 'custom', proxyServer: 'socks5://p.example:1080', proxyCountry: 'ad' }), us);
  // A custom identity's own country wins over the exit's (the API's order): the note names it, not the US.
  assert.equal(noLocaleNote({ network: 'managed', managedCountry: exit, identity: 'custom', fpCountry: 'DE' }), de);
  assert.equal(noLocaleNote({ network: 'custom', proxyServer: 'socks5://p.example:1080', proxyCountry: exit, identity: 'custom', fpCountry: ' de ' }), de);
  assert.equal(noLocaleNote({ network: 'managed', managedCountry: exit, identity: 'custom', fpCountry: 'GB' }),
    'The fingerprint has no locale data for Andorra. The browser presents the identity’s country: United Kingdom.');
  // A custom identity without a country (a timezone or locale only), or with one the API refuses: the default.
  assert.equal(noLocaleNote({ network: 'managed', managedCountry: exit, identity: 'custom', fpTimezone: 'Europe/Andorra' }), us);
  assert.equal(noLocaleNote({ network: 'managed', managedCountry: exit, identity: 'custom', fpCountry: 'XX' }), us);
  // Nothing to warn about: the identity off, a country with a table, no country picked, or no proxy.
  assert.equal(noLocaleNote({ network: 'managed', managedCountry: exit, identity: 'off' }), '');
  assert.equal(noLocaleNote({ network: 'managed', managedCountry: 'DE', identity: 'custom', fpCountry: 'FR' }), '');
  assert.equal(noLocaleNote({ network: 'managed' }), '');
  assert.equal(noLocaleNote({ network: 'direct', managedCountry: exit }), '');
  // The API's own default and order (apps/api/src/browsers/fingerprint.ts and service.ts initialize).
  assert.match(read('../../api/src/browsers/fingerprint.ts'), new RegExp(`const DEFAULT_COUNTRY = '${FINGERPRINT_DEFAULT_COUNTRY}';`));
  // The proxy's country goes into the fingerprint only when the caller named no place of its own.
  const svc = read('../../api/src/browsers/service.ts');
  assert.match(svc, /const placeNamed = !!\(fpIn\.country \|\| fpIn\.timezone \|\| fpIn\.locale\);/);
  assert.match(svc, /if \(!placeNamed && input\.fingerprint !== false\) \{\s*if \(proxy\) \{\s*if \(proxyCountry && SUPPORTED_COUNTRIES\.includes\(proxyCountry\)\) fpIn\.country = proxyCountry;/);
  const src = read('../app/dashboard/NewBrowserPanel.tsx');
  assert.match(src, /const noTable = noLocaleNote\(form\);/);
  assert.doesNotMatch(src, /presents a US desktop/);
});

test('the identity country list holds every supported country once, by English name', () => {
  const listed = countriesByName();
  assert.equal(listed.length, SUPPORTED_COUNTRIES.length);
  assert.deepEqual([...listed].sort(), [...SUPPORTED_COUNTRIES].sort());
  const names = listed.map((c) => countryLabel(c).replace(/^[A-Z]{2} · /, ''));
  assert.deepEqual(names, [...names].sort((a, b) => a.localeCompare(b, 'en')));
  assert.equal(countryLabel('DE'), 'DE · Germany');
});

test('a start reads in tenths of a second', () => {
  assert.equal(startSeconds(0), '0.0 s');
  assert.equal(startSeconds(1260), '1.3 s');
  assert.equal(startSeconds(-5), '0.0 s');
});

test('re-review 3: targeting controls only for an org that may target, by the API\'s own /me rule', () => {
  // The API's /me says so with the same predicate create enforces (residentialGrants.ts).
  const auth = read('../../api/src/api/auth.ts');
  assert.match(auth, /residentialTargetingEnabled: residentialProxyConfigured\(\) && cfgBool\(K\.RESIDENTIAL_PROXY\) && residentialTargetingEnabled\(auth\.orgId\),/);
  const grants = read('../../api/src/residentialGrants.ts');
  assert.match(grants, /export function residentialTargetingOff\(res: unknown, orgId: string \| null\)[^\n]*\n[^\n]*residentialTargetingEnabled\(orgId\)/);
  // The panel reads the feature from /me, and every targeting control is behind it.
  const tab = read('../app/dashboard/BrowsersTab.tsx');
  assert.match(tab, /showNew && h\(NewBrowserPanel, \{ api, ui, me,/);
  const panel = read('../app/dashboard/NewBrowserPanel.tsx');
  assert.match(panel, /const targeting = !!me\?\.features\?\.residentialTargetingEnabled;/);
  // The controls live in `target`, which shows only with targeting and the managed proxy.
  assert.match(panel, /targeting && form\.network === 'managed' && target\)/);
  const target = panel.slice(panel.indexOf('const target = h('), panel.indexOf('const location = h('));
  for (const key of ['managedState', 'managedCity', 'managedAsn', 'managedNetwork', 'managedStrict']) {
    assert.match(target, new RegExp(`fid\\('${key}'\\)|text\\('${key}'`), `the panel has a control for ${key}`);
    const outside = panel.slice(0, panel.indexOf('const target = h(')) + panel.slice(panel.indexOf('const location = h('));
    assert.doesNotMatch(outside, new RegExp(`fid\\('${key}'\\)|text\\('${key}'`), `${key} has no control outside the targeting block`);
  }
  assert.equal((panel.match(/buildCreateBody\((form|f), \{ targeting \}\)/g) ?? []).length, 2, 'the code and the launch build with the same rule');
  // Off, nothing beyond the country is sent, whatever the form holds.
  const typed = { network: 'managed', managedCountry: 'US', managedState: 'US-CA', managedCity: 'Austin', managedAsn: '7922', managedNetwork: 'mobile', managedStrict: true } as const;
  assert.deepEqual(body(typed, false), { proxy: { type: 'managed', country: 'US' } });
  const { max_duration_minutes: _m, ...off } = buildCreateBody(typed).body!;
  assert.deepEqual(off, { proxy: { type: 'managed', country: 'US' } }, 'off unless the caller says the org may target');
});

test('re-review 2/8: strict_target is sent with a state or city only; a city of combining marks alone is refused', () => {
  assert.deepEqual(body({ network: 'managed', managedCountry: 'US', managedCity: 'Austin', managedStrict: true }),
    { proxy: { type: 'managed', country: 'US', city: 'Austin', strict_target: true } });
  refused({ network: 'managed', managedCountry: 'US', managedStrict: true }, 'managedStrict', /needs a state or a city/);
  refused({ network: 'managed', managedCountry: 'FR', managedCity: '\u0301\u0301' }, 'managedCity', /letters, spaces/);
});

test('extensions: the panel sends the ids picked, each once, and refuses more than the API takes', () => {
  assert.deepEqual(body({ extensions: ['bex_A', ' bex_B ', 'bex_A'] }), { extensions: ['bex_A', 'bex_B'] });
  assert.deepEqual(body({ extensions: [] }), {});
  refused({ extensions: ['a', 'b', 'c', 'd', 'e', 'f'] }, 'extensions', /at most 5/);
  // The cap is the API's (apps/api/src/browsers/extensions.ts EXTENSIONS_PER_BROWSER).
  const api = read('../../api/src/browsers/extensions.ts');
  assert.match(api, new RegExp(`export const EXTENSIONS_PER_BROWSER = ${MAX_EXTENSIONS};`));
  const src = read('../app/dashboard/NewBrowserPanel.tsx');
  assert.match(src, /useGet\(api, '\/v1\/browsers\/extensions\?limit=200'/);
  assert.match(src, /form\.extensions\.length >= MAX_EXTENSIONS/);
});

// Region works as a sandbox template's does (#3952): the organization's own regions, and a choice only
// when it has more than one. Never a fixed list, never a "let the platform choose" entry.
test('region choices are the organization\'s own regions, offered only when there is more than one', () => {
  assert.deepEqual(regionChoices(undefined), []);
  assert.deepEqual(regionChoices([{ region: 'eu-west', label: 'Europe (Amsterdam)' }, { region: 'us-east', label: 'us-east' }, { label: 'no key' }, { region: '' }]),
    [['eu-west', 'Europe (Amsterdam) (eu-west)'], ['us-east', 'us-east']]);
  const src = read('../app/dashboard/NewBrowserPanel.tsx');
  assert.match(src, /const region = regionList\.length > 1 && h\(Section, \{ title: 'Region'/);
  assert.match(src, /\[\['', 'Default region'\], \.\.\.regionList\]/);
  assert.doesNotMatch(src, /Let the platform choose/);
  assert.doesNotMatch(src, /'us-east'|'eu-west'/);
});
