// A 401 signs the dashboard out only when the session is really gone.
// sessionGone / trackCredentialChange are cut out of app/dashboard/page.tsx (an
// @ts-nocheck SPA the test cannot import whole) and run against a stubbed fetch.
//
// Prod 2026-10-30: change-password took 2 s under DB load; a Billing poll sent
// with the just-revoked cookie got a 401 inside that window, and the dashboard
// dropped a signed-in user to the login gate.
import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';

const source = readFileSync(new URL('../app/dashboard/page.tsx', import.meta.url), 'utf8');
const block = source.slice(source.indexOf('let credentialChange = null;'), source.indexOf('// ── API wrapper'));
const load = () => new Function('API', block + '; return { sessionGone, trackCredentialChange };')('');
const reply = (status) => async () => ({ status });

test('a 401 confirmed by /v1/auth/me signs out; a 200 does not', async () => {
  const { sessionGone } = load();
  expect(await sessionGone(reply(401))).toBe(true);
  expect(await sessionGone(reply(200))).toBe(false);
});

test('a probe that cannot reach the API is not a sign-out', async () => {
  const { sessionGone } = load();
  expect(await sessionGone(async () => { throw new TypeError('network'); })).toBe(false);
  expect(await sessionGone(reply(503))).toBe(false);
});

test('a 401 during a password change waits for it, then checks with the new cookie', async () => {
  const { sessionGone, trackCredentialChange } = load();
  let land;
  const change = trackCredentialChange(new Promise((r) => { land = r; }));
  let cookie = 'old';
  const probes = [];
  const probe = async () => { probes.push(cookie); return { status: cookie === 'old' ? 401 : 200 }; };
  const verdict = sessionGone(probe);           // the stale poll's 401 arrives mid-change
  await Bun.sleep(5);
  expect(probes).toEqual([]);                   // nothing is probed while the change is in flight
  cookie = 'new'; land({ ok: true });            // the response lands and sets the new cookie
  await change;
  expect(await verdict).toBe(false);
  expect(probes).toEqual(['new']);
});

test('a failed password change still lets the probe run', async () => {
  const { sessionGone, trackCredentialChange } = load();
  trackCredentialChange(Promise.reject(new Error('400'))).catch(() => {});
  expect(await sessionGone(reply(401))).toBe(true);
});

test('concurrent 401s share one probe', async () => {
  const { sessionGone } = load();
  let calls = 0;
  const probe = async () => { calls++; await Bun.sleep(5); return { status: 200 }; };
  expect(await Promise.all([sessionGone(probe), sessionGone(probe), sessionGone(probe)])).toEqual([false, false, false]);
  expect(calls).toBe(1);
});

test('the dashboard routes 401s and password changes through them', () => {
  expect(source).toContain('const onAuthFail = useCallback(() => { sessionGone().then((gone) => { if (gone) setSessionAuthed(false); }); }, []);');
  // The page hands trackCredentialChange to the Account tab, which wraps its change-password request in it.
  expect(source).toContain("body = h(AccountTab, { api, me, onLogout: logout, onRefreshMe: refreshMe, theme: resolvedTheme, onSetTheme: setTheme, fileToAvatarDataUrl, trackCredentialChange })");
  const account = readFileSync(new URL('../app/dashboard/AccountTab.tsx', import.meta.url), 'utf8');
  const change = account.slice(account.indexOf('function PasswordRow'), account.indexOf('function PasswordRow') + 1600);
  expect(change).toContain("trackCredentialChange(fetch('/api/auth/change-password'");
});
