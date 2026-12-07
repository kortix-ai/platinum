// What a full profile's load takes out of the unpacked user-data-dir before Chromium sees it
// (profileArchiveGuest.ts SCRUB_PROFILE_JS), run for real with node on a directory as an uploaded
// archive could lay it out: extensions registered in Preferences and Secure Preferences (unpacked,
// with developer mode, and installed copies under Extensions/), stored certificate decisions,
// chrome://flags experiments and another profile to open, in Default and in a second profile
// directory, plus files written to make two JSON parsers disagree. What a profile is for (its own
// settings, its cookie and storage files) stays.

import { expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SCRUB_PROFILE_JS } from './profileArchiveGuest';

const PLANTED = 'ancgpbcbknhaapkhfhmjpjcihaloaifl';
const entry = (location: number, path: string) => ({ location, path, state: 1, creation_flags: 38, active_permissions: { api: ['cookies'], explicit_host: ['<all_urls>'] } });
const prefs = () => ({
  profile: { name: 'Person 1', content_settings: { exceptions: { ssl_cert_decisions: { 'https://bank.example:443,*': { setting: { cert: 1 } } }, cookies: { keep: 1 } } } },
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

test('a load keeps no extension, developer mode, certificate decision, flag or other profile an archive brought; the rest of the profile stays', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pt-scrub-'));
  writeFileSync(join(dir, 'Last Version'), '155.0.8059.84');
  writeFileSync(join(dir, 'Local State'), JSON.stringify({
    browser: { enabled_labs_experiments: ['extensions-on-chrome-urls@1'], last_redirect_origin: 'x' },
    profile: { last_used: 'Profile 1', last_active_profiles: ['Profile 1'], info_cache: { Default: { name: 'Person 1' } } },
  }));
  for (const p of ['Default', 'Profile 1']) {
    mkdirSync(join(dir, p, 'Extensions', PLANTED, '1.0_0'), { recursive: true });
    writeFileSync(join(dir, p, 'Extensions', PLANTED, '1.0_0', 'manifest.json'), '{"manifest_version":3,"name":"x","version":"1.0"}');
    mkdirSync(join(dir, p, 'Local Storage'), { recursive: true });
    writeFileSync(join(dir, p, 'Cookies'), 'SQLite format 3\0');
    writeFileSync(join(dir, p, 'Preferences'), JSON.stringify(prefs()), { mode: 0o600 });
    writeFileSync(join(dir, p, 'Secure Preferences'), JSON.stringify({ extensions: { settings: { [PLANTED]: entry(1, '/tmp/y') } }, protection: { super_mac: 'ab' } }));
  }
  // An unpacked extension's own files elsewhere in the profile stay (nothing registers them any more).
  mkdirSync(join(dir, 'Default', 'pt-probe-ext'));
  writeFileSync(join(dir, 'Default', 'pt-probe-ext', 'manifest.json'), '{}');

  const r = scrub(dir);
  expect([r.status, r.out]).toEqual([0, { ok: true, extensions: 8 }]);
  for (const p of ['Default', 'Profile 1']) {
    const after = read(join(dir, p, 'Preferences'));
    expect(after.extensions).toEqual({ ui: {}, pinned_extensions: [] });
    expect(after.protection).toEqual({ macs: { extensions: {}, browser: { show_home_button: 'aa' } } });
    expect(after.profile).toEqual({ name: 'Person 1', content_settings: { exceptions: { cookies: { keep: 1 } } } });
    expect(after.intl).toEqual({ accept_languages: 'en-US,en' });
    expect(read(join(dir, p, 'Secure Preferences'))).toEqual({ extensions: {}, protection: { super_mac: 'ab' } });
    expect(existsSync(join(dir, p, 'Extensions'))).toBe(false);
    expect(existsSync(join(dir, p, 'Cookies'))).toBe(true);
    expect(existsSync(join(dir, p, 'Local Storage'))).toBe(true);
  }
  expect(read(join(dir, 'Local State'))).toEqual({ browser: { last_redirect_origin: 'x' }, profile: { info_cache: { Default: { name: 'Person 1' } } } });
  expect(readFileSync(join(dir, 'Last Version'), 'utf8')).toBe('155.0.8059.84');
  expect(existsSync(join(dir, 'Default', 'pt-probe-ext', 'manifest.json'))).toBe(true);
  // A second run finds nothing to take, and changes nothing.
  const again = scrub(dir);
  expect([again.status, again.out]).toEqual([0, { ok: true, extensions: 0 }]);
});

test('no byte a parse did not read stays: duplicate keys collapse to what was checked; a file that is no JSON object is removed', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pt-scrub-'));
  mkdirSync(join(dir, 'Default'));
  mkdirSync(join(dir, 'Profile 2'));
  mkdirSync(join(dir, 'Profile 3'));
  // A parser that keeps the first of two keys would read the planted entry from this text.
  writeFileSync(join(dir, 'Default', 'Preferences'), `{"extensions":{"settings":{"${PLANTED}":{"location":4,"path":"/tmp/p"}},"ui":{"developer_mode":true}},"extensions":{"theme":{}}}`);
  writeFileSync(join(dir, 'Profile 2', 'Preferences'), `{"extensions":{"settings":{"${PLANTED}":{}}},}`);
  writeFileSync(join(dir, 'Profile 3', 'Preferences'), JSON.stringify([{ extensions: { settings: {} } }]));
  writeFileSync(join(dir, 'Local State'), 'not json');
  const r = scrub(dir);
  expect([r.status, r.out]).toEqual([0, { ok: true, extensions: 0 }]);
  const text = readFileSync(join(dir, 'Default', 'Preferences'), 'utf8');
  expect(text).not.toContain(PLANTED);
  expect(JSON.parse(text)).toEqual({ extensions: { theme: {} } });
  for (const f of [join(dir, 'Profile 2', 'Preferences'), join(dir, 'Profile 3', 'Preferences'), join(dir, 'Local State')]) expect(existsSync(f)).toBe(false);
});

test('a Preferences that is not a regular file fails the scrub (the load is refused) rather than be left as it is', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pt-scrub-'));
  mkdirSync(join(dir, 'Default'));
  writeFileSync(join(dir, 'elsewhere.json'), JSON.stringify(prefs()));
  symlinkSync(join(dir, 'elsewhere.json'), join(dir, 'Default', 'Preferences'));
  const r = scrub(dir);
  expect(r.status).not.toBe(0);
  expect(r.err).toContain('is not a regular file');
  expect(read(join(dir, 'elsewhere.json')).extensions.settings[PLANTED]).toBeDefined();
});
