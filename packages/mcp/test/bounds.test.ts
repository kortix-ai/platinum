// T3 — input bounds on every tool field (§5) + the public-expose gate (§2.4).
// Over-max inputs are rejected at the Zod schema layer (isError) with ZERO SDK
// traffic; the authoritative fs_write byte cap stays in-handler.

import { describe, it, expect } from 'bun:test';
import { Platinum } from '@platinum-dev/sdk';
import { connectServer, callTool, routeMock, type Route } from './helpers.js';
import { ALL_PERMISSIONS, MAX_TOOL_INPUT_ELEMENTS } from '../src/server.js';

const pt = (f: typeof fetch) => new Platinum({ token: 'x', apiUrl: 'http://mock', fetch: f });
const S = 'sbx1';
const FILES = /^\/v1\/sandboxes\/[^/]+\/files$/;
const EXPOSE = /^\/v1\/sandboxes\/[^/]+\/expose$/;
const EXEC = /^\/v1\/sandboxes\/[^/]+\/exec$/;
const CREATE = '/v1/sandboxes';

describe('T3.1 field bounds — max+1 rejected pre-SDK', () => {
  // Each case: an argument one over its documented max. Expect a validation
  // isError and no control-plane traffic at all.
  const overMax: Array<{ tool: string; args: Record<string, unknown>; note: string }> = [
    { tool: 'run_command', args: { command: 'a'.repeat(262_145) }, note: 'command 256KiB+1' },
    { tool: 'run_command', args: { sandbox_id: 'a'.repeat(129), command: 'x' }, note: 'sandbox_id 128+1' },
    { tool: 'fs_read', args: { sandbox_id: S, path: 'a'.repeat(4097) }, note: 'path 4096+1' },
    { tool: 'fs_read', args: { sandbox_id: S, path: '/f', offset: 1_073_741_825 }, note: 'offset 1GiB+1' },
    { tool: 'fs_search', args: { sandbox_id: S, path: '/', pattern: 'a'.repeat(513), mode: 'name' }, note: 'pattern 512+1' },
    { tool: 'sandbox_list', args: { state: 'a'.repeat(33) }, note: 'state 32+1' },
    { tool: 'sandbox_expose', args: { sandbox_id: S, port: 8080, ttl_seconds: 2_592_001 }, note: 'ttl 30d+1' },
    { tool: 'sandbox_create', args: { template: 'a'.repeat(129) }, note: 'template 128+1' },
    { tool: 'sandbox_create', args: { name: 'a'.repeat(129) }, note: 'name 128+1' },
    { tool: 'sandbox_delete', args: { ids: ['a'.repeat(129)] }, note: 'ids element 128+1' },
  ];
  for (const c of overMax) {
    it(`rejects ${c.tool}: ${c.note}`, async () => {
      const m = routeMock([]); // any SDK call throws "no route"
      const { client, close } = await connectServer(pt(m.fetch), { permissions: ALL_PERMISSIONS });
      const res = await callTool(client, c.tool, c.args);
      expect(res.isError).toBe(true);
      expect(m.calls.length).toBe(0);
      await close();
    });
  }

  it('at-max values PASS the schema (proceed to the SDK)', async () => {
    const m = routeMock([{ method: 'POST', path: EXEC, respond: () => ({ json: { result: { stdout: 'ok', stderr: '', exit_code: 0 } } }) }]);
    const { client, close } = await connectServer(pt(m.fetch), { permissions: ALL_PERMISSIONS });
    // command at exactly 256 KiB, sandbox_id at exactly 128 chars.
    const res = await callTool(client, 'run_command', { sandbox_id: 's'.repeat(128), command: 'a'.repeat(262_144) });
    expect(res.isError).toBeFalsy();
    expect(m.countPath('POST', '/exec')).toBe(1);
    await close();
  });
});

describe('T3.2 fs_write byte cap (authoritative, in-handler)', () => {
  it('5 MB of ASCII passes; the PUT carries all bytes', async () => {
    const m = routeMock([{ method: 'PUT', path: FILES, respond: () => ({ status: 200 }) }]);
    const { client, close } = await connectServer(pt(m.fetch));
    const res = await callTool(client, 'fs_write', { sandbox_id: S, path: '/f', content: 'a'.repeat(5 * 1024 * 1024) });
    expect(res.isError).toBeFalsy();
    expect(res.structuredContent!.bytes_written).toBe(5 * 1024 * 1024);
    expect(m.countPath('PUT', '/files')).toBe(1);
    await close();
  });

  it('2M "€" (6 MB UTF-8) → byte-check error mentions 5 MB, zero PUT', async () => {
    const m = routeMock([{ method: 'PUT', path: FILES, respond: () => ({ status: 200 }) }]);
    const { client, close } = await connectServer(pt(m.fetch));
    const res = await callTool(client, 'fs_write', { sandbox_id: S, path: '/f', content: '€'.repeat(2_000_000) });
    expect(res.isError).toBe(true);
    expect(res.text).toContain('5 MB');
    expect(m.countPath('PUT', '/files')).toBe(0);
    await close();
  });
});

describe('T3.3 fs_write char cap (Zod, before TextEncoder)', () => {
  it('7,100,001 chars → rejected pre-parse, zero PUT', async () => {
    const m = routeMock([{ method: 'PUT', path: FILES, respond: () => ({ status: 200 }) }]);
    const { client, close } = await connectServer(pt(m.fetch));
    const res = await callTool(client, 'fs_write', { sandbox_id: S, path: '/f', content: 'a'.repeat(7_100_001) });
    expect(res.isError).toBe(true);
    expect(m.calls.length).toBe(0);
    await close();
  });
});

