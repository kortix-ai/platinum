// A single failing provider must not stop delivery: a suspended account used to
// drop every invite while the API still answered 200.
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { sendEmail } from './client';

const realFetch = globalThis.fetch;
const saved = { ...process.env };
let calls: string[] = [];

function stubFetch(byHost: Record<string, () => Response>) {
  globalThis.fetch = (async (url: string) => {
    const host = new URL(url).host;
    calls.push(host);
    return byHost[host]();
  }) as any;
}

beforeEach(() => {
  calls = [];
  delete process.env.RESEND_API_KEY;
  delete process.env.MAILTRAP_API_TOKEN;
});
afterEach(() => {
  globalThis.fetch = realFetch;
  process.env = { ...saved };
});

const args = { to: 'a@example.com', subject: 's', html: '<p>h</p>' };

test('falls through to Mailtrap when Resend refuses', async () => {
  process.env.RESEND_API_KEY = 're_test';
  process.env.MAILTRAP_API_TOKEN = 'mt_test';
  stubFetch({
    'api.resend.com': () => new Response('{"message":"domain not verified"}', { status: 403 }),
    'send.api.mailtrap.io': () => new Response('{"success":true}', { status: 200 }),
  });
  const r = await sendEmail(args);
  expect(r).toMatchObject({ sent: true, provider: 'mailtrap' });
  expect(calls).toEqual(['api.resend.com', 'send.api.mailtrap.io']);
});

test('stops at the first provider that accepts', async () => {
  process.env.RESEND_API_KEY = 're_test';
  process.env.MAILTRAP_API_TOKEN = 'mt_test';
  stubFetch({ 'api.resend.com': () => new Response('{"id":"x"}', { status: 200 }) } as any);
  expect(await sendEmail(args)).toMatchObject({ sent: true, provider: 'resend' });
  expect(calls).toEqual(['api.resend.com']);
});

test('reports the last failure when every provider fails', async () => {
  process.env.RESEND_API_KEY = 're_test';
  process.env.MAILTRAP_API_TOKEN = 'mt_test';
  stubFetch({
    'api.resend.com': () => new Response('down', { status: 500 }),
    'send.api.mailtrap.io': () => new Response('{"errors":["Account is banned"]}', { status: 403 }),
  });
  expect(await sendEmail(args)).toMatchObject({ sent: false, status: 403, provider: 'mailtrap' });
});

test('no provider configured is a skip, not a failure', async () => {
  expect(await sendEmail(args)).toEqual({ sent: false, skipped: true });
});

test('a mail with a key: the provider gets the key, and one it took before counts as sent', async () => {
  process.env.RESEND_API_KEY = 're_test';
  process.env.MAILTRAP_API_TOKEN = 'mt_test';
  const keys: (string | null)[] = [];
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    calls.push(new URL(url).host);
    keys.push(new Headers(init.headers).get('idempotency-key'));
    return new Response('{"name":"invalid_idempotent_request"}', { status: 409 });
  }) as any;
  expect(await sendEmail({ ...args, idempotencyKey: 'app-alert/1' })).toMatchObject({ sent: true, provider: 'resend' });
  expect(keys).toEqual(['app-alert/1']);
  expect(calls).toEqual(['api.resend.com']);
});
