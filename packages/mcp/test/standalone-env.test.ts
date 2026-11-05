// The standalone entry (index.ts, the published `platinum-mcp` bin) must honour
// the same confinement and permission env vars as `pt mcp start`. It used to
// build the server with no options, so PT_MCP_CONFINE_SANDBOX was ignored and
// an agent could run commands in any sandbox the token reached.

import { describe, it, expect, afterAll } from 'bun:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { join } from 'node:path';
import { serverOptionsFromEnv } from '../src/envOptions.js';

describe('serverOptionsFromEnv', () => {
  it('reads every variable pt mcp start reads', () => {
    expect(serverOptionsFromEnv({
      PT_MCP_PERMISSIONS: 'read, exec',
      PT_MCP_CONFINE_SANDBOX: 'sbx_A',
      PT_MCP_ALLOW_PUBLIC_EXPOSE: '1',
    })).toEqual({ permissions: ['read', 'exec'], confinedSandboxId: 'sbx_A', allowPublicExpose: true });
    expect(serverOptionsFromEnv({ PT_MCP_SANDBOX: 'sbx_P', PT_MCP_ALLOW_PUBLIC_EXPOSE: 'false' }))
      .toEqual({ pinnedSandboxId: 'sbx_P' });
    expect(serverOptionsFromEnv({})).toEqual({});
  });

  it('refuses values that would widen what the server allows', () => {
    expect(() => serverOptionsFromEnv({ PT_MCP_PERMISSIONS: 'read,root' })).toThrow('root');
    expect(() => serverOptionsFromEnv({ PT_MCP_PERMISSIONS: ' , ' })).toThrow('empty');
    expect(() => serverOptionsFromEnv({ PT_MCP_CONFINE_SANDBOX: ' ' })).toThrow('empty');
    expect(() => serverOptionsFromEnv({ PT_MCP_CONFINE_SANDBOX: 'sbx_A', PT_MCP_SANDBOX: 'sbx_B' })).toThrow('different');
  });
});

describe('standalone entry', () => {
  const calls: string[] = [];
  const api = Bun.serve({
    port: 0,
    fetch(req) {
      calls.push(`${req.method} ${new URL(req.url).pathname}`);
      return Response.json({ result: { stdout: 'ran', stderr: '', exit_code: 0 } });
    },
  });
  afterAll(() => api.stop(true));

  it('confines run_command to PT_MCP_CONFINE_SANDBOX', async () => {
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [join(import.meta.dir, '..', 'index.ts')],
      env: {
        PATH: process.env.PATH ?? '',
        PT_API_URL: `http://127.0.0.1:${api.port}`,
        PT_TOKEN: 'pt_live_test',
        PT_MCP_CONFINE_SANDBOX: 'sbx_A',
        PT_MCP_PERMISSIONS: 'read,exec,write,manage',
      },
      stderr: 'ignore',
    });
    const client = new Client({ name: 'test', version: '0' });
    await client.connect(transport);
    try {
      const tools = (await client.listTools()).tools.map((t) => t.name);
      // manage was granted, so sandbox_expose is registered; confinement still
      // withholds create and delete.
      expect(tools).toContain('sandbox_expose');
      expect(tools).not.toContain('sandbox_create');
      const res = await client.callTool({ name: 'run_command', arguments: { sandbox_id: 'sbx_B', command: 'id' } });
      expect(res.isError).toBe(true);
      expect(JSON.stringify(res.content)).toContain('sbx_A');
      expect(calls).toEqual([]);
    } finally {
      await client.close();
    }
  }, 20_000);
});
