// The hosted MCP endpoint's HTTP transport and its request limits.
//
// /mcp is reachable by any signed-in account, and the CP is one Bun thread.
// Before SDK 1.30.1 the transport read a POST body of any size (up to the
// CP-wide 128 MiB cap) and processed a JSON-RPC batch of any length, so one
// request could exhaust memory or hold the event loop (GHSA-f897-62hf-6gxq).
// The SDK now refuses batches over 100 messages and bodies over its limit; the
// limit is set here rather than left at the SDK default (4 MiB) because a full
// fs_write is 5 MB of content, about 7 MB once base64-encoded.

import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';

/** Largest MCP request body: a 5 MB fs_write (≈7 MB as base64) plus JSON
 *  escaping headroom, far under the CP-wide 128 MiB request cap. */
export const MCP_MAX_REQUEST_BODY_BYTES = 16 * 1024 * 1024;

/** A stateless transport (a fresh one per request, no session ids). */
export function newMcpTransport(): WebStandardStreamableHTTPServerTransport {
  return new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
    maxRequestBodySize: MCP_MAX_REQUEST_BODY_BYTES,
  });
}
