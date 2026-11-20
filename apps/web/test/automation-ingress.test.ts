import test from 'node:test';
import assert from 'node:assert/strict';
import { NextRequest, type NextFetchEvent } from 'next/server';
import { isApiProxyPath } from '../lib/api-proxy';
import { RecentUserAgents, USER_AGENT_CACHE_BYTES, USER_AGENT_CACHE_ENTRIES, USER_AGENT_CACHE_TTL_MS } from '../lib/user-agent-observation';
import { proxy } from '../proxy';

const request = (path: string, accept = 'text/html', userAgent = 'ExampleClient/1.0') => new NextRequest(`https://platinum.dev${path}`, {
  headers: { accept, 'user-agent': userAgent },
});

function lifecycle() {
  const pending: Promise<unknown>[] = [];
  const event = { waitUntil: (work: Promise<unknown>) => { pending.push(work); } } as NextFetchEvent;
  return { event, pending };
}


test('only API-bound routes are excluded from a second observation', () => {
  for (const path of ['/api', '/api/auth/session', '/internal', '/internal/jobs', '/v1', '/v1/sandboxes',
    '/openapi.json', '/mcp', '/status', '/status.json', '/telemetry/user-agent']) {
    assert.equal(isApiProxyPath(path), true, path);
  }
  for (const path of ['/', '/automation.md', '/docs/agents', '/docs/quickstart', '/docs/guide.mdx', '/docs/guide.md/more',
    // Every guide's .md twin, top-level or nested, is served by the web's /md route, not the control plane
    // (docs-md-rewrites.test.ts), so the web observes it.
    '/docs/quickstart.md', '/docs/nested/guide.md',
    '/api/chat', '/api/chat/', '/api/search', '/api/search/',
    '/apiary', '/v10', '/internal-notes', '/mcp-info', '/status-page', '/telemetry/user-agent-extra',
    '/.well-known/mcp/server-card.json', '/ptxp/docs/move.md', '/_next/static/main.js']) {
    assert.equal(isApiProxyPath(path), false, path);
  }
});

test('a stalled collector does not hold the negotiated homepage response open', async () => {
  const originalFetch = globalThis.fetch;
  let finish!: (response: Response) => void;
  const collector = new Promise<Response>((resolve) => { finish = resolve; });
  globalThis.fetch = (() => collector) as typeof fetch;
  const { event, pending } = lifecycle();
  try {
    const response = await Promise.race([
      proxy(request('/', 'text/markdown'), event),
      new Promise<null>((resolve) => setImmediate(resolve, null)),
    ]);
    assert.ok(response, 'the response must settle without the collector settling');
    assert.equal(response.headers.get('content-type'), 'text/markdown; charset=utf-8');
    assert.equal(response.headers.get('vary'), 'Accept');
    assert.equal(pending.length, 1, 'the invocation retains the background work');
  } finally {
    finish(new Response(null, { status: 204 }));
    await Promise.all(pending);
    globalThis.fetch = originalFetch;
  }
});

test('collector failures leave ordinary request routing intact', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (() => Promise.reject(new Error('collector unavailable'))) as typeof fetch;
  const { event, pending } = lifecycle();
  try {
    const response = await proxy(request('/docs/agents', 'text/html', 'FailingCollectorClient/1.0'), event);
    assert.equal(response.headers.get('x-middleware-next'), '1');
    assert.equal(pending.length, 1);
    await Promise.all(pending);
    const retry = lifecycle();
    await proxy(request('/docs/agents', 'text/html', 'FailingCollectorClient/1.0'), retry.event);
    assert.equal(retry.pending.length, 1, 'a failed observation may be retried on the next visit');
    await Promise.all(retry.pending);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('coalescing uses complete distinct values and expires without timers', () => {
  const recent = new RecentUserAgents();
  const prefix = 'ExampleClient/1.0 ('.repeat(500);
  assert.equal(recent.claim(`${prefix}contact-a)`, 0), true);
  assert.equal(recent.claim(`${prefix}contact-a)`, USER_AGENT_CACHE_TTL_MS - 1), false);
  assert.equal(recent.claim(`${prefix}contact-b)`, 1), true);
  assert.equal(recent.claim(`${prefix}contact-a)`, USER_AGENT_CACHE_TTL_MS), true);
});

test('coalescing bounds both entry count and retained header bytes', () => {
  const entries = new RecentUserAgents();
  for (let i = 0; i <= USER_AGENT_CACHE_ENTRIES; i++) assert.equal(entries.claim(`client-${i}`, 0), true);
  assert.equal(entries.claim(`client-${USER_AGENT_CACHE_ENTRIES}`, 1), false);
  assert.equal(entries.claim('client-0', 1), true, 'the oldest entry was evicted');

  const bytes = new RecentUserAgents();
  const large = 'x'.repeat(USER_AGENT_CACHE_BYTES / 2);
  assert.equal(bytes.claim(large, 0), true);
  assert.equal(bytes.claim('another-client', 1), true);
  assert.equal(bytes.claim(large, 2), true, 'the byte cap evicted the large entry');
});

test('oversized headers remain observable intact without consuming cache capacity', () => {
  const recent = new RecentUserAgents();
  const oversized = 'x'.repeat(USER_AGENT_CACHE_BYTES / 2 + 1);
  assert.equal(recent.claim('small-client', 0), true);
  assert.equal(recent.claim(oversized, 1), true);
  assert.equal(recent.claim(oversized, 2), true);
  assert.equal(recent.claim('small-client', 3), false);
});
