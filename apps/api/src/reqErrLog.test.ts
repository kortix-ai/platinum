import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Hono } from 'hono';
import { ensureErrorCode } from './apiError';
import { REQ_ERR_KEY, reqErrFields, reqErrLine, type ReqErr } from './reqErrLog';

const WHO = 'org:org_01KVJSRFEQQQK4G1XGXT9SXKPT';
const rec = (code: string | null, error: string | null): ReqErr => ({ code, error });

describe('reqErrLine', () => {
  // The 2026-12-10 shape: the access log had only "404". Each of the create's 404s now names itself.
  test('a refused create names its code and error', () => {
    expect(reqErrLine('POST', '/v1/sandboxes', 404, WHO, rec('not_found', 'exclusive mounts are not enabled for this organization')))
      .toBe(`[req-err] POST /v1/sandboxes 404 code:not_found ${WHO} error:exclusive mounts are not enabled for this organization`);
    expect(reqErrLine('POST', '/v1/sandboxes', 404, WHO, rec('template_not_found', 'template not found'))).toContain('code:template_not_found');
  });

  test('success, reads, 401s, routes outside /v1 and responses ensureErrorCode never saw get no line', () => {
    const r = rec('not_found', 'x');
    expect(reqErrLine('POST', '/v1/sandboxes', 201, WHO, r)).toBeNull();
    expect(reqErrLine('GET', '/v1/sandboxes/sbx_1', 404, WHO, r)).toBeNull();
    expect(reqErrLine('HEAD', '/v1/x', 404, WHO, r)).toBeNull();
    expect(reqErrLine('POST', '/v1/sandboxes', 401, 'anon', rec('unauthorized', 'missing key'))).toBeNull();
    expect(reqErrLine('POST', '/internal/hosts/h/events', 400, WHO, r)).toBeNull();
    expect(reqErrLine('POST', '/v1/sandboxes', 503, WHO, undefined)).toBeNull();
  });

  test('outside the resource routes the message (which can hold an email) is left out; the code stays', () => {
    const line = reqErrLine('POST', '/v1/auth/invite', 409, WHO, rec('conflict', 'someone@example.com is already a member'));
    expect(line).toBe(`[req-err] POST /v1/auth/invite 409 code:conflict ${WHO}`);
    expect(reqErrLine('POST', '/v1/auth/invite', 409, WHO, rec(null, 'someone@example.com is already a member'))).toBeNull();
    expect(reqErrLine('DELETE', '/v1/volumes/v1', 404, WHO, rec('volume_not_found', 'volume v1 not found'))).toContain('error:volume v1 not found');
  });
});

describe('reqErrFields', () => {
  test('a caller-chosen value cannot start a forged log record, shift fields or run long', () => {
    const NL = String.fromCharCode(10);
    const f = reqErrFields({ code: `x${NL}[req] POST /v1/sandboxes 201`, error: `y${NL}`.repeat(300) });
    expect(f.code).toBeNull();                       // a code is [A-Za-z0-9_.-] or nothing
    expect(f.error).not.toContain(NL);
    expect(f.error!.length).toBeLessThanOrEqual(101);
    expect(reqErrFields({ code: 'has space', error: 'e' }).code).toBeNull();
  });
  test('our envelope, OpenAI\'s nested one, message as a fallback, and non-objects', () => {
    expect(reqErrFields({ error: 'e', code: 'c' })).toEqual({ code: 'c', error: 'e' });
    expect(reqErrFields({ error: { message: 'model is overloaded', code: 'upstream_unavailable' } }))
      .toEqual({ code: 'upstream_unavailable', error: 'model is overloaded' });
    expect(reqErrFields({ message: 'm' })).toEqual({ code: null, error: 'm' });
    expect(reqErrFields(null)).toEqual({ code: null, error: null });
    expect(reqErrFields([1])).toEqual({ code: null, error: null });
  });
});

describe('through ensureErrorCode, as server.ts runs it', () => {
  // An outer access-log middleware, then ensureErrorCode, then routes: the order server.ts registers them.
  function appWithLog(lines: string[]) {
    const app = new Hono();
    app.use('*', async (c, next) => {
      try { await next(); } finally {
        const l = reqErrLine(c.req.method, c.req.path, c.res?.status ?? 0, WHO, c.get(REQ_ERR_KEY as never) as ReqErr | undefined);
        if (l) lines.push(l);
      }
    });
    app.use('*', ensureErrorCode);
    app.post('/v1/sandboxes', (c) => c.json({ error: 'parent sandbox sbx_9 not found', code: 'parent_not_found' }, 404));
    app.post('/v1/templates', (c) => c.json({ error: 'name taken' }, 409));
    app.post('/v1/ok', (c) => c.json({ id: 1 }, 201));
    return app;
  }

  test('an explicit code and a derived one both reach the line, and the client gets the same body', async () => {
    const lines: string[] = [];
    const app = appWithLog(lines);
    const a = await app.request('/v1/sandboxes', { method: 'POST' });
    expect(a.status).toBe(404);
    expect(await a.json()).toEqual({ error: 'parent sandbox sbx_9 not found', code: 'parent_not_found' });
    const b = await app.request('/v1/templates', { method: 'POST' });
    expect(await b.json()).toEqual({ error: 'name taken', code: 'conflict' });
    await app.request('/v1/ok', { method: 'POST' });
    await app.request('/v1/nowhere', { method: 'POST' });   // Hono's plain-text 404: never parsed, no line
    expect(lines).toEqual([
      `[req-err] POST /v1/sandboxes 404 code:parent_not_found ${WHO} error:parent sandbox sbx_9 not found`,
      `[req-err] POST /v1/templates 409 code:conflict ${WHO} error:name taken`,
    ]);
  });
});

describe('wired into server.ts and apiError.ts', () => {
  const SERVER = readFileSync(join(import.meta.dir, 'server.ts'), 'utf8');
  const API_ERROR = readFileSync(join(import.meta.dir, 'apiError.ts'), 'utf8');
  test('the access log writes [req-err] right after [req], from the scrubbed method and path and the noted body', () => {
    const at = SERVER.indexOf('reqErrLine(method, path, c.res?.status ?? 0, who, c.get(REQ_ERR_KEY)');
    expect(at).toBeGreaterThan(SERVER.indexOf('console.log(`[req] ${method} ${path}'));
  });
  test('ensureErrorCode notes every body it parses: explicit code, foreign shape, and derived code', () => {
    expect(API_ERROR.match(/noteReqErr\(c, /g)?.length).toBe(3);
  });
});
