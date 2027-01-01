import { expect, test } from 'bun:test';
import { dispatch } from './dispatch.mjs';

test('promotion follows the exact deployment ID/SHA to completion', async () => {
  let polls = 0;
  const sha = 'a'.repeat(40), id = 'b'.repeat(32);
  const server = Bun.serve({ port: 0, hostname: '127.0.0.1', async fetch(req) {
    expect(req.headers.get('authorization')).toBe('Bearer fixture');
    if (new URL(req.url).pathname === '/dispatch') {
      expect(await req.json()).toMatchObject({ workflow: 'deploy-cp.yml', ref: 'staging', sha });
      return Response.json({ id, sha });
    }
    expect(new URL(req.url).pathname).toBe('/runs/' + id);
    return Response.json({ id, sha, ref: 'refs/heads/staging', status: ++polls > 1 ? 'completed' : 'running', conclusion: 'success' });
  } });
  try {
    const run = await dispatch({ url: server.url.toString(), token: 'fixture', workflow: 'deploy-cp.yml', ref: 'staging', sha, wait: true, pollMs: 1 });
    expect(run.conclusion).toBe('success'); expect(polls).toBe(2);
  } finally { server.stop(true); }
});

test.each(['failure', 'abandoned', 'cancelled', 'wrong-sha'])('%s cannot make promotion green', async conclusion => {
  const sha = 'a'.repeat(40), id = 'b'.repeat(32);
  const server = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch(req) {
    return Response.json(new URL(req.url).pathname === '/dispatch' ? { id, sha } : {
      id, sha: conclusion === 'wrong-sha' ? 'c'.repeat(40) : sha, ref: 'refs/heads/prod', status: 'completed', conclusion,
    });
  } });
  try { await expect(dispatch({ url: server.url.toString(), token: 'fixture', workflow: 'deploy-cp.yml', ref: 'prod', sha, wait: true })).rejects.toThrow(); }
  finally { server.stop(true); }
});

test('a 409 right after the push is retried until the branch head catches up', async () => {
  let dispatches = 0;
  const sha = 'a'.repeat(40), id = 'b'.repeat(32);
  const server = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch(req) {
    if (new URL(req.url).pathname === '/dispatch') {
      return ++dispatches < 3 ? new Response('branch no longer names the requested SHA\n', { status: 409 }) : Response.json({ id, sha });
    }
    return Response.json({ id, sha, ref: 'refs/heads/staging', status: 'completed', conclusion: 'success' });
  } });
  try {
    const run = await dispatch({ url: server.url.toString(), token: 'fixture', workflow: 'deploy-cp.yml', ref: 'staging', sha, wait: true, pollMs: 1, bindRetryEveryMs: 1 });
    expect(run.conclusion).toBe('success'); expect(dispatches).toBe(3);
  } finally { server.stop(true); }
});

test('a 409 that persists past the window still fails — a branch that really moved is an error', async () => {
  const sha = 'a'.repeat(40);
  const server = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch() {
    return new Response('branch no longer names the requested SHA\n', { status: 409 });
  } });
  try {
    await expect(dispatch({ url: server.url.toString(), token: 'fixture', workflow: 'deploy-cp.yml', ref: 'prod', sha, bindRetryMs: 20, bindRetryEveryMs: 5 })).rejects.toThrow('HTTP 409');
  } finally { server.stop(true); }
});

test('other refusals are not retried', async () => {
  let dispatches = 0;
  const server = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch() { dispatches++; return new Response('unauthorized\n', { status: 401 }); } });
  try {
    await expect(dispatch({ url: server.url.toString(), token: 'fixture', workflow: 'deploy-cp.yml', ref: 'prod', sha: 'a'.repeat(40), bindRetryEveryMs: 1 })).rejects.toThrow('HTTP 401');
    expect(dispatches).toBe(1);
  } finally { server.stop(true); }
});
