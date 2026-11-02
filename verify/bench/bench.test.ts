// bun test verify/bench
import { expect, test } from 'bun:test';
import { flatten, parseResult } from './lib.ts';
import { GATES, gate, runnerGates } from './gates.ts';
import { SUITES, selectSuites } from './suites.ts';

test('RESULT is read on one line or pretty-printed, the last one wins', () => {
  expect(parseResult('noise\nRESULT {"a":1}\n')).toEqual({ a: 1 });
  expect(parseResult('RESULT {"a":1}\nRESULT {\n  "b": {"c": "}{\\""},\n  "d": [1, 2]\n}\ntrailing')).toEqual({ b: { c: '}{"' }, d: [1, 2] });
  expect(parseResult('no result here')).toBeNull();
  expect(parseResult('RESULT {"cut": ')).toBeNull();
});

test('flatten keeps numbers and booleans at dotted paths, arrays as length', () => {
  expect(flatten({ a: 1, b: { c: 2.5, d: true, e: 'x', f: null }, g: [1, 2, 3] })).toEqual({ a: 1, 'b.c': 2.5, 'b.d': 1, 'g.length': 3 });
});

test('gates compare with their operator; a missing value fails', () => {
  expect(gate(19, '<', 20).pass).toBe(true);
  expect(gate(20, '<', 20).pass).toBe(false);
  expect(gate(null, '==', 0).pass).toBe(false);
  expect(runnerGates({ parsed: false, fatal: null, cleanupErrors: 0 }).result_parsed.pass).toBe(false);
});

test('swarm-city gates scale with N and use the baseline', () => {
  const m = { 'launch.accepted': 704, 'built.n': 704, 'built.all_ms': 60_000, 'correctness.missing': 0, 'correctness.invalid': 0, 'share.node': 705, 'share.attachments': 705 };
  const g = GATES['swarm-city'](m, { params: { N: '704' }, raw: {}, baseline: () => 50_000 });
  expect(Object.values(g).every((x) => x.pass)).toBe(true);
  expect(g.built_all_ms.limit).toBe(75_000); // max(1.5x, +5 s)
  const slow = GATES['swarm-city']({ ...m, 'built.all_ms': 80_000, 'launch.accepted': 700 }, { params: { N: '704' }, raw: {}, baseline: () => 50_000 });
  expect(slow.built_all_ms.pass).toBe(false);
  expect(slow.launch_accepted.pass).toBe(false);
  const fresh = GATES['swarm-city'](m, { params: { N: '704' }, raw: {}, baseline: () => null });
  expect(fresh.built_all_ms).toMatchObject({ pass: true, advisory: true });
});

test('node-share and xnode hold the plan numbers', () => {
  const ns = GATES['node-share']({ 'one_way_upper_ms.p99': 21, 'rtt_ms.timeouts': 0, 'flock.ok': 1, 'content.mismatched.length': 0, node_children: 8, ok: 1 }, { params: { N: '8' }, raw: {}, baseline: () => null });
  expect(ns.one_way_p99_ms.pass).toBe(false);
  const base = { 'same_node_ms.p99': 15, 'cross_node_ms.p50': 1200, 'cross_node_ms.p99': 2000, converged: 1, 'lost.length': 0, 'duplicated.length': 0, 'contested.bad': 0, reader_missed: 0, ok: 1 };
  expect(GATES['node-share-xnode'](base, { params: { GATE: 'p2' }, raw: {}, baseline: () => null }).cross_node_p50_ms.pass).toBe(true);
  const p3 = GATES['node-share-xnode'](base, { params: { GATE: 'p3' }, raw: {}, baseline: () => null });
  expect(p3.cross_node_p50_ms.limit).toBe(50);
  expect(p3.cross_node_p99_ms.pass).toBe(false);
});

test('every suite has gates, ci excludes only chaos', () => {
  for (const s of SUITES) expect(GATES[s.name]).toBeDefined();
  expect(SUITES.filter((s) => !selectSuites('ci').includes(s)).map((s) => s.name)).toEqual(['node-share-chaos']);
  expect(() => selectSuites('nope')).toThrow();
});
