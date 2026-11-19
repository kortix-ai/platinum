// The spend cap must never block a call that stops compute. Pausing a browser
// pauses its sandbox, so it passes the cap like a sandbox pause; everything
// that starts compute again stays gated.
import { expect, test } from 'bun:test';
import { spendReducingWrite } from './spendGatePolicy';

test('pausing a browser passes the spend cap', () => {
  expect(spendReducingWrite('POST', '/v1/browsers/brw_01ABC/pause')).toBe(true);
});

test('creating, resuming or minting for a browser stays gated', () => {
  for (const p of ['/v1/browsers', '/v1/browsers/brw_01ABC/resume', '/v1/browsers/brw_01ABC/cdp-url', '/v1/browsers/brw%2F1/pause']) {
    expect(spendReducingWrite('POST', p)).toBe(false);
  }
});
