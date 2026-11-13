// Preview hostnames: flat on a single-region control plane (no PT_REGION), the
// region label on a regional one. Both must parse to the same sandbox on the
// control plane gateway and the host edge.
import { test, expect } from 'bun:test';
import { previewHostname, previewRegionLabel } from './previewHost';
import { matchSandboxHost, __resetSbxDomainForTests } from './sandboxProxy';
import { parseSandboxHost } from '../../edge/src/sandboxHost';

test('no PT_REGION on the control plane: no region label, whatever the sandbox region', () => {
  for (const r of ['eu-west', 'nl-ams', 'fr-par', 'us-east', 'not-a-dc', null, undefined]) {
    expect(previewRegionLabel(r, '')).toBe('');
  }
});

test('regional control plane: label is the public region of the sandbox datacenter', () => {
  expect(previewRegionLabel('eu-west', 'eu-west')).toBe('.eu-west');
  expect(previewRegionLabel('nl-ams', 'eu-west')).toBe('.eu-west');
  expect(previewRegionLabel('fr-par', 'eu-west')).toBe('.eu-west');
  expect(previewRegionLabel('us-east', 'eu-west')).toBe('.us-east');
});

test('regional control plane: unknown or missing region falls back to the flat shape', () => {
  expect(previewRegionLabel('not-a-dc', 'eu-west')).toBe('');
  expect(previewRegionLabel(null, 'eu-west')).toBe('');
  expect(previewRegionLabel(undefined, 'eu-west')).toBe('');
});

test('hostname shapes', () => {
  expect(previewHostname(8080, '01abc', '', 'sbx.example.com', '1.2.3.4')).toBe('8080-01abc.sbx.example.com');
  expect(previewHostname(8080, '01abc', '.eu-west', 'sbx.example.com', '1.2.3.4')).toBe('8080-01abc.eu-west.sbx.example.com');
  expect(previewHostname(8080, '01abc', '.eu-west', '', '1.2.3.4')).toBe('8080-01abc.1.2.3.4.nip.io');
});

test('both shapes parse to the same sandbox on the gateway and the edge', () => {
  const saved = process.env.PT_SBX_DOMAIN;
  process.env.PT_SBX_DOMAIN = 'sbx.example.com';
  __resetSbxDomainForTests();
  try {
    for (const label of ['', '.eu-west']) {
      const host = previewHostname(8080, '01abc', label, 'sbx.example.com', '1.2.3.4');
      expect(matchSandboxHost(host)).toEqual({ port: 8080, shortId: '01abc' });
      expect(parseSandboxHost(host)).toEqual({ port: 8080, shortId: '01abc' });
    }
    expect(matchSandboxHost('8080-01abc.sbx.other.com')).toBeNull();
  } finally {
    if (saved === undefined) delete process.env.PT_SBX_DOMAIN; else process.env.PT_SBX_DOMAIN = saved;
    __resetSbxDomainForTests();
  }
});
