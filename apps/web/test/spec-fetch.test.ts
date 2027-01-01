// The prod web deploy of 2026-11-18 23:20Z failed on one ETIMEDOUT fetching
// /openapi.json at build (lib/spec-fetch.ts). Transient failures retry; an
// answer the control plane meant (4xx) does not.
import test from 'node:test';
import assert from 'node:assert/strict';
import { fetchJsonWithRetry, type FetchLike } from '../lib/spec-fetch';

const ok = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
const noSleep = async () => {};

test('a timed-out attempt and a 503 are retried, then the spec is returned', async () => {
  const seen: string[] = [];
  const answers: Array<() => Promise<Response>> = [
    async () => { throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ETIMEDOUT' } }); },
    async () => new Response('busy', { status: 503 }),
    async () => ok({ openapi: '3.1.0' }),
  ];
  const fetchImpl: FetchLike = async (url, init) => {
    seen.push(url);
    assert.ok(init?.signal, 'every attempt is bounded by a timeout');
    return answers.shift()!();
  };
  const spec = await fetchJsonWithRetry('https://api.example/openapi.json', { fetchImpl, sleep: noSleep });
  assert.deepEqual(spec, { openapi: '3.1.0' });
  assert.equal(seen.length, 3);
});

test('a 404 fails at once', async () => {
  let calls = 0;
  const fetchImpl: FetchLike = async () => { calls++; return new Response('nope', { status: 404 }); };
  await assert.rejects(fetchJsonWithRetry('https://api.example/openapi.json', { fetchImpl, sleep: noSleep }), /answered 404/);
  assert.equal(calls, 1);
});

test('after the last attempt the error names the attempts and the last cause', async () => {
  const waits: number[] = [];
  const fetchImpl: FetchLike = async () => { throw new TypeError('fetch failed'); };
  await assert.rejects(
    fetchJsonWithRetry('https://api.example/openapi.json', { fetchImpl, sleep: async (ms) => { waits.push(ms); } }),
    /4 attempts failed; last: fetch failed/,
  );
  assert.deepEqual(waits, [1_000, 3_000, 9_000]);
});
