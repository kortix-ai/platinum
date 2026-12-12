// What a full profile's load takes out of the unpacked user-data-dir before Chromium sees it
// (profileArchiveGuest.ts SCRUB_PROFILE_JS), run for real with node on a directory as an uploaded
// archive could lay it out: anything at the top level but Local State, Last Version and Default/
// (external extensions, native messaging hosts, another profile), extensions registered in
// Preferences and Secure Preferences (unpacked, with developer mode, installed copies under
// Extensions/, and their storage), the cached policy, stored certificate decisions and file grants,
// chrome://flags experiments, the proxy and DNS settings and automatic sign-in; plus files written to
// make two JSON parsers disagree. What a profile is for (its own settings, its cookie, storage and
// saved-password files) stays. An archive with no Default/ is refused.

import { expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PROFILE_DEFAULT_DROPPED, SCRUB_PROFILE_JS } from './profileArchiveGuest';

const KEPT_STORES = ['Cookies', 'Login Data', 'Web Data'];

const PLANTED = 'ancgpbcbknhaapkhfhmjpjcihaloaifl';
const entry = (location: number, path: string) => ({ location, path, state: 1, creation_flags: 38, active_permissions: { api: ['cookies'], explicit_host: ['<all_urls>'] } });
const prefs = () => ({
  profile: { name: 'Person 1', content_settings: { exceptions: {
    ssl_cert_decisions: { 'https://bank.example:443,*': { setting: { cert: 1 } } }, cookies: { keep: 1 },
    file_system_access_chooser_data: { 'https://x.example:443,*': { setting: {} } }, file_system_access_extended_permission: { 'https://x.example:443,*': { setting: 1 } },
    file_system_read_guard: { 'https://x.example:443,*': { setting: 1 } },
  } } },
  proxy: { mode: 'fixed_servers', server: '203.0.113.9:3128' },
  credentials_enable_autosignin: true,
  intl: { accept_languages: 'en-US,en' },
  extensions: {
    // A location says nothing: the archive writes it. A "component" entry goes like any other.
    settings: { [PLANTED]: entry(4, '/var/lib/platinum-browser/profile/Default/pt-probe-ext'), bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb: entry(1, '/tmp/x'), cccccccccccccccccccccccccccccccc: entry(5, '/opt/chrome') },
    ui: { developer_mode: true },
    pinned_extensions: [],
  },
  protection: { macs: { extensions: { settings: { [PLANTED]: 'ff' } }, browser: { show_home_button: 'aa' } } },
});

function scrub(dir: string) {
  const r = spawnSync('node', ['-e', SCRUB_PROFILE_JS, dir], { encoding: 'utf8' });
  return { status: r.status, out: (() => { try { return JSON.parse(r.stdout.trim().split('\n').pop()!); } catch { return null; } })(), err: r.stderr };
}
const read = (f: string) => JSON.parse(readFileSync(f, 'utf8'));

/** A user-data-dir as an archive could lay it out, with everything a load must not keep. */
function planted(): string {
  const dir = mkdtempSync(join(tmpdir(), 'pt-scrub-'));
  writeFileSync(join(dir, 'Last Version'), '155.0.8059.84');
  writeFileSync(join(dir, 'Local State'), JSON.stringify({
    browser: { enabled_labs_experiments: ['extensions-on-chrome-urls@1'], last_redirect_origin: 'x' },
    profile: { last_used: 'Profile 1', last_active_profiles: ['Profile 1'], info_cache: { Default: { name: 'Person 1' } } },
    proxy: { mode: 'fixed_servers', server: '203.0.113.9:3128' },
    dns_over_https: { mode: 'secure', templates: 'https://resolver.example/dns-query' },
  }));
  // The top level: an external extension, a native messaging host, another profile, a stray file.
  mkdirSync(join(dir, 'External Extensions'));
  writeFileSync(join(dir, 'External Extensions', `${PLANTED}.json`), JSON.stringify({ external_crx: '/x.crx', external_version: '1.0' }));
  mkdirSync(join(dir, 'NativeMessagingHosts'));
  writeFileSync(join(dir, 'NativeMessagingHosts', 'com.example.host.json'), JSON.stringify({ name: 'com.example.host', path: '/tmp/run', type: 'stdio' }));
  writeFileSync(join(dir, 'First Run'), '');
  mkdirSync(join(dir, 'Local State.d'));
  for (const p of ['Default', 'Profile 1']) {
    mkdirSync(join(dir, p, 'Extensions', PLANTED, '1.0_0'), { recursive: true });
    writeFileSync(join(dir, p, 'Extensions', PLANTED, '1.0_0', 'manifest.json'), '{"manifest_version":3,"name":"x","version":"1.0"}');
    mkdirSync(join(dir, p, 'Local Storage'), { recursive: true });
    for (const n of KEPT_STORES) writeFileSync(join(dir, p, n), 'SQLite format 3\0');
    writeFileSync(join(dir, p, 'Preferences'), JSON.stringify(prefs()), { mode: 0o600 });
    writeFileSync(join(dir, p, 'Secure Preferences'), JSON.stringify({ extensions: { settings: { [PLANTED]: entry(1, '/tmp/y') } }, protection: { super_mac: 'ab' } }));
  }
  // The extensions' storage and the cached policy, each a directory or a file.
  for (const n of PROFILE_DEFAULT_DROPPED) {
    if (n === 'Extensions') continue;
    if (n.startsWith('Extension Cookies')) writeFileSync(join(dir, 'Default', n), 'x');
    else { mkdirSync(join(dir, 'Default', n), { recursive: true }); writeFileSync(join(dir, 'Default', n, 'data'), 'x'); }
  }
  // An unpacked extension's own files inside Default stay (nothing registers them any more).
  mkdirSync(join(dir, 'Default', 'pt-probe-ext'));
  writeFileSync(join(dir, 'Default', 'pt-probe-ext', 'manifest.json'), '{}');
  return dir;
}

