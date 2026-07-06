// Platinum MCP server — exposes sandbox lifecycle, exec, files, run-code, git
// and fork as tools over the Model Context Protocol (stdio transport).
//
// Usage:
//   PT_API_URL=http://51.159.202.231:3000 PT_TOKEN=<token> bun mcp-server/index.ts
//
// Or via the CLI:  aec mcp        (runs this script)
//
// Wire into Claude Desktop / Cursor / Windsurf by adding to their MCP config:
//   {"mcpServers": {"aec": {"command": "aec", "args": ["mcp"], "env": {
//      "PT_API_URL": "http://...", "PT_TOKEN": "..."}}}}
//
// Protocol: JSON-RPC 2.0 over line-delimited JSON on stdio.

const API = process.env.PT_API_URL ?? 'http://127.0.0.1:3000';
const TOKEN = process.env.PT_TOKEN;
if (!TOKEN) {
  // Fail loud, not silent. A hardcoded dev fallback in an MCP server that ends
  // up in a user's Claude Desktop config could quietly authenticate against a
  // production cluster if the operator forgot to rotate the dev token.
  console.error('[aec-mcp] PT_TOKEN env var is required — refusing to start.');
  console.error('[aec-mcp] Mint one in the dashboard → Account → API keys, then set PT_TOKEN in your MCP server config.');
  process.exit(2);
}

const VERSION = '0.1.0';
const PROTOCOL_VERSION = '2025-03-26';   // current MCP spec

