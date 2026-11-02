// flags.signups_paused is the live brake on self-serve signups: the env
// allowlist needs a release to change, this needs one config write. While it is
// on, GET /v1/auth/config must not advertise a form the gate will refuse.
import { test, expect, mock, afterAll } from 'bun:test';

const realConfig = { ...(await import('../config')) };
let paused = false;
mock.module('../config', () => ({ ...realConfig, signupsPaused: () => paused }));
const { authRoute } = await import('./auth');

const saved = { mode: process.env.PT_SIGNUP_MODE, list: process.env.PT_SIGNUP_DOMAIN_ALLOWLIST };
afterAll(() => {
  if (saved.mode === undefined) delete process.env.PT_SIGNUP_MODE; else process.env.PT_SIGNUP_MODE = saved.mode;
  if (saved.list === undefined) delete process.env.PT_SIGNUP_DOMAIN_ALLOWLIST; else process.env.PT_SIGNUP_DOMAIN_ALLOWLIST = saved.list;
});

const config = async () => {
  process.env.PT_SIGNUP_MODE = 'open';
  process.env.PT_SIGNUP_DOMAIN_ALLOWLIST = '';
  const r = await authRoute.request('/config');
  expect(r.status).toBe(200);
  return await r.json() as any;
};

test('open signups read as open while the brake is off', async () => {
  paused = false;
  const c = await config();
  expect(c.signupsOpen).toBe(true);
  expect(c.signupsPaused).toBe(false);
});

test('the brake closes them for the dashboard at once, env unchanged', async () => {
  paused = true;
  const c = await config();
  expect(c.signupsOpen).toBe(false);
  expect(c.signupsPaused).toBe(true);
  expect(c.signupMode).toBe('open');
});
