# @platinum-dev/mcp changelog

## 0.3.0

First npm release of the stdio MCP server (`platinum-mcp`).

- Defaults to the hosted API; `PLATINUM_API_URL` or `PT_API_URL` point it elsewhere.
  `PT_TOKEN` is required.
- Deleting a non-empty directory without `recurse:true` says how to remove it.
- The published package bundles its dependencies on the Platinum SDK.
