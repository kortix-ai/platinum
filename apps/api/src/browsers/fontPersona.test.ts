// The Windows font sets (fontPersona.ts): what the fontconfig file says, and which fingerprint
// gets which. guest/fonts.e2e.test.ts runs it in a real Chromium.
import { expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FONT_SETS, FONTS_ENV, HIDDEN, SYSTEM_FONT, WINDOWS_11_FONTS, WINDOWS_FONTS, fontSetFor, windowsFontConfig } from './fontPersona';
import { fingerprintEnv, fingerprintFor } from './fingerprint';

const matches = (xml: string) => [...xml.matchAll(/<match target="pattern">(.*?)<\/match>/g)].map((m) => m[1]);

test('every Windows family keeps its name; every other name is hidden first, then the stand-ins apply', () => {
  for (const win11 of [false, true]) {
    const xml = windowsFontConfig(win11);
    const [hide, ...stand] = matches(xml);
    // The hide rule: the first family is none of the kept names, and it is replaced as a whole.
    const kept = [...hide.matchAll(/<test qual="first" name="family" compare="not_eq"><string>([^<]*)<\/string><\/test>/g)].map((m) => m[1]);
    for (const [w] of [...WINDOWS_FONTS, ...(win11 ? WINDOWS_11_FONTS : [])]) expect(kept).toContain(w);
    for (const g of ['sans-serif', 'serif', 'monospace', 'cursive', 'fantasy', 'system-ui']) expect(kept).toContain(g);
    expect(hide).toContain(`<edit name="family" mode="assign_replace" binding="strong"><string>${HIDDEN[0]}</string><string>${HIDDEN[1]}</string></edit>`);
    // Each stand-in replaces only the first family, and only for its Windows name.
    const rules = stand.map((m) => /^<test qual="first" name="family" compare="eq"><string>([^<]*)<\/string><\/test><edit name="family" mode="assign" binding="strong"><string>([^<]*)<\/string><\/edit>$/.exec(m)!.slice(1));
    expect(rules).toEqual([...WINDOWS_FONTS, ...(win11 ? WINDOWS_11_FONTS : [])].filter(([, s]) => s).map(([w, s]) => [w, s!]));
    // The system's rules come after ours: they see the family our rules left.
    expect(xml.indexOf('<include ignore_missing="no">/etc/fonts/fonts.conf</include>')).toBeGreaterThan(xml.lastIndexOf('</match>'));
  }
  // Chromium's UI font (CSS system-ui) is a Windows family the file stands in for: found by name.
  expect(SYSTEM_FONT).toBe('Segoe UI');
  expect(WINDOWS_FONTS.find(([w]) => w === SYSTEM_FONT)?.[1]).toBeTruthy();
  // Windows 11's own families only in its set: creepjs reads Segoe Fluent Icons as Windows 11.
  expect(windowsFontConfig(false)).not.toContain('Segoe Fluent Icons');
  expect(windowsFontConfig(true)).toContain('Segoe Fluent Icons');
});

test('no two Windows families share a stand-in, and none stands in as a hidden name', () => {
  // A page that draws each family on a canvas keeps only the distinct drawings (pixelscan), so two
  // families on one face read as one family missing.
  const used = [...WINDOWS_FONTS, ...WINDOWS_11_FONTS].map(([, s]) => s).filter((s): s is string => !!s);
  expect(new Set(used).size).toBe(used.length);
  expect(used).not.toContain(HIDDEN[0]);
  // The hidden name's own face is one no Windows family is asked for as, so asking for a hidden
  // name never yields a face some Windows family also yields... except the one symbol face.
  expect(used.filter((s) => s === HIDDEN[1])).toEqual(['D050000L']);
  // The first hidden family is one no face has.
  expect(HIDDEN[0]).toMatch(/^pt-/);
});

// fc-pattern -c applies the config's rules to a request and prints the families after them: what
// Chromium's fontconfig does before it matches (no installed face needed). Skipped without it.
const hasFcPattern = spawnSync('fc-pattern', ['--version']).error === undefined;
test.skipIf(!hasFcPattern)('fontconfig reads the file as meant: Windows names kept or stood in for, every other name hidden', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pt-fonts-'));
  try {
    const file = join(dir, 'fonts.conf');
    writeFileSync(file, windowsFontConfig(true));
    const after = (name: string) => {
      const r = spawnSync('fc-pattern', ['-c', name, '--format', '%{family}'], { env: { ...process.env, FONTCONFIG_FILE: file } });
      // A file fontconfig cannot parse says so on stderr and is not applied.
      expect(String(r.stderr)).toBe('');
      return String(r.stdout).split(',');
    };
    for (const linux of ['Ubuntu', 'DejaVu Sans', 'Liberation Sans', 'Noto Sans', 'Lato', 'Cantarell', 'Arimo', 'Noto Color Emoji']) {
      expect(after(linux).slice(0, 2)).toEqual([...HIDDEN]);
    }
    expect(after('Segoe UI')[0]).toBe('Noto Sans');
    expect(after('Consolas')[0]).toBe('DejaVu Sans Mono');
    expect(after('segoe ui')[0]).toBe('Noto Sans'); // fontconfig compares families ignoring case and blanks
    for (const kept of ['Arial', 'Times New Roman', 'Courier New', 'Calibri', 'Cambria']) expect(after(kept)[0]).toBe(kept);
    // A generic family is never hidden (the system's rules put their preferred face first).
    // (fc-pattern reads a name as fontconfig's name syntax, where '-' starts a size: escaped here.)
    for (const generic of ['sans\\-serif', 'monospace', 'serif', 'system\\-ui', 'sans']) expect(after(generic)).not.toContain(HIDDEN[0]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a Windows fingerprint names its font set in the create env; Linux and macOS have none', () => {
  // platformVersion 13 and up is Windows 11 (fingerprint.ts OS.windows).
  expect(fontSetFor({ platform: 'windows', uaMetadata: { platformVersion: '19.0.0' } })).toBe('windows-11');
  expect(fontSetFor({ platform: 'windows', uaMetadata: { platformVersion: '15.0.0' } })).toBe('windows-11');
  expect(fontSetFor({ platform: 'windows', uaMetadata: { platformVersion: '10.0.0' } })).toBe('windows');
  expect(fontSetFor({ platform: 'linux', uaMetadata: { platformVersion: '' } })).toBeNull();
  expect(fontSetFor({ platform: 'mac', uaMetadata: { platformVersion: '15.5.0' } })).toBeNull();
  const seen = new Set<string>();
  for (let i = 0; i < 60; i++) {
    const fp = fingerprintFor(`fonts-${i}`, { platform: 'windows' });
    const env = fingerprintEnv(fp);
    expect(FONT_SETS).toContain(env[FONTS_ENV] as (typeof FONT_SETS)[number]);
    expect(env[FONTS_ENV]).toBe(Number(fp.uaMetadata.platformVersion.split('.')[0]) >= 13 ? 'windows-11' : 'windows');
    seen.add(env[FONTS_ENV]);
  }
  expect([...seen].sort()).toEqual(['windows', 'windows-11']);
  for (const platform of ['linux', 'mac'] as const) expect(fingerprintEnv(fingerprintFor('fonts', { platform }))).not.toHaveProperty(FONTS_ENV);
});
