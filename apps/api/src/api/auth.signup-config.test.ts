// GET /v1/auth/config must not advertise signups it will refuse.
//
// Prod on 2026-07-27 ran PT_SIGNUP_MODE=open with
// PT_SIGNUP_DOMAIN_ALLOWLIST=kortix.ai. The signup gate
// (auth/index.ts user.create.before) throws for every address outside that
// domain, but this endpoint reported `signupsOpen: true` because it only looked
// at the MODE. The dashboard renders its signup form off this response, so every
// non-kortix.ai visitor was shown a form that could only fail — with the API
// itself claiming signups were open.
//
// `signupsOpen` now means what a caller reads it to mean: a stranger can sign up.

import { test, expect, describe, afterEach } from 'bun:test';
import { authRoute } from './auth';

const ENV_KEYS = ['PT_SIGNUP_MODE', 'PT_SIGNUP_DOMAIN_ALLOWLIST'] as const;
const saved: Record<string, string | undefined> = {};
for (const k of ENV_KEYS) saved[k] = process.env[k];

afterEach(() => {
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

const config = async (mode?: string, allowlist?: string) => {
  if (mode === undefined) delete process.env.PT_SIGNUP_MODE;
  else process.env.PT_SIGNUP_MODE = mode;
  if (allowlist === undefined) delete process.env.PT_SIGNUP_DOMAIN_ALLOWLIST;
  else process.env.PT_SIGNUP_DOMAIN_ALLOWLIST = allowlist;
  const res = await authRoute.request('/config');
  expect(res.status).toBe(200);
  return await res.json() as any;
};

describe('GET /v1/auth/config — signup advertising', () => {
  test('open with NO allowlist → genuinely open', async () => {
    const c = await config('open', '');
    expect(c.signupsOpen).toBe(true);
    expect(c.signupDomains).toEqual([]);
  });

  test('THE PROD BUG: open + a domain allowlist is NOT open', async () => {
    const c = await config('open', 'kortix.ai');
    expect(c.signupsOpen).toBe(false);
    expect(c.signupDomains).toEqual(['kortix.ai']);
    // Mode is still reported truthfully — callers that care can see both.
    expect(c.signupMode).toBe('open');
  });

  test('the allowlist is published so a form can say who may sign up', async () => {
    const c = await config('open', 'kortix.ai, Example.COM ,');
    expect(c.signupDomains).toEqual(['kortix.ai', 'example.com']); // trimmed, lowercased, no blanks
    expect(c.signupsOpen).toBe(false);
  });

  test('closed / invite-only are never open, allowlist or not', async () => {
    expect((await config('closed', '')).signupsOpen).toBe(false);
    expect((await config('invite-only', '')).signupsOpen).toBe(false);
    expect((await config('invite-only', 'kortix.ai')).signupsOpen).toBe(false);
  });

  test('default (no mode set) with no allowlist is open', async () => {
    const c = await config(undefined, undefined);
    expect(c.signupsOpen).toBe(true);
    expect(c.signupDomains).toEqual([]);
  });
});
