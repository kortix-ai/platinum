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
