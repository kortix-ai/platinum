import { afterAll, beforeAll, expect, test } from 'bun:test';
import { REGISTRY } from '../config';
import { flushSentry, initObservability } from '../observability';
import * as Sentry from '@sentry/bun';
import { configureMetadataEvidence } from './sharedfsEvidence';
import { __setSharedfsFilesForTests, call, sfsFiles } from './sharedfsFiles';
import { Hono } from 'hono';
import { fail } from '../api/volumes';

// Real client -> loopback file API -> real Sentry envelope; no module mocks.
type Event = { message: string; extra: Record<string, unknown> };
const events: Event[] = [];
const sink = Bun.serve({ port: 0, async fetch(req) {
  const lines = (await req.text()).split('\n');
  for (let i = 1; i + 1 < lines.length; i += 2) {
    if (JSON.parse(lines[i] || '{}').type === 'event') events.push(JSON.parse(lines[i + 1]));
  }
  return new Response('ok');
} });
const key = 'flags.sharedfs_metadata_evidence';
const savedDefault = REGISTRY[key]?.default;
const savedDsn = process.env.PT_SENTRY_DSN;
beforeAll(() => {
  process.env.PT_SENTRY_DSN = `http://deadbeef@127.0.0.1:${sink.port}/1`;
  initObservability({ release: 'sharedfs-evidence-test' });
  configureMetadataEvidence(() => Boolean(REGISTRY[key]?.default));
});
afterAll(() => {
  if (REGISTRY[key] && savedDefault !== undefined) REGISTRY[key].default = savedDefault;
  if (savedDsn === undefined) delete process.env.PT_SENTRY_DSN; else process.env.PT_SENTRY_DSN = savedDsn;
  configureMetadataEvidence(() => false);
  __setSharedfsFilesForTests(null);
  sink.stop(true);
});
async function captured() { await flushSentry(5000); return events.splice(0); }

test('metadata evidence is off by default, bounded, private and does not change public refusals', async () => {
  Sentry.setContext('private-context', { path: 'PRIVATE_CONTEXT' });
  Sentry.setTag('tenant', 'PRIVATE_TENANT');
  Sentry.setExtra('private-extra', 'PRIVATE_EXTRA');
  Sentry.setUser({ id: 'PRIVATE_USER' });
  Sentry.addBreadcrumb({ message: 'PRIVATE_BREADCRUMB' });
  Sentry.getCurrentScope().setSDKProcessingMetadata({ request: { url: 'http://localhost/PRIVATE_URL?path=PRIVATE_QUERY', headers: { 'x-private': 'PRIVATE_HEADER' } } });
  expect(savedDefault).toBe(false);
  let status = 503;
  let code = 'volume_busy';
  const api = Bun.serve({ port: 0, fetch: () => Response.json({ code, error: 'PRIVATE_BODY', retry_after: 7 }, { status }) });
  __setSharedfsFilesForTests({ url: `http://127.0.0.1:${api.port}/PRIVATE_ENDPOINT`, token: 'PRIVATE_TOKEN' });
  try {
    const busy = { status: 503, code: 'unavailable', extra: { retryable: true, retry_after: 7 } };
    await expect(sfsFiles.stat('PRIVATE_VOLUME', '/PRIVATE_PATH')).rejects.toMatchObject(busy);
    expect(await captured()).toEqual([]);
    if (REGISTRY[key]) REGISTRY[key].default = true;
    await expect(sfsFiles.stat('PRIVATE_VOLUME', '/PRIVATE_PATH')).rejects.toMatchObject(busy);
    const [event] = await captured();
    expect(event.message).toBe('shared volume metadata request failed');
    expect(event.extra).toMatchObject({ operation: 'stat', outcome: 'busy', phase: 'response', upstreamStatus: 503, upstreamCode: 'volume_busy', attempts: 1, endpointIndex: 0, timeoutMs: 60_000, suppressed: 0 });
    expect(Number(event.extra.elapsedMs)).toBeGreaterThanOrEqual(0);
    expect(Object.keys(event.extra)).toHaveLength(12);
    expect(JSON.stringify(event)).not.toContain('PRIVATE_');
    await expect(sfsFiles.stat('PRIVATE_VOLUME', '/PRIVATE_PATH')).rejects.toMatchObject(busy);
    expect(await captured()).toEqual([]);
    const now = Date.now;
    Date.now = () => now() + 61_000;
    try {
      await expect(sfsFiles.stat('PRIVATE_VOLUME', '/PRIVATE_PATH')).rejects.toMatchObject(busy);
      expect((await captured())[0].extra.suppressed).toBe(1);
    } finally { Date.now = now; }
    status = 502; code = 'PRIVATE_UPSTREAM_CODE';
    await expect(sfsFiles.list('PRIVATE_VOLUME', { path: '/PRIVATE_PATH' })).rejects.toMatchObject({ status: 503, code: 'unavailable' });
    expect((await captured())[0].extra).toMatchObject({ operation: 'list', outcome: 'failed', upstreamStatus: 502, upstreamCode: 'other', timeoutMs: 300_000 });
    status = 404; code = 'path_not_found';
    await expect(sfsFiles.stat('PRIVATE_VOLUME', '/PRIVATE_PATH')).rejects.toMatchObject({ status: 404, code: 'path_not_found' });
    expect(await captured()).toEqual([]);
    if (REGISTRY[key]) REGISTRY[key].default = false;
    status = 503; code = 'volume_busy';
    await expect(sfsFiles.list('PRIVATE_VOLUME', { path: '/' })).rejects.toMatchObject({ status: 503 });
    expect(await captured()).toEqual([]);
  } finally { api.stop(true); }
});