describe('T3.4 sandbox_create env bounds', () => {
  const bad: Array<{ env: Record<string, string>; note: string }> = [
    { env: Object.fromEntries(Array.from({ length: 65 }, (_, i) => [`k${i}`, 'v'])), note: '65 keys' },
    { env: { ['k'.repeat(129)]: 'v' }, note: '129-char key' },
    { env: { k: 'v'.repeat(4097) }, note: '4097-char value' },
  ];
  for (const c of bad) {
    it(`rejects env with ${c.note}`, async () => {
      const m = routeMock([]);
      const { client, close } = await connectServer(pt(m.fetch), { permissions: ALL_PERMISSIONS });
      const res = await callTool(client, 'sandbox_create', { template: 'pt-base', env: c.env });
      expect(res.isError).toBe(true);
      expect(m.count('POST', CREATE)).toBe(0);
      await close();
    });
  }
});

describe('T3.5 / T3.6 public-expose gate', () => {
  it('T3.5 public:true without allowPublicExpose → isError names the flag, zero SDK', async () => {
    const m = routeMock([{ method: 'POST', path: EXPOSE, respond: () => ({ json: { url: 'http://edge/x', port: 8080, public: true } }) }]);
    const { client, close } = await connectServer(pt(m.fetch), { permissions: ALL_PERMISSIONS });
    const res = await callTool(client, 'sandbox_expose', { sandbox_id: S, port: 8080, public: true });
    expect(res.isError).toBe(true);
    expect(res.text).toContain('--allow-public-expose');
    expect(m.calls.length).toBe(0); // rejected before the SDK expose
    await close();
  });

  it('T3.5 public:false proceeds (one POST /expose)', async () => {
    const m = routeMock([{ method: 'POST', path: EXPOSE, respond: () => ({ json: { url: 'http://edge/x', port: 8080, public: false } }) }]);
    const { client, close } = await connectServer(pt(m.fetch), { permissions: ALL_PERMISSIONS });
    const res = await callTool(client, 'sandbox_expose', { sandbox_id: S, port: 8080 });
    expect(res.isError).toBeFalsy();
    expect(m.countPath('POST', '/expose')).toBe(1);
    await close();
  });

  it('T3.6 public:true WITH allowPublicExpose → POST body public:true', async () => {
    const m = routeMock([{ method: 'POST', path: EXPOSE, respond: () => ({ json: { url: 'http://edge/x', port: 8080, public: true } }) }]);
    const { client, close } = await connectServer(pt(m.fetch), { permissions: ALL_PERMISSIONS, allowPublicExpose: true });
    const res = await callTool(client, 'sandbox_expose', { sandbox_id: S, port: 8080, public: true });
    expect(res.isError).toBeFalsy();
    const exposeCall = m.calls.find((c) => c.method === 'POST' && c.path.endsWith('/expose'));
    expect((exposeCall!.body as { public?: boolean }).public).toBe(true);
    await close();
  });

  it('T3.7 protocol:tcp is public, so it needs allowPublicExpose too', async () => {
    const tcp = { url: 'tcp://25565-x.sbx.test:20000', port: 25565, public: true, protocol: 'tcp', host: '25565-x.sbx.test', public_port: 20000 };
    const blocked = routeMock([{ method: 'POST', path: EXPOSE, respond: () => ({ json: tcp }) }]);
    const a = await connectServer(pt(blocked.fetch), { permissions: ALL_PERMISSIONS });
    const denied = await callTool(a.client, 'sandbox_expose', { sandbox_id: S, port: 25565, protocol: 'tcp' });
    expect(denied.isError).toBe(true);
    expect(blocked.calls.length).toBe(0);
    await a.close();

    const m = routeMock([{ method: 'POST', path: EXPOSE, respond: () => ({ json: tcp }) }]);
    const b = await connectServer(pt(m.fetch), { permissions: ALL_PERMISSIONS, allowPublicExpose: true });
    const res = await callTool(b.client, 'sandbox_expose', { sandbox_id: S, port: 25565, protocol: 'tcp' });
    expect(res.isError).toBeFalsy();
    expect(res.text).toContain('25565-x.sbx.test:20000');
    expect(m.calls.find((c) => c.method === 'POST' && c.path.endsWith('/expose'))!.body).toEqual({ port: 25565, protocol: 'tcp' });
    await b.close();
  });
});

describe('T3.x tool input element cap (GHSA-46jr-4wx8-v453)', () => {
  // The env map's "≤ 64 vars" refine only runs after zod has walked every key,
  // so without the SDK's element cap one call inside the body limit could make
  // the server validate millions of entries. The cap refuses the call before
  // any schema runs.
  const envOf = (n: number) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`K${i}`, 'v']));

  it(`refuses a call with more than ${MAX_TOOL_INPUT_ELEMENTS} elements before validating it`, async () => {
    const m = routeMock([]);
    const { client, close } = await connectServer(pt(m.fetch), { permissions: ALL_PERMISSIONS });
    const res = await callTool(client, 'sandbox_create', { env: envOf(MAX_TOOL_INPUT_ELEMENTS + 1) });
    expect(res.isError).toBe(true);
    expect(res.text).toContain(`more than the maximum of ${MAX_TOOL_INPUT_ELEMENTS} elements`);
    expect(m.calls.length).toBe(0);
    await close();
  });

  it('a legitimate call (64 env vars) is not touched by the cap', async () => {
    const m = routeMock([]);
    const { client, close } = await connectServer(pt(m.fetch), { permissions: ALL_PERMISSIONS });
    const res = await callTool(client, 'sandbox_create', { env: envOf(64) });
    expect(res.text).not.toContain('maximum of');
    expect(m.calls.length).toBeGreaterThan(0); // got past validation to the SDK
    await close();
  });
});
