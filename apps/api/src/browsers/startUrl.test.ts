// start_url (startUrl.ts): which URLs a create takes, the in-guest step's argv and answer, and
// that the step goes through the guest's CDP proxy like any client. The step itself runs against a
// real Chromium in startUrlGuardedSave.int.test.ts.

import { expect, test } from 'bun:test';
import { BROWSER_PORT, CHROMIUM_START_URL } from './image';
import { START_URL_MAX_LENGTH, START_URL_SCRIPT, START_URL_TIMEOUT_MS, startUrlAnswer, startUrlCmd, startUrlProblem } from './startUrl';

test('a create takes http and https URLs up to the cap, nothing else', () => {
  for (const u of ['https://example.com/', 'http://example.com:8080/login?next=%2Fa#top', 'https://accounts.example.com/signin?' + 'x'.repeat(3000)]) {
    expect(startUrlProblem(u)).toBeNull();
  }
  for (const u of ['ftp://example.com/', 'javascript:alert(1)', 'file:///etc/passwd', 'data:text/html,hi', 'chrome://settings', 'about:blank', 'example.com', '']) {
    expect(startUrlProblem(u)).not.toBeNull();
  }
  const long = 'https://example.com/?' + 'a'.repeat(START_URL_MAX_LENGTH);
  expect(startUrlProblem(long)).toContain(String(START_URL_MAX_LENGTH));
});

test('restricted CDP takes only the public web, by the restricted filter\'s own rule; full CDP takes a private address', () => {
  for (const u of ['http://127.0.0.1/', 'http://127.1/', 'http://0x7f000001/', 'http://10.0.0.1/', 'http://172.16.5.4/', 'http://192.168.1.1/',
    'http://169.254.169.254/latest/meta-data/', 'http://100.64.0.1/', 'http://localhost:3000/', 'http://app.localhost/', 'http://[::1]/',
    'http://[fd00::1]/', 'https://example.com:9222/json/version', 'http://0.0.0.0/']) {
    expect(startUrlProblem(u, 'restricted')).toMatch(/public web/);
    expect(startUrlProblem(u, 'full')).toBeNull();
    expect(startUrlProblem(u)).toBeNull();
  }
  for (const u of ['https://example.com/', 'http://93.184.216.34/', 'https://[2606:2800:220:1:248:1893:25c8:1946]/', 'https://example.com:8443/']) {
    expect(startUrlProblem(u, 'restricted')).toBeNull();
  }
});

test('the URL rides as its own argv entry with the budget, never inside a shell string', () => {
  const url = "https://example.com/a?b='$(id)'&c=`x`";
  expect(startUrlCmd(url)).toEqual(['node', '-e', START_URL_SCRIPT, url, String(START_URL_TIMEOUT_MS)]);
  expect(startUrlCmd(url, 5000)[4]).toBe('5000');
});

test('the step talks to the guest\'s CDP proxy, never Chromium\'s own port, and picks the start tab by its address', () => {
  // Through the proxy, the fingerprint's session and a restricted browser's filter apply to the navigation.
  expect(START_URL_SCRIPT).toContain(`ws://127.0.0.1:${BROWSER_PORT}/`);
  expect(START_URL_SCRIPT).not.toContain('9222');
  expect(START_URL_SCRIPT).toContain(`t.url === '${CHROMIUM_START_URL}'`);
  expect(START_URL_SCRIPT).toContain("call('Page.navigate', { url }, sessionId)");
  // It parses as a script.
  expect(() => new Function(START_URL_SCRIPT.replace(/process\.argv\.slice\(1\)/, '[]'))).not.toThrow();
});

test('the step\'s answer: committed, Chromium\'s reason, or why the step gave none', () => {
  expect(startUrlAnswer({ exit_code: 0, stdout: 'noise\n{"ok":true,"ms":87}\n' })).toEqual({ ok: true, ms: 87 });
  expect(startUrlAnswer({ exit_code: 1, stdout: '{"ok":false,"error":"net::ERR_NAME_NOT_RESOLVED"}\n' }))
    .toEqual({ ok: false, error: 'net::ERR_NAME_NOT_RESOLVED' });
  expect(startUrlAnswer({ exit_code: 137, stdout: '' })).toEqual({ ok: false, error: 'the step exited 137' });
  expect(startUrlAnswer({ error: 'guest unreachable' })).toEqual({ ok: false, error: 'the browser could not run the step (guest unreachable)' });
  expect(startUrlAnswer(null)).toEqual({ ok: false, error: 'the step exited without a status' });
  // A long reason is cut, never passed on whole.
  const long = startUrlAnswer({ exit_code: 1, stdout: JSON.stringify({ ok: false, error: 'x'.repeat(1000) }) });
  expect(!long.ok && long.error.length).toBe(300);
});
