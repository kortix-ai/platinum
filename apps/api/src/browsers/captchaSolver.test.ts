// The solver adapter with a mock solver: task shapes, solutions, error mapping, and that the key is
// only ever sent to the configured URL and never appears in an error.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
  SolverError, __setSolverFetchForTests, createTask, priceKey, solutionOf, solverBalance, solverCode, solverConfigured, taskFor, taskResult,
} from './captchaSolver';
import { CaptchaBody, captchaSettingsFrom, ManualSolveBody } from './captchaBody';

const KEY = ['fake', 'solver', 'key'].join('-');
let sent: Array<{ url: string; body: any }> = [];
let reply: (url: string) => unknown = () => ({ errorId: 0 });
beforeEach(() => {
  process.env.PT_CAPTCHA_SOLVER_KEY = KEY; process.env.PT_CAPTCHA_SOLVER_URL = 'https://solver.invalid/';
  sent = [];
  __setSolverFetchForTests(async (url, init) => { sent.push({ url, body: JSON.parse(String(init.body)) }); return new Response(JSON.stringify(reply(url)), { status: 200 }); });
});
afterEach(() => { __setSolverFetchForTests(null); delete process.env.PT_CAPTCHA_SOLVER_KEY; delete process.env.PT_CAPTCHA_SOLVER_URL; });

describe('tasks', () => {
  test('each type maps to its task; IP-bound types take the exit proxy, others do not', () => {
    expect(taskFor({ type: 'turnstile', url: 'https://a.example/', sitekey: 'k', action: 'login' }, 'http://p:1')).toMatchObject({ websiteKey: 'k', metadata: { action: 'login' } });
    expect(taskFor({ type: 'turnstile', url: 'https://a.example/', sitekey: 'k' }, 'http://p:1')).not.toHaveProperty('proxy');
    expect(taskFor({ type: 'cloudflare_challenge', url: 'https://a.example/', user_agent: 'UA' }, 'http://p:1')).toMatchObject({ proxy: 'http://p:1', userAgent: 'UA' });
    expect(taskFor({ type: 'recaptcha_v2', url: 'https://a.example/', sitekey: 'k', invisible: true }, null)).toMatchObject({ isInvisible: true });
    expect(taskFor({ type: 'recaptcha_v3', url: 'https://a.example/', sitekey: 'k' }, null)).toMatchObject({ pageAction: 'verify' });
    expect(taskFor({ type: 'geetest', url: 'https://a.example/', version: 4, captcha_id: 'c' }, null)).toMatchObject({ captchaId: 'c' });
    expect(taskFor({ type: 'aws_waf', url: 'https://a.example/', aws_key: 'k', aws_iv: 'i', aws_context: 'c' }, 'http://p:1')).toMatchObject({ proxy: 'http://p:1', awsKey: 'k' });
  });
  test('solutions are normalised', () => {
    expect(solutionOf('turnstile', { token: 'T', userAgent: 'UA' })).toEqual({ token: 'T', user_agent: 'UA' });
    expect(solutionOf('recaptcha_v2', { gRecaptchaResponse: 'R' })).toEqual({ token: 'R' });
    expect(solutionOf('cloudflare_challenge', { cookies: { cf_clearance: 'C' } }).cookies).toEqual([{ name: 'cf_clearance', value: 'C' }]);
    expect(solutionOf('aws_waf', { cookie: 'aws-waf-token=W; Path=/' }).cookies).toEqual([{ name: 'aws-waf-token', value: 'W' }]);
    expect(() => solutionOf('turnstile', null)).toThrow(SolverError);
  });
  test('enterprise reCAPTCHA is priced on its own key', () => {
    expect(priceKey({ type: 'recaptcha_v2', enterprise: true })).toBe('recaptcha_v2_enterprise');
    expect(priceKey({ type: 'turnstile', enterprise: true })).toBe('turnstile');
  });
});