// ── Tool catalog ──────────────────────────────────────────────────────────
// Each tool has a name, description, input schema, and a handler that returns
// `content` (array of text blocks). We translate every call to our /v1 REST API.
const TOOLS: Record<string, { description: string; inputSchema: any; handler: (args: any) => Promise<any> }> = {
  sandbox_create: {
    description: "Create a new sandbox. E2B-style. Returns its id; the sandbox is usually 'running' within ~30 ms via the warm pool.",
    inputSchema: {
      type: 'object',
      properties: {
        template: { type: 'string', description: 'Template name, e.g. "pt-base" or "aec-python".', default: 'pt-base' },
        cpu:    { type: 'integer', minimum: 1, maximum: 16, default: 1 },
        ram_mb: { type: 'integer', minimum: 128, maximum: 32768, default: 256 },
        disk_gb:{ type: 'integer', minimum: 1, maximum: 100, default: 1 },
        env:    { type: 'object', description: 'Env vars exported in the guest at boot.' },
        language: { type: 'string', enum: ['python','bash','node','sh'], description: 'Default language for run_code.' },
        auto_stop_minutes: { type: 'integer', description: 'Auto-stop after N min idle. 0 = off.' },
      },
    },
    handler: async (a) => api('POST', '/v1/sandboxes', a),
  },
  sandbox_list: {
    description: "List sandboxes scoped to your org. Optional state filter.",
    inputSchema: { type:'object', properties: { state: { type:'string' }, limit: { type:'integer', default: 50 } } },
    handler: async (a) => api('GET', `/v1/sandboxes${query(a)}`),
  },
  sandbox_get: {
    description: "Get a sandbox by id.",
    inputSchema: { type:'object', required:['id'], properties: { id: { type:'string' } } },
    handler: async (a) => api('GET', `/v1/sandboxes/${a.id}`),
  },
  sandbox_delete: {
    description: "Delete a sandbox.",
    inputSchema: { type:'object', required:['id'], properties: { id: { type:'string' } } },
    handler: async (a) => api('DELETE', `/v1/sandboxes/${a.id}`),
  },
  exec: {
    description: "Run a shell command inside a sandbox. Returns stdout, stderr, exit_code. ~8 ms p50.",
    inputSchema: {
      type:'object', required:['id', 'cmd'],
      properties: { id: { type:'string' }, cmd: { type:'array', items:{type:'string'}, description:'argv, e.g. ["uname","-a"]' }, timeout_ms: { type:'integer', default: 30000 } },
    },
    handler: async ({ id, cmd, timeout_ms }) => api('POST', `/v1/sandboxes/${id}/exec`, { cmd, timeout_ms }),
  },
  run_code: {
    description: "Run code (Python/Bash/Node) in a sandbox. If `lang` is omitted, falls back to the sandbox's default language.",
    inputSchema: {
      type:'object', required:['id', 'code'],
      properties: {
        id: { type:'string' },
        code: { type:'string', description: 'Source code. Up to 1 MiB.' },
        lang: { type:'string', enum:['python','bash','node','sh'] },
        timeout_ms: { type:'integer', default: 30000 },
      },
    },
    handler: async ({ id, ...rest }) => api('POST', `/v1/sandboxes/${id}/run-code`, rest),
  },
  fork: {
    description: "Snapshot + clone in one call (66 ms total). Returns the new sandbox's id.",
    inputSchema: { type:'object', required:['id'], properties: { id: { type:'string' } } },
    handler: async ({ id }) => api('POST', `/v1/sandboxes/${id}/fork`, {}),
  },
  pause: {
    description: "Freeze a running sandbox to disk; cheap to resume.",
    inputSchema: { type:'object', required:['id'], properties: { id: { type:'string' } } },
    handler: async ({ id }) => api('POST', `/v1/sandboxes/${id}/pause`, {}),
  },
  resume: {
    description: "Resume a stopped sandbox.",
    inputSchema: { type:'object', required:['id'], properties: { id: { type:'string' } } },
    handler: async ({ id }) => api('POST', `/v1/sandboxes/${id}/resume`, {}),
  },

  file_read: {
    description: "Read a file from inside a sandbox. Returns text content (UTF-8).",
    inputSchema: { type:'object', required:['id', 'path'], properties: { id:{type:'string'}, path:{type:'string'} } },
    handler: async ({ id, path }) => {
      const r = await rawApi('GET', `/v1/sandboxes/${id}/files?path=${encodeURIComponent(path)}`);
      const txt = await r.text();
      if (!r.ok) throw new Error(`${r.status} ${txt}`);
      return { path, content: txt };
    },
  },
  file_write: {
    description: "Write text content to a file inside a sandbox. Creates parent dirs only if they exist; use mkdir first otherwise.",
    inputSchema: {
      type:'object', required:['id','path','content'],
      properties: { id:{type:'string'}, path:{type:'string'}, content:{type:'string'}, mode:{type:'string', default:'0644'} },
    },
    handler: async ({ id, path, content, mode }) => {
      const r = await fetch(`${API}/v1/sandboxes/${id}/files?path=${encodeURIComponent(path)}&mode=${mode||'0644'}`, {
        method: 'PUT', headers: { 'Authorization': 'Bearer ' + TOKEN }, body: content,
      });
      const j = await r.json();
      if (!r.ok) throw new Error(JSON.stringify(j));
      return j;
    },
  },
  file_list: {
    description: "List a directory inside a sandbox.",
    inputSchema: { type:'object', required:['id','path'], properties: { id:{type:'string'}, path:{type:'string'} } },
    handler: async ({ id, path }) => api('GET', `/v1/sandboxes/${id}/files/list?path=${encodeURIComponent(path)}`),
  },
  file_find: {
    description: "Find filenames matching a glob (`*.ts`, `**.py`, etc.) under a path. Up to `max` results.",
    inputSchema: { type:'object', required:['id','path','pattern'], properties: { id:{type:'string'}, path:{type:'string'}, pattern:{type:'string'}, max:{type:'integer',default:500} } },
    handler: async ({ id, path, pattern, max }) => api('GET', `/v1/sandboxes/${id}/files/find?path=${encodeURIComponent(path)}&pattern=${encodeURIComponent(pattern)}&max=${max||500}`),
  },
  file_grep: {
    description: "Recursive grep across files. Returns lines as `file:line:content`.",
    inputSchema: { type:'object', required:['id','path','pattern'], properties: { id:{type:'string'}, path:{type:'string'}, pattern:{type:'string'}, max:{type:'integer',default:500} } },
    handler: async ({ id, path, pattern, max }) => api('GET', `/v1/sandboxes/${id}/files/grep?path=${encodeURIComponent(path)}&pattern=${encodeURIComponent(pattern)}&max=${max||500}`),
  },

  session_create: {
    description: "Open a persistent shell session in a sandbox. State (cwd) survives across exec calls.",
    inputSchema: { type:'object', required:['id'], properties: { id:{type:'string'}, cwd:{type:'string', default:'/root'} } },
    handler: async ({ id, cwd }) => api('POST', `/v1/sandboxes/${id}/sessions`, { cwd: cwd || '/root' }),
  },
  session_exec: {
    description: "Run a shell command in a session. `cd` changes persist for the next call. Returns stdout, stderr, exit_code, cwd.",
    inputSchema: { type:'object', required:['id','session_id','cmd'], properties: { id:{type:'string'}, session_id:{type:'string'}, cmd:{type:'string'}, timeout_ms:{type:'integer', default: 60000} } },
    handler: async ({ id, session_id, cmd, timeout_ms }) => api('POST', `/v1/sandboxes/${id}/sessions/${session_id}/exec`, { cmd, timeout_ms }),
  },

  git_clone: {
    description: "git clone inside a sandbox. Supports private repos via username/password (token auth: pass token as password).",
    inputSchema: {
      type:'object', required:['id','url','path'],
      properties: { id:{type:'string'}, url:{type:'string'}, path:{type:'string'}, branch:{type:'string'}, depth:{type:'integer'}, username:{type:'string'}, password:{type:'string'} },
    },
    handler: async ({ id, ...rest }) => api('POST', `/v1/sandboxes/${id}/git/clone`, rest),
  },

  template_list: {
    description: "List available templates with their state, image, content_hash.",
    inputSchema: { type:'object', properties: {} },
    handler: async () => api('GET', '/v1/templates'),
  },
  template_from_image: {
    description: "Build a new template from a Docker / OCI image. Async — poll template_list for state=ready (or state=failed with build_logs).",
    inputSchema: {
      type:'object', required:['name','image'],
      properties: {
        name: { type:'string' }, image: { type:'string', description:'e.g. "ubuntu:22.04", "python:3.13-slim". Pinned tag or @sha256 — :latest is rejected.' },
        entrypoint: { type:'string' },
        default_cpu: { type:'integer', default: 1 }, default_ram_mb: { type:'integer', default: 512 },
        default_disk_gb: { type:'integer', default: 2 }, size_mb: { type:'integer', default: 1024 },
      },
    },
    handler: async (a) => api('POST', '/v1/templates/from-image', a),
  },

  metrics: {
    description: "CPU / RAM / disk / load for a sandbox.",
    inputSchema: { type:'object', required:['id'], properties: { id:{type:'string'} } },
    handler: async ({ id }) => api('GET', `/v1/sandboxes/${id}/metrics`),
  },
};

