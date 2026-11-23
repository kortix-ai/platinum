import { describe, expect, test } from 'bun:test';
import { Hono } from 'hono';
import { buildInfo, healthHandler } from './health';

const up = async () => ({ ok: true, err: '' });
const down = async () => ({ ok: false, err: 'connection refused' });

function app(probe: typeof up, version: string) {
  const a = new Hono();
  a.get('/health', healthHandler(probe, buildInfo(version)));
  return a;
}

describe('GET /health', () => {
  test('names the deployed commit next to the existing fields', async () => {
    const res = await app(up, 'git:5b125a37fabc').request('/health');
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.status).toBe('ok');
    expect(typeof body.ts).toBe('string');
    expect(body.version).toBe('git:5b125a37fabc');
    expect(body.commit).toBe('5b125a37fabc');
  });

  test('a non-git version reports commit null and still answers 200', async () => {
    const res = await app(up, 'boot:20261121T0930').request('/health');
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ status: 'ok', version: 'boot:20261121T0930', commit: null });
  });

  test('a bundle built from a dirty tree still names its base commit', () => {
    expect(buildInfo('git:5b125a37fabc-dirty')).toEqual({ version: 'git:5b125a37fabc-dirty', commit: '5b125a37fabc' });
  });

  test('a failed probe keeps its 500 and status:error', async () => {
    const res = await app(down, 'git:5b125a37fabc').request('/health');
    expect(res.status).toBe(500);
    expect(await res.json()).toMatchObject({ status: 'error', error: 'connection refused', commit: '5b125a37fabc' });
  });

  test('the deploy gates still find status:ok as a literal', async () => {
    const text = await (await app(up, 'git:5b125a37fabc').request('/health')).text();
    expect(text).toContain('"status":"ok"'); // infra/cp-swap.sh and smoke.yml grep for this
  });
});
