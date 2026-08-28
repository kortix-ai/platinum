import { afterEach, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { hostAgentCarriesSourceVersion, installArtifactVersionError } from './hostInstallArtifact';

const roots: string[] = [];
afterEach(() => { while (roots.length) rmSync(roots.pop()!, { recursive: true, force: true }); });

function fakeAgent(version: string): string {
  const root = mkdtempSync(join(tmpdir(), 'pt-install-artifact-'));
  roots.push(root);
  const path = join(root, 'host-agent');
  writeFileSync(path, Buffer.concat([Buffer.from([0, 1, 2, 0]), Buffer.from(version), Buffer.from([0, 255, 0])]));
  return path;
}

test('accepts only one exact response, archive, and embedded agent SHA', () => {
  const expected = 'git:0123456789ab';
  const agentPath = fakeAgent(expected);
  expect(hostAgentCarriesSourceVersion(agentPath, expected)).toBe(true);
  expect(installArtifactVersionError({ expected, response: expected, archive: expected, agentPath })).toBeNull();
  expect(installArtifactVersionError({ expected, response: 'git:ffffffffffff', archive: expected, agentPath })).toBe('response-version-mismatch');
  expect(installArtifactVersionError({ expected, response: expected, archive: 'git:ffffffffffff', agentPath })).toBe('archive-version-mismatch');
  expect(installArtifactVersionError({ expected, response: expected, archive: expected, agentPath: fakeAgent('git:ffffffffffff') })).toBe('agent-version-mismatch');
});

test('accepts an exact dirty development stamp but rejects ambiguous binaries', () => {
  const dirty = 'git:0123456789ab-dirty';
  expect(hostAgentCarriesSourceVersion(fakeAgent(dirty), dirty)).toBe(true);
  expect(hostAgentCarriesSourceVersion(fakeAgent(`git:0123456789ab\0git:ffffffffffff`), 'git:0123456789ab')).toBe(false);
});

test('rejects non-release, short, and substring-only stamps', () => {
  for (const version of ['dev', 'boot:20260828', 'git:0123456']) {
    expect(hostAgentCarriesSourceVersion(fakeAgent(version), version)).toBe(false);
  }
  expect(hostAgentCarriesSourceVersion(fakeAgent('prefix-git:0123456789ab-suffix'), 'git:0123456789ab')).toBe(false);
  expect(hostAgentCarriesSourceVersion(fakeAgent('git:0123456789ab-dirty'), 'git:0123456789ab')).toBe(false);
  expect(hostAgentCarriesSourceVersion(fakeAgent('git:0123456789ac'), 'git:0123456789ab')).toBe(false);
});
