// Shared test scaffolding — NOT a test file (bun test only runs *.test.ts).
//
// Two seams:
//  - routeMock(): a route-table `fetch` for the SDK's `fetch` override. It
//    records every call (method/path/body/query) for assertions and matches
//    method + path (string or RegExp) to a responder. Responders get a 0-based
//    `hit` counter so a single route can return a SEQUENCE (409 then 200, a
//    tagged box then an empty list, …) without any module mocking.
//  - connectServer(): wires buildServer(client) to a real MCP Client over the
//    SDK's in-memory transport pair, so tools are driven through the actual
//    MCP protocol (tools/list, tools/call).

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { Platinum } from '@platinum-dev/sdk';
import { buildServer, type BuildServerOpts } from '../src/server.js';

export interface CallRecord {
  method: string;
  path: string;
  body: unknown;
  query: Record<string, string>;
  headers: Record<string, string>;
}

export interface RouteResult {
  /** HTTP status (default 200). */
  status?: number;
  /** JSON body — serialized as application/json. */
  json?: unknown;
  /** Raw body (Uint8Array/string) — bypasses JSON serialization (for files.read). */
  raw?: Uint8Array | string;
  /** Extra response headers, merged in. Setting these on a `raw` GET /files
   *  responder ALSO opts out of the ranged-endpoint emulation below (the responder
   *  is treated as already having produced the exact window it wants to return). */
  headers?: Record<string, string>;
}

export interface RespondCtx {
  method: string;
  path: string;
  body: any;
  query: Record<string, string>;
  /** 0-based count of prior matches on THIS route — index into a response sequence. */
  hit: number;
}

export interface Route {
  method: string;
  path: string | RegExp;
  respond: (ctx: RespondCtx) => RouteResult | Promise<RouteResult>;
}

export interface Mock {
  fetch: typeof fetch;
  calls: CallRecord[];
  /** Count calls whose path EXACTLY equals `path`. */
  count(method: string, path: string): number;
  /** Count calls whose path CONTAINS `substr`. */
  countPath(method: string, substr: string): number;
}

export function routeMock(routes: Route[]): Mock {
  const calls: CallRecord[] = [];
  const hits = new Map<number, number>();

  const fetchImpl = async (input: unknown, init: any): Promise<Response> => {
    const url = new URL(String(input));
    const method = (init?.method ?? 'GET').toUpperCase();
    const pathname = url.pathname;
    const query = Object.fromEntries(url.searchParams.entries());
    const headers = Object.fromEntries(new Headers(init?.headers).entries());
    let body: unknown;
    if (typeof init?.body === 'string') {
      try { body = JSON.parse(init.body); } catch { body = init.body; }
    } else if (init?.body !== undefined) {
      body = init.body; // raw bytes (files.write) — recorded but not parsed
    }
    calls.push({ method, path: pathname, body, query, headers });

    for (let i = 0; i < routes.length; i++) {
      const r = routes[i];
      const matched = typeof r.path === 'string' ? r.path === pathname : r.path.test(pathname);
      if (r.method.toUpperCase() === method && matched) {
        const hit = hits.get(i) ?? 0;
        hits.set(i, hit + 1);
        const res = await r.respond({ method, path: pathname, body, query, hit });
        const status = res.status ?? 200;
        if (res.raw !== undefined) {
          const headers: Record<string, string> = { ...(res.headers ?? {}) };
          let bodyOut: Uint8Array | string = res.raw;
          // Ranged GET /files emulation. The SDK's files.readRange sends offset/limit
          // and reads x-total-bytes / x-pt-eof off the response to page large files.
          // A responder that returns the WHOLE file (and sets no headers of its own)
          // is served here as the requested byte window with those range headers
          // synthesized — so a plain full-file double keeps faithfully simulating the
          // ranged endpoint the handler now calls. A responder that sets its own
          // headers has already produced the exact window it wants; pass it through.
          const ranged = method === 'GET' && (query.offset !== undefined || query.limit !== undefined);
          if (ranged && res.headers === undefined) {
            const full = typeof res.raw === 'string' ? new TextEncoder().encode(res.raw) : res.raw;
            const off = Number(query.offset ?? 0);
            const lim = Number(query.limit ?? full.length);
            bodyOut = full.subarray(off, off + lim);
            headers['x-total-bytes'] = String(full.length);
            headers['x-pt-eof'] = String(off + lim >= full.length);
          }
          return new Response(bodyOut, { status, headers });
        }
        return new Response(res.json === undefined ? '' : JSON.stringify(res.json), {
          status,
          headers: { 'content-type': 'application/json', ...(res.headers ?? {}) },
        });
      }
    }
    throw new Error(`routeMock: no route for ${method} ${pathname}`);
  };

  return {
    fetch: fetchImpl as unknown as typeof fetch,
    calls,
    count: (method, path) =>
      calls.filter((c) => c.method === method.toUpperCase() && c.path === path).length,
    countPath: (method, substr) =>
      calls.filter((c) => c.method === method.toUpperCase() && c.path.includes(substr)).length,
  };
}

export interface Connected {
  client: Client;
  close: () => Promise<void>;
}

/** Drive buildServer(platinum) through the real MCP protocol over an in-memory pair. */
export async function connectServer(platinum: Platinum, opts?: BuildServerOpts): Promise<Connected> {
  const [clientT, serverT] = InMemoryTransport.createLinkedPair();
  const server = buildServer(platinum, opts);
  await server.connect(serverT);
  const client = new Client({ name: 'mcp-test', version: '0.0.0' });
  await client.connect(clientT);
  return {
    client,
    close: async () => { await client.close(); },
  };
}

/** A tool-call result as it comes back over the protocol. */
export interface ToolCallResult {
  content: Array<{ type: string; text?: string }>;
  structuredContent?: Record<string, any>;
  isError?: boolean;
}

/** callTool + a convenience accessor for the first text block. */
export async function callTool(
  client: Client,
  name: string,
  args: Record<string, unknown>,
): Promise<ToolCallResult & { text: string }> {
  const res = (await client.callTool({ name, arguments: args })) as unknown as ToolCallResult;
  const text = res.content.map((b) => b.text ?? '').join('\n');
  return { ...res, text };
}
