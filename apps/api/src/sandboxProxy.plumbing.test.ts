// The ptxp link redials its control connections after every platform restart;
// those upgrades must not reset a box's idle clock (prod 2026-10-28: an idle
// box's last_activity_at moved at 13:33:03, the instant its link reconnected,
// with no request of the user's anywhere). Anything else still counts.
import { test, expect } from 'bun:test';
import { isPlumbing, NOT_ACTIVITY_HEADER } from './sandboxProxy';

const req = (h: Record<string, string> = {}) => new Request('https://9100-abc.sbx.platinum.dev/link', { headers: h });

test('a link control connection says it is plumbing; a browser or a client that says nothing is activity', () => {
  expect(NOT_ACTIVITY_HEADER).toBe('x-pt-activity');
  expect(isPlumbing(req({ 'x-pt-activity': 'none' }))).toBe(true);
  expect(isPlumbing(req({ 'x-pt-activity': ' None ' }))).toBe(true);
  expect(isPlumbing(req())).toBe(false);
  expect(isPlumbing(req({ 'x-pt-activity': 'yes' }))).toBe(false);
});
