// The peer-region watchdog's decisions, without a network (prod us-east
// 2026-11-19: the region's CP was off 95 min and nothing paged, because every
// us-east alert path runs on that CP).
import { test, expect, afterEach } from 'bun:test';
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

test('a healthy peer whose status page did not answer is not a placement outage', () => {
  expect(verdictFrom(true, null).verdict).toBe('ok');
});

function run(verdicts: PeerVerdict[], t0 = 0, every = MIN) {
  let s = initialPeerState();
  return verdicts.map((v, i) => {
    const r = stepPeer(s, v, t0 + i * every);
    s = r.next;
    return r.action;
  });
}

test('THE INCIDENT: a peer down for good pages on the third check, once, not every minute', () => {
  const actions = run(Array(10).fill('unreachable'));
  expect(actions.indexOf('alert')).toBe(PEER_DOWN_AFTER - 1);
  expect(actions.filter((a) => a === 'alert').length).toBe(1);
});

test('a still-down peer is re-paged after the re-alert interval', () => {
  const n = PEER_REALERT_MS / MIN + PEER_DOWN_AFTER + 1;
  const actions = run(Array(n).fill('unreachable'));
  expect(actions.filter((a) => a === 'alert').length).toBe(2);
});

test('a blip shorter than the threshold never pages', () => {
  expect(run(['unreachable', 'unreachable', 'ok', 'unreachable', 'ok'])).not.toContain('alert');
});

test('recovery after a page is reported once, and a later outage pages again', () => {
  const actions = run(['unreachable', 'unreachable', 'unreachable', 'ok', 'ok', 'cannot_place', 'cannot_place', 'cannot_place']);
  expect(actions).toEqual(['none', 'none', 'alert', 'recovered', 'none', 'none', 'none', 'alert']);
});

const ENV = { ...process.env };
afterEach(() => { process.env = { ...ENV }; });

test('peerTargets skips our own region and uses PT_CP_PEER_ORIGINS', () => {
  process.env.PT_CP_PEER_ORIGINS = 'us-east=https://us-east.example.test/,eu-west=https://eu.example.test';
  process.env.PT_REGION = 'eu-west';
  const t = peerTargets();
  expect(t.find((p) => p.region === 'eu-west')).toBeUndefined();
  const us = t.find((p) => p.region === 'us-east');
  expect(us?.origin).toBe('https://us-east.example.test');
});
