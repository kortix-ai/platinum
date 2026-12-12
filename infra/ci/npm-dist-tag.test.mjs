import { expect, test } from 'bun:test';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { compare, distTag, registryLatest } from './npm-dist-tag.mjs';

const HERE = import.meta.dir;
const SCRIPT = join(HERE, 'npm-dist-tag.mjs');
const WORKFLOW = join(HERE, '..', '..', '.github', 'workflows', 'release-sdks.yml');

test('an older line never takes latest; the newest version does, as before', () => {
  expect(distTag('0.10.2', '0.12.0')).toBe('latest-0.10');   // the backport case
  expect(distTag('0.13.0', '0.12.0')).toBe('latest');
  expect(distTag('0.12.0', '0.12.0')).toBe('latest');        // a re-run of the same version
  expect(distTag('1.0.0', '0.12.0')).toBe('latest');
  expect(distTag('1.4.9', '2.0.0')).toBe('latest-1.4');
  expect(distTag('0.12.1', '0.12.0')).toBe('latest');
  expect(distTag('0.1.0', null)).toBe('latest');             // never published: as before
});

test('versions compare as numbers, not text', () => {
  expect(distTag('0.10.10', '0.10.9')).toBe('latest');
  expect(distTag('0.9.0', '0.10.0')).toBe('latest-0.9');
  expect(compare('0.10.0', '0.9.9')).toBeGreaterThan(0);
  expect(compare('2.0.0', '10.0.0')).toBeLessThan(0);
});

test('a prerelease sorts below its release; one above latest keeps today\'s behaviour', () => {
  expect(compare('0.13.0-rc.1', '0.13.0')).toBeLessThan(0);
  expect(compare('0.13.0-rc.2', '0.13.0-rc.10')).toBeLessThan(0);
  expect(compare('0.13.0-alpha', '0.13.0-alpha.1')).toBeLessThan(0);
  expect(distTag('0.12.0-rc.1', '0.12.0')).toBe('latest-0.12');
  expect(distTag('0.13.0-rc.1', '0.12.0')).toBe('latest');
});

test('every tag it picks is one npm accepts: latest, or latest-<major>.<minor> (never a semver range like v0.10)', () => {
  for (const [v, l] of [['0.10.2', '0.12.0'], ['3.1.0', '4.0.0'], ['0.13.0', '0.12.0']]) {
    expect(distTag(v, l)).toMatch(/^latest(-\d+\.\d+)?$/);
  }
});

test('a version that is not plain semver is refused', () => {
  expect(() => distTag('v0.10.2', '0.12.0')).toThrow(/not a semver/);
  expect(() => distTag('0.10', '0.12.0')).toThrow(/not a semver/);
});

const ran = (status, stdout = '', stderr = '') => () => ({ status, stdout, stderr });

test('the registry read: a version, none for a package npm never saw, and a stop on anything else', () => {
  expect(registryLatest('@platinum-dev/sdk', ran(0, '"0.12.0"\n'))).toBe('0.12.0');
  expect(registryLatest('@platinum-dev/new', ran(1, '', 'npm error code E404\nnpm error 404 Not Found'))).toBeNull();
  expect(registryLatest('@platinum-dev/sdk', ran(0, ''))).toBeNull();
  expect(() => registryLatest('@platinum-dev/sdk', ran(1, '', 'npm error code ETIMEDOUT'))).toThrow(/failed/);
  expect(() => registryLatest('@platinum-dev/sdk', ran(0, '{"oops":1}'))).toThrow(/unexpected/);
  expect(() => registryLatest('@platinum-dev/sdk', () => ({ error: new Error('spawn npm ENOENT') }))).toThrow(/ENOENT/);
});

// The script as the workflow runs it, with a stand-in `npm` first on PATH.
function runWithNpm(npmScript, args) {
  const dir = mkdtempSync(join(tmpdir(), 'npm-dist-tag-'));
  try {
    writeFileSync(join(dir, 'npm'), `#!/bin/sh\n${npmScript}\n`);
    chmodSync(join(dir, 'npm'), 0o755);
    return spawnSync(process.execPath, [SCRIPT, ...args], {
      encoding: 'utf8', env: { ...process.env, PATH: `${dir}:${process.env.PATH}` },
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('the script prints the tag the publish step uses', () => {
  const older = runWithNpm(`echo '"0.12.0"'`, ['@platinum-dev/sdk', '0.10.2']);
  expect(older.status).toBe(0);
  expect(older.stdout.trim()).toBe('latest-0.10');
  const newer = runWithNpm(`echo '"0.12.0"'`, ['@platinum-dev/sdk', '0.13.0']);
  expect(newer.stdout.trim()).toBe('latest');
});

test('the script fails the release when the registry cannot be read, instead of guessing latest', () => {
  const r = runWithNpm(`echo 'npm error code E500' >&2; exit 1`, ['@platinum-dev/sdk', '0.10.2']);
  expect(r.status).toBe(1);
  expect(r.stdout.trim()).toBe('');
  expect(r.stderr).toContain('::error::');
});

test('release-sdks.yml publishes under the picked tag, and a dry run shows it', () => {
  const yml = readFileSync(WORKFLOW, 'utf8');
  const npmJob = yml.slice(yml.indexOf('\n  npm:\n'), yml.indexOf('\n  pypi:\n'));
  const pick = npmJob.indexOf('infra/ci/npm-dist-tag.mjs');
  const publish = npmJob.indexOf('run: npm publish');
  expect(pick).toBeGreaterThan(0);
  expect(publish).toBeGreaterThan(pick);
  expect(npmJob).toContain('DIST_TAG: ${{ steps.disttag.outputs.tag }}');
  expect(npmJob).toMatch(/npm publish \$PROVENANCE --access public --tag "\$DIST_TAG"/);
  // The pick runs on dry runs too (no publish gate on it), so a dispatch with dry_run shows the tag.
  const step = npmJob.slice(npmJob.lastIndexOf('- name:', pick), pick);
  expect(step).toContain('id: disttag');
  expect(step).not.toContain("publish == 'true'");
});