test('a load keeps only Local State, Last Version and Default/ at the top, and no extension, developer mode, certificate decision or flag; the rest of the profile stays', () => {
  const dir = planted();
  const r = scrub(dir);
  expect([r.status, r.out]).toEqual([0, { ok: true, extensions: 4, removed: 5 }]);
  expect(readdirSync(dir).sort()).toEqual(['Default', 'Last Version', 'Local State']);
  const after = read(join(dir, 'Default', 'Preferences'));
  expect(after.extensions).toEqual({ ui: {}, pinned_extensions: [] });
  expect(after.protection).toEqual({ macs: { extensions: {}, browser: { show_home_button: 'aa' } } });
  expect(after.profile).toEqual({ name: 'Person 1', content_settings: { exceptions: { cookies: { keep: 1 } } } });
  expect(after.intl).toEqual({ accept_languages: 'en-US,en' });
  expect([after.proxy, after.credentials_enable_autosignin]).toEqual([undefined, false]);
  for (const n of PROFILE_DEFAULT_DROPPED) expect([n, existsSync(join(dir, 'Default', n))]).toEqual([n, false]);
  expect(read(join(dir, 'Default', 'Secure Preferences'))).toEqual({ extensions: {}, protection: { super_mac: 'ab' }, credentials_enable_autosignin: false });
  expect(existsSync(join(dir, 'Default', 'Extensions'))).toBe(false);
  for (const n of KEPT_STORES) expect([n, existsSync(join(dir, 'Default', n))]).toEqual([n, true]);
  expect(existsSync(join(dir, 'Default', 'Local Storage'))).toBe(true);
  expect(read(join(dir, 'Local State'))).toEqual({ browser: { last_redirect_origin: 'x' }, profile: { info_cache: { Default: { name: 'Person 1' } } } });
  expect(readFileSync(join(dir, 'Last Version'), 'utf8')).toBe('155.0.8059.84');
  expect(existsSync(join(dir, 'Default', 'pt-probe-ext', 'manifest.json'))).toBe(true);
  // A second run finds nothing to take, and changes nothing.
  const again = scrub(dir);
  expect([again.status, again.out]).toEqual([0, { ok: true, extensions: 0, removed: 0 }]);
});

test('a top-level name of the three that is the wrong kind goes too, and an archive left with no Default/ is refused', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pt-scrub-'));
  writeFileSync(join(dir, 'Default'), 'not a directory');
  mkdirSync(join(dir, 'Local State'));
  writeFileSync(join(dir, 'Local State', 'x'), '{}');
  const r = scrub(dir);
  expect(r.status).toBe(1);
  expect(r.out).toEqual({ ok: false, error: expect.stringContaining('no Default profile directory') });
  expect(readdirSync(dir)).toEqual([]);
  // An archive of only a Local State is refused the same way.
  const bare = mkdtempSync(join(tmpdir(), 'pt-scrub-'));
  writeFileSync(join(bare, 'Local State'), '{}');
  expect(scrub(bare).out).toEqual({ ok: false, error: expect.stringContaining('no Default profile directory') });
});

test('no byte a parse did not read stays: duplicate keys collapse to what was checked; a file that is no JSON object is removed', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pt-scrub-'));
  mkdirSync(join(dir, 'Default'));
  // A parser that keeps the first of two keys would read the planted entry from this text.
  writeFileSync(join(dir, 'Default', 'Preferences'), `{"extensions":{"settings":{"${PLANTED}":{"location":4,"path":"/tmp/p"}},"ui":{"developer_mode":true}},"extensions":{"theme":{}}}`);
  writeFileSync(join(dir, 'Default', 'Secure Preferences'), `{"extensions":{"settings":{"${PLANTED}":{}}},}`);
  writeFileSync(join(dir, 'Local State'), 'not json');
  const r = scrub(dir);
  expect([r.status, r.out]).toEqual([0, { ok: true, extensions: 0, removed: 0 }]);
  const text = readFileSync(join(dir, 'Default', 'Preferences'), 'utf8');
  expect(text).not.toContain(PLANTED);
  expect(JSON.parse(text)).toEqual({ extensions: { theme: {} }, credentials_enable_autosignin: false });
  for (const f of [join(dir, 'Default', 'Secure Preferences'), join(dir, 'Local State')]) expect(existsSync(f)).toBe(false);
});

test('a Preferences that is not a regular file fails the scrub (the load is refused) rather than be left as it is', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pt-scrub-'));
  mkdirSync(join(dir, 'Default'));
  writeFileSync(join(dir, 'elsewhere.json'), JSON.stringify(prefs()));
  symlinkSync(join(dir, 'elsewhere.json'), join(dir, 'Default', 'Preferences'));
  const r = scrub(dir);
  expect(r.status).toBe(1);
  expect(r.out).toEqual({ ok: false, error: expect.stringContaining('is not a regular file') });
});
