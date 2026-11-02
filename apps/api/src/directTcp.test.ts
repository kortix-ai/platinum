// Direct tcp ingress, control-plane side: the expose contract, which rows a host
// edge is told to serve, and who may ask. No database needed: the route refuses
// before any query, and the row shaping is pure.
import { test, expect } from 'bun:test';
import { Hono } from 'hono';
import { exposeReqSchema } from './tcpExpose';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PgDialect } from 'drizzle-orm/pg-core';
import { bindingsFromRows, directTcpRows, DIRECT_TCP_JSONPATH } from './directTcp';
import { isHostRouteAllowed } from './hostConfinement';
import { hostsRoute } from './api/hosts';

test('`direct` is a tcp option: accepted with protocol tcp, refused on an http exposure', () => {
  expect(exposeReqSchema.parse({ port: 25565, protocol: 'tcp', direct: true }).direct).toBe(true);
  expect(exposeReqSchema.parse({ port: 25565, protocol: 'tcp' }).direct).toBeUndefined();
  const http = exposeReqSchema.safeParse({ port: 8080, direct: true });
  expect(http.success).toBe(false);
  expect(JSON.stringify(http.error?.issues)).toContain('`direct` applies to `protocol: \\"tcp\\"` only');
});

const row = (over: Record<string, unknown> = {}) => ({
  sbx_id: 'sbx_A', org_id: 'org_1', user_id: null, internal_org: false, internal_ip: '10.0.0.2', state: 'running', auto_resume: true,
  port: '25565', exposure: { protocol: 'tcp', public_port: 20001, direct: true, public: true }, ...over,
});

test('a host edge is told only about well-formed DIRECT tcp exposures', () => {
  expect(bindingsFromRows([row()] as any)).toEqual([
    { sbx_id: 'sbx_A', port: 25565, public_port: 20001, internal_ip: '10.0.0.2', state: 'running', auto_resume: true, proxy_protocol: false },
  ]);
  const dropped = [
    row({ exposure: { protocol: 'tcp', public_port: 20001 } }),                    // not direct
    row({ exposure: { protocol: 'http', public_port: 20001, direct: true } }),     // not tcp
    row({ exposure: { protocol: 'tcp', public_port: 80, direct: true } }),         // a port below 1024 is never ours to bind
    row({ exposure: { protocol: 'tcp', direct: true } }),                          // no public port
    row({ port: '0' }), row({ port: 'abc' }),                                      // not a guest port
    row({ exposure: null }),
  ];
  expect(bindingsFromRows(dropped as any)).toEqual([]);
});

test('proxy_protocol and auto_resume reach the edge as booleans (auto_resume defaults on, like the CP path)', () => {
  const [b] = bindingsFromRows([row({ auto_resume: null, exposure: { protocol: 'tcp', public_port: 20002, direct: true, proxy_protocol: true } })] as any);
  expect(b).toMatchObject({ auto_resume: true, proxy_protocol: true });
  const [c] = bindingsFromRows([row({ auto_resume: false })] as any);
  expect(c.auto_resume).toBe(false);
});

test('host confinement admits the tcp-bindings poll, and only as a POST under /internal/hosts/:id', () => {
  expect(isHostRouteAllowed('POST', '/internal/hosts/host_A/tcp-bindings')).toBe(true);
  expect(isHostRouteAllowed('GET', '/internal/hosts/host_A/tcp-bindings')).toBe(false);
  expect(isHostRouteAllowed('POST', '/internal/hosts/host_A/tcp-bindings/x')).toBe(false);
});

function appAs(auth: Record<string, unknown> | null) {
  const app = new Hono<{ Variables: { auth: any } }>();
  app.use('*', async (c, next) => { c.set('auth', auth); await next(); });
  app.route('/h', hostsRoute);
  return app;
}
const poll = (app: Hono<any>, hostId: string) =>
  app.request(`/h/${hostId}/tcp-bindings`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });

test("a host key cannot read another host's direct bindings: 403 before any query", async () => {
  const res = await poll(appAs({ role: 'host', hostId: 'host_A', apiKeyId: 'key_t', orgId: 'org_admin' }), 'host_B');
  expect(res.status).toBe(403);
  expect(await res.json()).toEqual({ error: 'host credential not authorized for this host id' });
});

test('`self` resolves only from a per-host key: an admin token gets 400 with the alternative', async () => {
  const res = await poll(appAs({ role: 'admin', orgId: 'org_admin', apiKeyId: 'key_a' }), 'self');
  expect(res.status).toBe(400);
  expect((await res.json() as { error: string }).error).toContain('/internal/hosts/<host id>/tcp-bindings');
  const noId = await poll(appAs({ role: 'host', apiKeyId: 'key_b', orgId: 'org_admin' }), 'self');
  expect(noId.status).toBe(400);
});

test('a tenant credential is refused outright', async () => {
  const res = await poll(appAs({ role: 'member', orgId: 'org_x', apiKeyId: 'key_u' }), 'host_A');
  expect(res.status).toBe(403);
  expect(await res.json()).toEqual({ error: 'forbidden' });
});

// Prod 2026-10-15: the edge's tcp-bindings poll read every live sandbox on its
// host (~13k pages) to find no direct exposure anywhere in the fleet, 23% of all
// control-plane request time. The partial index sandboxes_direct_tcp_idx makes
// it an empty-index probe, but only while the query states the index predicate
// verbatim AS A LITERAL: a differing path, or a bind parameter in its place, and
// the planner cannot prove the implication and is back to the heap scan.
test('directTcpRows states the partial index predicate verbatim, as a literal', async () => {
  let captured: any;
  await directTcpRows({ execute: async (q: any) => { captured = q; return []; } }, 'host_X');
  const { sql: text, params } = new PgDialect().sqlToQuery(captured);
  expect(text).toContain(`(s.metadata -> 'exposures') @? ${DIRECT_TCP_JSONPATH}`);
  expect(params).not.toContain(DIRECT_TCP_JSONPATH.slice(1, -1));
  expect(params).toEqual(['host_X']);
  const migration = readFileSync(join(import.meta.dir, '../migrations/2026-10-15-sandboxes-direct-tcp-index.sql'), 'utf8');
  expect(migration).toContain(`(metadata -> 'exposures') @? ${DIRECT_TCP_JSONPATH};`);
  expect(migration).toContain('CREATE INDEX CONCURRENTLY IF NOT EXISTS sandboxes_direct_tcp_idx');
});