test('transport evidence distinguishes local TLS refusal, deadline and connection refusal; caller stop is quiet', async () => {
  if (REGISTRY[key]) REGISTRY[key].default = true;
  const savedPins = process.env.PT_SHAREDFS_TLS_PINS;
  delete process.env.PT_SHAREDFS_TLS_PINS;
  try {
    __setSharedfsFilesForTests({ url: 'https://127.0.0.1:9', token: 'PRIVATE_TOKEN' });
    await expect(sfsFiles.stat('PRIVATE_VOLUME', '/PRIVATE_PATH')).rejects.toMatchObject({ status: 503, code: 'unavailable' });
    expect((await captured())[0].extra).toMatchObject({ operation: 'stat', outcome: 'unreachable', phase: 'tls_config', cause: 'other', attempts: 1 });
    const stalled = Bun.serve({ port: 0, idleTimeout: 0, async fetch() { await Bun.sleep(200); return Response.json({}); } });
    __setSharedfsFilesForTests({ url: `http://127.0.0.1:${stalled.port}`, token: 'PRIVATE_TOKEN' });
    try {
      await expect(call('GET', 'PRIVATE_VOLUME', 'list', {}, { timeoutMs: 20 })).rejects.toMatchObject({ status: 503 });
      expect((await captured())[0].extra).toMatchObject({ operation: 'list', outcome: 'unreachable', phase: 'headers', cause: 'deadline', timeoutMs: 20 });
      await expect(call('GET', 'PRIVATE_VOLUME', 'stat', {}, { signal: AbortSignal.abort() })).rejects.toMatchObject({ status: 503, message: 'the call was stopped by its caller' });
      expect(await captured()).toEqual([]);
    } finally { stalled.stop(true); }
    __setSharedfsFilesForTests({ url: 'http://127.0.0.1:9', token: 'PRIVATE_TOKEN' });
    await expect(call('GET', 'PRIVATE_VOLUME', 'stat', {})).rejects.toMatchObject({ status: 503 });
    expect((await captured())[0].extra).toMatchObject({ phase: 'headers', cause: 'connect' });
  } finally {
    if (savedPins === undefined) delete process.env.PT_SHAREDFS_TLS_PINS; else process.env.PT_SHAREDFS_TLS_PINS = savedPins;
  }
});

