// The hosted MCP transport refuses oversized bodies and long JSON-RPC batches
// before any tool runs (GHSA-f897-62hf-6gxq), and still takes a full fs_write.

import { describe, it, expect } from 'bun:test';
import { buildServer, Platinum } from '../../../packages/mcp/src/server.ts';
import { MCP_MAX_REQUEST_BODY_BYTES, newMcpTransport } from './mcpTransport';

const HEADERS = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' };

async function post(body: string): Promise<Response> {
  const calls: string[] = [];
  const client = new Platinum({
    token: 'x', apiUrl: 'http://mock',
    fetch: (async (u: unknown) => { calls.push(String(u)); return new Response('{}', { status: 404 }); }) as typeof fetch,
  });
  const server = buildServer(client);
  const transport = newMcpTransport();
  await server.connect(transport);
  return transport.handleRequest(new Request('http://localhost/mcp', { method: 'POST', headers: HEADERS, body }));
}

const ping = (id: number) => ({ jsonrpc: '2.0', id, method: 'ping' });

describe('hosted MCP transport limits', () => {
  it('refuses a body over the cap with 413', async () => {
    const pad = 'a'.repeat(MCP_MAX_REQUEST_BODY_BYTES + 1);
    const res = await post(JSON.stringify({ ...ping(1), params: { pad } }));
    expect(res.status).toBe(413);
  });

  it('refuses a JSON-RPC batch longer than 100 messages', async () => {
    const res = await post(JSON.stringify(Array.from({ length: 101 }, (_, i) => ping(i + 1))));
    expect(res.status).toBe(400);
  });

  it('accepts a body the size of a full 5 MB fs_write sent as base64', async () => {
    const content = Buffer.alloc(5 * 1024 * 1024, 7).toString('base64'); // ≈7 MB
    const res = await post(JSON.stringify({
      jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: 'fs_write', arguments: { sandbox_id: 'sbx1', path: '/f', content, encoding: 'base64' } },
    }));
    expect(res.status).not.toBe(413);
    expect(res.status).not.toBe(400);
  });
});