// ── API helpers ───────────────────────────────────────────────────────────
async function rawApi(method: string, path: string, body?: any): Promise<Response> {
  return fetch(API + path, {
    method,
    headers: { 'Authorization': 'Bearer ' + TOKEN, 'Content-Type': 'application/json' },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
}
async function api(method: string, path: string, body?: any): Promise<any> {
  const r = await rawApi(method, path, body);
  const txt = await r.text();
  if (!r.ok) throw new Error(`${r.status} ${txt}`);
  try { return JSON.parse(txt); } catch { return { raw: txt }; }
}
function query(obj: Record<string, any> = {}): string {
  const parts = Object.entries(obj).filter(([_, v]) => v !== undefined && v !== null).map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`);
  return parts.length ? '?' + parts.join('&') : '';
}

// ── JSON-RPC stdio loop ───────────────────────────────────────────────────
function send(msg: any): void {
  process.stdout.write(JSON.stringify(msg) + '\n');
}
function reply(id: any, result: any): void { send({ jsonrpc: '2.0', id, result }); }
function err(id: any, code: number, message: string): void { send({ jsonrpc: '2.0', id, error: { code, message } }); }

async function handle(msg: any): Promise<void> {
  const { id, method, params } = msg;
  try {
    switch (method) {
      case 'initialize':
        return reply(id, {
          protocolVersion: PROTOCOL_VERSION,
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: 'aec', version: VERSION },
        });
      case 'initialized':
      case 'notifications/initialized':
        return; // notification, no reply
      case 'tools/list':
        return reply(id, {
          tools: Object.entries(TOOLS).map(([name, t]) => ({ name, description: t.description, inputSchema: t.inputSchema })),
        });
      case 'tools/call': {
        const { name, arguments: args } = params ?? {};
        const tool = TOOLS[name];
        if (!tool) return err(id, -32601, `unknown tool: ${name}`);
        try {
          const result = await tool.handler(args ?? {});
          return reply(id, {
            content: [{ type: 'text', text: typeof result === 'string' ? result : JSON.stringify(result, null, 2) }],
          });
        } catch (e: any) {
          return reply(id, {
            content: [{ type: 'text', text: `Error: ${e.message}` }],
            isError: true,
          });
        }
      }
      case 'ping':
        return reply(id, {});
      default:
        return err(id, -32601, `method not found: ${method}`);
    }
  } catch (e: any) {
    return err(id, -32603, e.message);
  }
}

// Newline-delimited JSON read loop. Track in-flight handle() promises so we
// can drain them before exiting when stdin closes (otherwise a heredoc test
// that pipes 3 requests and then closes EOF can cause the process to exit
// mid-await on the last one).
let buf = '';
const inflight = new Set<Promise<void>>();
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buf += chunk;
  let nl;
  while ((nl = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (!line) continue;
    let parsed: any;
    try { parsed = JSON.parse(line); } catch (e: any) { err(null, -32700, 'parse error: ' + e.message); continue; }
    const p = handle(parsed).finally(() => inflight.delete(p));
    inflight.add(p);
  }
});
process.stdin.on('end', async () => {
  // Wait for any in-flight tools/call to finish, then exit cleanly.
  while (inflight.size) await Promise.race(Array.from(inflight));
  process.exit(0);
});

// stderr banner so the user can see we started.
process.stderr.write(`[aec-mcp] ready · API=${API} · tools=${Object.keys(TOOLS).length}\n`);
