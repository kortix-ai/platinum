// The compat dispatcher runs the native sandboxes route in-process through its
// own Hono app, so the main app.onError never sees what that route throws. A
// native validator's ZodError reached Daytona/E2B callers as Hono's default
// 500 (giga C3, 2026-10-16: preview-url port 0 / 70000 → 500, native → 400).
// The dispatcher now installs the same apiOnError as the main app.
//
// The native route is replaced by one that throws on demand; everything else
// (dispatcher, apiOnError, the guards) is real. Requests are GETs by an admin,
// so the spend gate and scope guard pass without a database.
//
// mock.module is process-global in bun; CI runs this file on its own.

import { describe, it, expect, mock } from 'bun:test';
import { Hono } from 'hono';
import { z } from 'zod';

const fake = new Hono();
fake.get('/zod', () => { z.object({ port: z.number().int().min(1).max(65535) }).parse({ port: 0 }); return new Response('unreachable'); });
fake.get('/json', () => { throw new SyntaxError('JSON Parse error: Unexpected EOF'); });
fake.get('/boom', () => { throw new Error('kaboom'); });

mock.module('../../api/sandboxes', () => ({ sandboxesRoute: fake }));

const { internalRequest } = await import('./dispatch');
const admin = { role: 'admin', orgId: 'org_test', apiKeyId: 'key_t', userId: 'usr_t' } as any;

describe('dispatcher error mapping matches the API boundary', () => {
  it('a ZodError is a 400 bad_request naming the field, not a 500', async () => {
    const r: any = await internalRequest(admin, 'GET', '/zod');
    expect(r.status).toBe(400);
    expect(r.body.code).toBe('bad_request');
    expect(String(r.body.error)).toContain('port');
  });

  it('a JSON parse error is a 400', async () => {
    const r: any = await internalRequest(admin, 'GET', '/json');
    expect(r.status).toBe(400);
    expect(r.body.code).toBe('bad_request');
  });

  it('a real bug is still a 500, as JSON with code internal', async () => {
    const r: any = await internalRequest(admin, 'GET', '/boom');
    expect(r.status).toBe(500);
    expect(r.body.code).toBe('internal');
  });
});
