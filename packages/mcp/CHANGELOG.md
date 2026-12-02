# @platinum-dev/mcp changelog

## Unreleased

- `browser_create` takes `headful: true`: a real Chromium window on a virtual 1920x1080 display instead of headless
  Chromium. Browser rows carry `headful`.
- Browser tools. `browser_create`, `browser_list`, `browser_get`, `browser_pause`, `browser_resume` and `browser_delete`
  manage Platinum browsers. `browser_navigate`, `browser_read_page`, `browser_screenshot`, `browser_click`,
  `browser_type`, `browser_press_key`, `browser_evaluate`, `browser_wait_for` and the `browser_tab_*` tools drive one
  over CDP. No tool returns a CDP URL: the server mints a short-lived one, keeps the connection per API key and browser,
  and reconnects after a drop or when the URL expires. They need Node.js 22 or later (built-in WebSocket) or Bun.
- `sandbox_expose` takes `protocol: "tcp"` and returns `host` and `public_port`. A tcp exposure is public, so it needs `--allow-public-expose`.

## 0.3.0

First npm release of the stdio MCP server (`platinum-mcp`).

- Defaults to the hosted API; `PLATINUM_API_URL` or `PT_API_URL` point it elsewhere.
  `PT_TOKEN` is required.
- Deleting a non-empty directory without `recurse:true` says how to remove it.
- The published package bundles its dependencies on the Platinum SDK.
