// POST /v1/apps/:id/git-push reads its body before the signature check, from an
// unauthenticated caller. It used c.req.text(): up to Bun's 128 MiB request cap,
// buffered whole. Now the read is streamed (api/apps.ts readGitPushBody): the
// HMAC covers every byte, at most 1 MiB is kept, past 25 MB (GitHub's own cap)
// it is a 413, and a real delivery longer than 1 MiB still has its ref read.
// Run: `bun test src/api/apps.gitpushbody.test.ts`
import { expect, mock, test } from 'bun:test';
import { createHmac } from 'node:crypto';
import { Hono } from 'hono';

process.env.EDGE_HINT_SECRET = 'gitpush-unit-test-root';
const actualConfig = await import('../config');
mock.module('../config', () => ({
  ...actualConfig,
  cfgBool: (k: string) => (k === actualConfig.K.APPS_ENABLED ? true : actualConfig.cfgBool(k as any)),
  appsEnabled: () => true,
}));
const deploys: string[] = [];
const actualGit = await import('../apps/git');
mock.module('../apps/git', () => ({ ...actualGit, resolveCommit: async () => null })); // it would ask the real repository
const actualDeploys = await import('../apps/deploys');
mock.module('../apps/deploys', () => ({ ...actualDeploys, enqueueDeploy: async (id: string) => { deploys.push(id); return { id: 'dpl', seq: 1, status: 'queued' }; } }));
const appRow = { id: 'app_push', orgId: 'org_a', slug: 'push', source: { kind: 'git', repo: 'https://github.com/x/y', ref: 'main' }, port: 8080, deletedAt: null, stoppedAt: null, autoDeploy: true, autoDeployHold: null };
mock.module('../db/client', () => {
  const chain: any = { from() { return this; }, where() { return this; }, limit: async () => [appRow] };
  return { db: { select: () => chain, execute: async () => [] }, sql: {}, url: '' };
});

const { handleGitPush, readGitPushBody, leadingPushRef, GIT_PUSH_BUFFER_BYTES, GIT_PUSH_MAX_BYTES } = await import('./apps');
const app = new Hono().post('/v1/apps/:id/git-push', handleGitPush);
const secret = createHmac('sha256', process.env.EDGE_HINT_SECRET!).update('app-git-webhook:' + appRow.id).digest('hex').slice(0, 32);
const sign = (b: string | Uint8Array) => 'sha256=' + createHmac('sha256', secret).update(b).digest('hex');

/** A chunked body (no Content-Length) of `total` bytes; counts what was pulled. */
function stream(total: number, chunk = 64 * 1024) {
  const pulled = { bytes: 0 };
  const body = new ReadableStream<Uint8Array>({
    pull(c) {
      if (pulled.bytes >= total) return c.close();
      const n = Math.min(chunk, total - pulled.bytes);
      pulled.bytes += n;
      c.enqueue(new Uint8Array(n).fill(0x20));
    },
  });
  return { body, pulled };
}

test('the HMAC covers the whole body while only the first bytes are kept', async () => {
  const body = JSON.stringify({ ref: 'refs/heads/main', pad: 'é'.repeat(5000) });
  const bytes = new TextEncoder().encode(body);
  const small = await readGitPushBody(new Request('http://x/', { method: 'POST', body }), secret);
  expect(small).toEqual({ ok: true, hmacHex: sign(bytes).slice(7), head: body, complete: true });
  const capped = await readGitPushBody(new Request('http://x/', { method: 'POST', body }), secret, { bufferBytes: 100, maxBytes: 1 << 20 });
  expect(capped.ok && capped.hmacHex).toBe(sign(bytes).slice(7));
  expect(capped.ok && capped.complete).toBe(false);
  expect(capped.ok && new TextEncoder().encode(capped.head).byteLength).toBeLessThanOrEqual(100 + 3);
});

test('past the max it stops reading: a 413 from the route, chunked or declared', async () => {
  const { body, pulled } = stream(GIT_PUSH_MAX_BYTES + 4 * 1024 * 1024);
  const res = await app.request('/v1/apps/app_push/git-push', {
    method: 'POST', body, duplex: 'half', headers: { 'content-type': 'application/json', 'x-hub-signature-256': 'sha256=00' },
  } as RequestInit);
  expect(res.status).toBe(413);
  expect(await res.json()).toMatchObject({ code: 'payload_too_large', max_bytes: GIT_PUSH_MAX_BYTES });
  expect(pulled.bytes).toBeLessThan(GIT_PUSH_MAX_BYTES + 1024 * 1024);
  const declared = new Request('http://x/', { method: 'POST', headers: { 'content-length': String(GIT_PUSH_MAX_BYTES + 1) }, body: stream(10).body, duplex: 'half' } as RequestInit);
  expect(await readGitPushBody(declared, secret)).toEqual({ ok: false, tooLarge: true });
});

test('a signed delivery longer than what is kept is still judged by its ref', async () => {
  const commits = Array.from({ length: 3000 }, (_, i) => ({ id: String(i).padStart(40, '0'), message: 'm', modified: ['src/a.ts'] }));
  const other = JSON.stringify({ ref: 'refs/heads/feature', before: '0', commits });
  expect(other.length).toBeGreaterThan(GIT_PUSH_BUFFER_BYTES / 8);
  const big = other + ' '.repeat(GIT_PUSH_BUFFER_BYTES);    // past what is kept, still valid JSON
  const post = (raw: string, sig = sign(raw)) => app.request('/v1/apps/app_push/git-push', {
    method: 'POST', body: raw, headers: { 'content-type': 'application/json', 'x-hub-signature-256': sig, 'x-github-event': 'push' },
  });
  const r = await post(big);
  expect(r.status).toBe(200);
  expect(await r.json()).toEqual({ ok: true, ignored: 'branch feature' });
  expect((await post(big, sign('tampered'))).status).toBe(401);
  // No ref up front in an over-long body: refused, never deployed blind.
  const noRef = JSON.stringify({ before: '0', ref: 'refs/heads/main' }) + ' '.repeat(GIT_PUSH_BUFFER_BYTES);
  expect((await post(noRef)).status).toBe(413);
  expect(deploys).toEqual([]);
});

test('leadingPushRef reads only a leading top-level ref', () => {
  expect(leadingPushRef('{"ref":"refs/heads/main","before":"x"')).toBe('refs/heads/main');
  expect(leadingPushRef(' {\n  "ref" : "refs/heads/a\\"b",')).toBe('refs/heads/a"b');
  expect(leadingPushRef('{"before":"x","ref":"refs/heads/main"')).toBeNull();
  expect(leadingPushRef('{"commits":[{"ref":"refs/heads/main"}]')).toBeNull();
});

test('the handler no longer buffers the raw body', async () => {
  const src = await Bun.file(new URL('./apps.ts', import.meta.url)).text();
  const at = src.indexOf('export async function handleGitPush');
  expect(src.slice(at, src.indexOf('\n}\n', at))).not.toContain('c.req.text()');
});
