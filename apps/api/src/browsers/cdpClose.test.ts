// browsers/cdpClose.ts without a database: the port a stop closes is the browser image's CDP port,
// and only a sandbox the browsers service tagged counts as a browser's.
import { test, expect } from 'bun:test';
import { CDP_PORT, STOP_CLOSE, isBrowserSandbox } from './cdpClose';
import { BROWSER_PORT } from './image';

test('the port a stop closes is the one the browser serves CDP on', () => {
  expect(CDP_PORT).toBe(BROWSER_PORT);
});

test('the close reason fits a WebSocket close frame (123 bytes)', () => {
  expect(new TextEncoder().encode(STOP_CLOSE.reason).length).toBeLessThanOrEqual(123);
});

test('a browser sandbox is one whose metadata carries the browser_id tag, and nothing else is', () => {
  expect(isBrowserSandbox({ browser_id: 'brw_01' })).toBe(true);
  expect(isBrowserSandbox({ browser_id: 'brw_01', exposures: {} })).toBe(true);
  for (const m of [null, undefined, {}, { browser_id: 1 }, { browser_id: null }, { browser_profile_id: 'bpf_1' }, 'brw_01', []]) {
    expect(isBrowserSandbox(m)).toBe(false);
  }
});
