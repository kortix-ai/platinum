// The peer-region watchdog's decisions, without a network (prod us-east
// 2026-11-19: the region's CP was off 95 min and nothing paged, because every
// us-east alert path runs on that CP).
import { test, expect, afterEach } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  verdictFrom, stepPeer, initialPeerState, peerTargets,
  PEER_DOWN_AFTER, PEER_REALERT_MS, type PeerVerdict,
} from './peerRegionWatch';

const MIN = 60_000;

test('a peer whose /health fails is unreachable', () => {
  expect(verdictFrom(false, null).verdict).toBe('unreachable');
});

test('a peer that answers but cannot place is cannot_place; partial outage is not paged', () => {
  const st = (s: string) => ({ components: [{ key: 'api', status: 'operational' }, { key: 'provisioning', status: s, detail: 'unable to place new sandboxes' }] });
  expect(verdictFrom(true, st('major_outage')).verdict).toBe('cannot_place');
  expect(verdictFrom(true, st('partial_outage')).verdict).toBe('ok');
  expect(verdictFrom(true, st('operational')).verdict).toBe('ok');
});

test('a status page that cannot compute (503 major_outage body) is cannot_place', () => {
  const v = verdictFrom(true, { overall: 'major_outage', error: 'statement timeout' });
  expect(v.verdict).toBe('cannot_place');
  expect(v.detail).toContain('statement timeout');
});

test('a healthy peer whose status page did not answer at all is not a placement outage', () => {
  expect(verdictFrom(true, null).verdict).toBe('ok');
});

function run(verdicts: PeerVerdict[], t0 = 0, every = MIN) {
  let s = initialPeerState();
  return verdicts.map((v, i) => {
    const r = stepPeer(s, v, t0 + i * every);
    s = r.next;
    return r.actions.map((a) => `${a.kind}:${a.verdict}`).join('+') || 'none';
  });
}

test('a peer down for good pages on the third check, once, not every minute', () => {
  const actions = run(Array(10).fill('unreachable'));
  expect(actions.indexOf('alert:unreachable')).toBe(PEER_DOWN_AFTER - 1);
  expect(actions.filter((a) => a === 'alert:unreachable').length).toBe(1);
});

test('a still-down peer is re-paged after the re-alert interval', () => {
  const n = PEER_REALERT_MS / MIN + PEER_DOWN_AFTER + 1;
  expect(run(Array(n).fill('unreachable')).filter((a) => a.startsWith('alert')).length).toBe(2);
});

test('a blip shorter than the threshold never pages', () => {
  expect(run(['unreachable', 'unreachable', 'ok', 'unreachable', 'ok']).some((a) => a.includes('alert'))).toBe(false);
});

test('THE INCIDENT: off, then up but unable to place — the second outage pages on its own third check', () => {
  const actions = run(['unreachable', 'unreachable', 'unreachable', 'unreachable',
    'cannot_place', 'cannot_place', 'cannot_place', 'cannot_place', 'ok']);
  expect(actions).toEqual(['none', 'none', 'alert:unreachable', 'none',
    'recovered:unreachable', 'none', 'alert:cannot_place', 'none', 'recovered:cannot_place']);
});

test('recovery is reported only for a verdict that paged', () => {
  expect(run(['unreachable', 'ok', 'cannot_place', 'ok'])).toEqual(['none', 'none', 'none', 'none']);
});

test('the page text carries no counts or durations (Sentry groups by message)', () => {
  const src = readFileSync(join(import.meta.dir, 'peerRegionWatch.ts'), 'utf8');
  const fn = src.slice(src.indexOf('function alertDetail'), src.indexOf('export function startPeerRegionWatch'));
  expect(fn).not.toMatch(/\$\{[^}]*(bad|mins|checks|since)[^}]*\}/);
});

const ENV = { ...process.env };
afterEach(() => { process.env = { ...ENV }; });

test('peerTargets skips our own region and uses PT_CP_PEER_ORIGINS', () => {
  process.env.PT_CP_PEER_ORIGINS = 'us-east=https://us-east.example.test/,eu-west=https://eu.example.test';
  process.env.PT_REGION = 'eu-west';
  const t = peerTargets();
  expect(t.find((p) => p.region === 'eu-west')).toBeUndefined();
  expect(t.find((p) => p.region === 'us-east')?.origin).toBe('https://us-east.example.test');
});

test('without PT_REGION it watches nothing (it could be watching itself)', () => {
  process.env.PT_CP_PEER_ORIGINS = 'us-east=https://us-east.example.test,eu-west=https://eu.example.test';
  delete process.env.PT_REGION;
  expect(peerTargets()).toEqual([]);
});