test('error-body stalls record a response deadline without changing the refusal', async () => {
  configureMetadataEvidence(() => true);
  const api = Bun.serve({ port: 0, idleTimeout: 0, fetch: () => new Response(new ReadableStream({
    start(controller) { controller.enqueue(new TextEncoder().encode('{"code":')); },
  }), { status: 500, headers: { 'content-type': 'application/json' } }) });
  __setSharedfsFilesForTests({ url: `http://127.0.0.1:${api.port}`, token: 'PRIVATE_TOKEN' });
  try {
    await expect(call('GET', 'PRIVATE_VOLUME', 'stat', {}, { timeoutMs: 25 })).rejects.toMatchObject({ status: 503, code: 'unavailable' });
    expect((await captured())[0].extra).toMatchObject({ phase: 'response', cause: 'deadline', upstreamStatus: 500 });
  } finally { api.stop(true); }
});

test('a recovered failover is quiet; final refusals retain endpoint/attempt, writes stay excluded', async () => {
  configureMetadataEvidence(() => true);
  let busy = false;
  let count = 0;
  const api = Bun.serve({ port: 0, fetch: () => {
    count++;
    return busy ? Response.json({ code: 'volume_busy' }, { status: 503 }) : Response.json({ stamp: null, entries: [], next_cursor: null });
  } });
  __setSharedfsFilesForTests({ url: `http://127.0.0.1:9,http://127.0.0.1:${api.port}`, token: 'PRIVATE_TOKEN' });
  try {
    expect((await sfsFiles.list('PRIVATE_VOLUME', { path: '/' })).entries).toEqual([]);
    expect(await captured()).toEqual([]);
    busy = true;
    await expect(sfsFiles.list('PRIVATE_VOLUME', { path: '/' })).rejects.toMatchObject({ status: 503 });
    expect((await captured())[0].extra).toMatchObject({ attempts: 1, endpointIndex: 1 });
    await expect(call('PUT', 'PRIVATE_VOLUME', 'list', {})).rejects.toMatchObject({ status: 503 });
    await expect(call('GET', 'PRIVATE_VOLUME', 'head', {})).rejects.toMatchObject({ status: 503 });
    expect(await captured()).toEqual([]);
    expect(count).toBe(4);
  } finally { api.stop(true); }
});

test('the real volume error adapter keeps status, body and Retry-After for list/stat callers', async () => {
  configureMetadataEvidence(() => true);
  const upstream = Bun.serve({ port: 0, fetch: () => Response.json({ code: 'volume_busy', retry_after: 7 }, { status: 503 }) });
  __setSharedfsFilesForTests({ url: `http://127.0.0.1:${upstream.port}`, token: 'PRIVATE_TOKEN' });
  const app = new Hono();
  app.get('/files/:op', async (c) => {
    try {
      if (c.req.param('op') === 'stat') await sfsFiles.stat('PRIVATE_VOLUME', '/PRIVATE_PATH');
      else await sfsFiles.list('PRIVATE_VOLUME', { path: '/PRIVATE_PATH', limit: 1, recursive: true });
      return c.json({});
    } catch (e) { return fail(c, e); }
  });
  const incoming = Bun.serve({ port: 0, fetch: app.fetch });
  const now = Date.now;
  Date.now = () => now() + 240_000;
  try {
    for (const op of ['list', 'stat']) {
      const answer = await fetch(`http://127.0.0.1:${incoming.port}/files/${op}?path=PRIVATE_QUERY`, { headers: { 'x-private': 'PRIVATE_HEADER' } });
      expect(answer.status).toBe(503);
      expect(answer.headers.get('retry-after')).toBe('7');
      expect(await answer.json()).toMatchObject({ code: 'unavailable', retryable: true, retry_after: 7 });
    }
    const sent = await captured();
    expect(sent).toHaveLength(2);
    expect(JSON.stringify(sent)).not.toContain('PRIVATE_');
  } finally { Date.now = now; incoming.stop(true); upstream.stop(true); }
});
