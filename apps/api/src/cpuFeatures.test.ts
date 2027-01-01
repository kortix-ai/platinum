import { expect, test } from 'bun:test';
import { cpuFeaturesCompatReason, cpuFeaturesMissing, cpuFeaturesOf } from './cpuFeatures';
import { migrationCompatReason } from './migration';

// The rig hosts of 2026-11-02 (AMD EPYC 4245P): 6.8.0-88 offers RDSEED, 6.8.0-139 does not.
const OLD = { '0x1.0.ecx': 0xf6d83203, '0x7.0.eax': 1, '0x7.0.ebx': 0xf1bf07ab, '0x40000000.0.eax': 0x40000001 };
const NEW = { ...OLD, '0x7.0.ebx': 0xf1bb07ab };
const h = (id: string, cpuFeatures?: unknown, kernelRelease?: string) =>
  ({ id, family: 'amd-grado-eu-west', region: 'eu-west', metadata: cpuFeatures === undefined ? {} : { cpuFeatures, kernelRelease } });

test('THE RIG CASE: an image from the RDSEED kernel does not restore on the kernel without it, and names the bit', () => {
  expect(cpuFeaturesMissing(OLD, NEW)).toEqual(['0x7.0.ebx bit 18 (rdseed)']);
  const why = cpuFeaturesCompatReason(h('jang', OLD, '6.8.0-88-generic'), h('allen-metal', NEW, '6.8.0-139-generic'));
  expect(why).toContain('0x7.0.ebx bit 18 (rdseed)');
  expect(why).toContain('6.8.0-139-generic');
  // The other direction is a subset: it restores (and did, on the rig).
  expect(cpuFeaturesMissing(NEW, OLD)).toEqual([]);
  expect(cpuFeaturesCompatReason(h('allen-metal', NEW), h('jang', OLD))).toBeNull();
});

test('the migrate gate refuses the same pair, on top of the family it already compared', () => {
  expect(migrationCompatReason(h('jang', OLD), h('allen-metal', NEW))).toContain('cross-kernel migration refused');
  expect(migrationCompatReason(h('allen-metal', NEW), h('jang', OLD))).toBeNull();
});

test('a host that reports nothing is not judged (an agent from before the report)', () => {
  expect(cpuFeaturesMissing(OLD, null)).toBeNull();
  expect(cpuFeaturesMissing(null, NEW)).toBeNull();
  expect(cpuFeaturesCompatReason(h('a', OLD), h('b'))).toBeNull();
  expect(cpuFeaturesOf({ cpuFeatures: 'x' })).toBeNull();
  expect(cpuFeaturesOf({ cpuFeatures: { '0x7.0.ebx': -1, junk: 3 } })).toBeNull();
});

test('a register the target does not list reads as zero; the "not greater" leaves compare as numbers', () => {
  expect(cpuFeaturesMissing({ '0x7.1.eax': 0x30 }, { '0x7.0.ebx': 1 })).toEqual(['0x7.1.eax bits 4, 5']);
  expect(cpuFeaturesMissing({ '0x7.0.eax': 2 }, { '0x7.0.eax': 1 })).toEqual(['0x7.0.eax 2 > 1']);
  expect(cpuFeaturesMissing({ '0x7.0.ebx': 0x8000_0000 }, { '0x7.0.ebx': 0x8000_0000 })).toEqual([]);
  expect(cpuFeaturesMissing({ '0x7.0.ebx': 0x8000_0000 }, { '0x7.0.ebx': 0 })).toEqual(['0x7.0.ebx bit 31']);
});