describe('the wire', () => {
  test('the key rides in the request body to the configured URL only, trailing slash trimmed', async () => {
    reply = () => ({ errorId: 0, taskId: 't9' });
    expect(await createTask({ type: 'turnstile', url: 'https://a.example/', sitekey: 'k' }, null)).toEqual({ taskId: 't9' });
    expect(sent[0].url).toBe('https://solver.invalid/createTask');
    expect(sent[0].body.clientKey).toBe(KEY);
    expect(solverConfigured()).toBe(true);
  });
  test('a task that answers at once returns its solution', async () => {
    reply = () => ({ errorId: 0, taskId: 't', status: 'ready', solution: { token: 'T' } });
    expect((await createTask({ type: 'turnstile', url: 'https://a.example/', sitekey: 'k' }, null)).solution).toEqual({ token: 'T' });
  });
  test('task states: processing, ready, failed', async () => {
    reply = () => ({ errorId: 0, status: 'processing' });
    expect(await taskResult('turnstile', 't')).toEqual({ status: 'processing' });
    reply = () => ({ errorId: 0, status: 'ready', solution: { token: 'T' } });
    expect(await taskResult('turnstile', 't')).toEqual({ status: 'ready', solution: { token: 'T' } });
    reply = () => ({ errorId: 0, status: 'failed' });
    expect((await taskResult('turnstile', 't')).status).toBe('failed');
  });
  test('errors map to Platinum\'s codes and never carry the key or the provider text', async () => {
    for (const [raw, code] of [['ERROR_ZERO_BALANCE', 'solver_out_of_balance'], ['ERROR_KEY_DENIED_ACCESS', 'solver_unavailable'],
      ['ERROR_CAPTCHA_UNSOLVABLE', 'captcha_unsolvable'], ['ERROR_PROXY_BANNED', 'exit_banned'], ['SOMETHING_NEW', 'solver_unavailable']] as const) {
      expect(solverCode(raw)).toBe(code);
      reply = () => ({ errorId: 1, errorCode: raw, errorDescription: `secret ${KEY}` });
      const e = await createTask({ type: 'turnstile', url: 'https://a.example/', sitekey: 'k' }, null).catch((x) => x);
      expect(e).toBeInstanceOf(SolverError);
      expect(e.code).toBe(code);
      expect(e.message).not.toContain(KEY);
    }
  });
  test('a network failure is solver_unavailable; an unconfigured installation says so', async () => {
    __setSolverFetchForTests(async () => { throw new Error('ECONNREFUSED'); });
    expect((await solverBalance().catch((e) => e)).code).toBe('solver_unavailable');
    delete process.env.PT_CAPTCHA_SOLVER_KEY;
    expect(solverConfigured()).toBe(false);
    expect((await createTask({ type: 'turnstile', url: 'https://a.example/', sitekey: 'k' }, null).catch((e) => e)).code).toBe('solver_unavailable');
  });
  test('balance is a number or an error', async () => {
    reply = () => ({ errorId: 0, balance: 7.25 });
    expect(await solverBalance()).toBe(7.25);
    reply = () => ({ errorId: 0 });
    expect((await solverBalance().catch((e) => e)).code).toBe('solver_unavailable');
  });
});

describe('what the API takes', () => {
  test('captcha create body: modes, caps, no extras; "off" is no settings', () => {
    expect(captchaSettingsFrom(CaptchaBody.parse({ solve: 'off' }))).toBeNull();
    expect(captchaSettingsFrom(CaptchaBody.parse({ solve: 'auto', max_solves: 5, max_spend_usd: 0.25, share_custom_proxy: true })))
      .toEqual({ solve: 'auto', max_solves: 5, max_spend_micros: 250_000, share_custom_proxy: true });
    expect(CaptchaBody.safeParse({ solve: 'sometimes' }).success).toBe(false);
    expect(CaptchaBody.safeParse({ solve: 'auto', max_solves: 0 }).success).toBe(false);
    expect(CaptchaBody.safeParse({ solve: 'auto', key: 'x' }).success).toBe(false);
  });
  test('manual solve body', () => {
    expect(ManualSolveBody.safeParse({ type: 'recaptcha_v3', action: 'login' }).success).toBe(true);
    expect(ManualSolveBody.safeParse({ type: 'nope' }).success).toBe(false);
  });
});
