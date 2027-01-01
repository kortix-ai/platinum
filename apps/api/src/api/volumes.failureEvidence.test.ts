import { afterAll, expect, test } from 'bun:test';
import { Hono } from 'hono';
import * as Sentry from '@sentry/bun';
import { REGISTRY } from '../config';
import { flushSentry, initObservability } from '../observability';
import { GatewayError } from '../vol/gateway';
import { VolConflict } from '../vol/volConflict';
import { fail } from './volumes';

const events: Record<string, unknown>[] = [];
const sink = Bun.serve({ port: 0, async fetch(req) {
  const lines = (await req.text()).split('\n');
  for (let i = 1; i + 1 < lines.length; i += 2) {
    if (JSON.parse(lines[i] || '{}').type === 'event') events.push(JSON.parse(lines[i + 1]));
  }
  return new Response('ok');
} });
const key = 'flags.volume_failure_evidence';
const savedDsn = process.env.PT_SENTRY_DSN;
process.env.PT_SENTRY_DSN = `http://deadbeef@127.0.0.1:${sink.port}/1`;
initObservability({ release: 'volume-failure-test' });
afterAll(() => {
  if (REGISTRY[key]) REGISTRY[key].default = false;
  if (savedDsn === undefined) delete process.env.PT_SENTRY_DSN; else process.env.PT_SENTRY_DSN = savedDsn;
  sink.stop(true);
});
async function captured() { await flushSentry(5000); return events.splice(0); }

test('handled volume 500s report bounded private evidence without changing responses', async () => {
  expect(REGISTRY[key]?.default ?? false).toBe(false);
  let failure: Error = new GatewayError(500, 'internal', 'PRIVATE_MESSAGE', { secret: 'PRIVATE_EXTRA' });
  const app = new Hono();
  app.post('/PRIVATE_VOLUME/PRIVATE_UPLOAD', (c) => fail(c, failure));
  const answer = () => app.request('/PRIVATE_VOLUME/PRIVATE_UPLOAD?token=PRIVATE_QUERY', { method: 'POST' });
  expect((await answer()).status).toBe(500);
  expect(await captured()).toEqual([]);
  if (REGISTRY[key]) REGISTRY[key].default = true;
  Sentry.setUser({ id: 'PRIVATE_USER' });
  Sentry.setContext('private', { token: 'PRIVATE_CONTEXT' });
  Sentry.setExtra('private', 'PRIVATE_EXTRA');
  Sentry.setTag('private', 'PRIVATE_TAG');
  Sentry.addBreadcrumb({ message: 'PRIVATE_BREADCRUMB' });
  const response = await answer();
  expect(response.status).toBe(500);
  expect(await response.json()).toEqual({ error: 'PRIVATE_MESSAGE', code: 'internal', secret: 'PRIVATE_EXTRA' });
  const [event] = await captured();
  expect(event?.message).toBe('handled volume server failure');
  expect(event?.extra).toEqual({ alertKey: 'vol_handled_failure', source: 'gateway', suppressed: 0 });
  expect(JSON.stringify(event)).not.toContain('PRIVATE_');
  await answer();
  expect(await captured()).toEqual([]);
  const now = Date.now;
  Date.now = () => now() + 61_000;
  try {
    await answer();
    expect((await captured())[0]?.extra).toEqual({ alertKey: 'vol_handled_failure', source: 'gateway', suppressed: 1 });
  } finally { Date.now = now; }
  failure = new VolConflict(500, 'internal', 'PRIVATE_CONFLICT');
  expect((await answer()).status).toBe(500);
  expect((await captured())[0]?.extra).toEqual({ alertKey: 'vol_handled_failure', source: 'control_plane', suppressed: 0 });
  for (const status of [400, 409, 429, 503]) {
    failure = new GatewayError(status, 'unavailable', 'PRIVATE_REFUSAL');
    const refusal = await answer();
    expect(refusal.status).toBe(status);
    expect(refusal.headers.get('retry-after')).toBe(status === 503 ? '2' : null);
  }
  expect(await captured()).toEqual([]);
  if (REGISTRY[key]) REGISTRY[key].default = false;
  const nowOff = Date.now;
  Date.now = () => nowOff() + 180_000;
  try {
    failure = new GatewayError(500, 'internal', 'PRIVATE_DISABLED');
    expect((await answer()).status).toBe(500);
    expect(await captured()).toEqual([]);
  } finally { Date.now = nowOff; }
});
