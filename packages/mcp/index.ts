// Platinum MCP server — exposes sandbox lifecycle, exec, run-code, files,
// sessions, git and templates as tools over the Model Context Protocol
// (stdio transport, official @modelcontextprotocol/sdk).
//
// Usage:
//   PT_API_URL=https://api.platinum.dev PT_TOKEN=<token> bun packages/mcp/index.ts
//
// Wire into Claude Desktop / Cursor / Windsurf by adding to their MCP config:
//   {"mcpServers": {"platinum": {"command": "bun", "args": ["<repo>/packages/mcp/index.ts"],
//      "env": {"PT_API_URL": "http://...", "PT_TOKEN": "..."}}}}

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';

const API = process.env.PT_API_URL ?? 'http://127.0.0.1:3000';
const TOKEN = process.env.PT_TOKEN;
if (!TOKEN) {
  // Fail loud, not silent. A hardcoded dev fallback in an MCP server that ends
  // up in a user's Claude Desktop config could quietly authenticate against a
  // production cluster if the operator forgot to rotate the dev token.
  console.error('[platinum-mcp] PT_TOKEN env var is required — refusing to start.');
  console.error('[platinum-mcp] Mint one in the dashboard → Account → API keys, then set PT_TOKEN in your MCP server config.');
  process.exit(2);
}

const VERSION = '0.1.0';

// ── API helpers ───────────────────────────────────────────────────────────
async function rawApi(method: string, path: string, body?: unknown): Promise<Response> {
  return fetch(API + path, {
    method,
    headers: { 'Authorization': 'Bearer ' + TOKEN, 'Content-Type': 'application/json' },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
}
async function api(method: string, path: string, body?: unknown): Promise<any> {
  const r = await rawApi(method, path, body);
  const txt = await r.text();
  if (!r.ok) throw new Error(`${r.status} ${txt}`);
  try { return JSON.parse(txt); } catch { return { raw: txt }; }
}
function query(obj: Record<string, unknown> = {}): string {
  const parts = Object.entries(obj)
    .filter(([, v]) => v !== undefined && v !== null)
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`);
  return parts.length ? '?' + parts.join('&') : '';
}

// Wrap a handler so its result becomes a text content block and thrown errors
// become isError tool results instead of protocol errors.
type ToolResult = { content: Array<{ type: 'text'; text: string }>; isError?: boolean };
function asResult(v: unknown): ToolResult {
  return { content: [{ type: 'text', text: typeof v === 'string' ? v : JSON.stringify(v, null, 2) }] };
}
function tool<A extends z.ZodRawShape>(
  name: string, description: string, inputSchema: A,
  handler: (args: z.objectOutputType<A, z.ZodTypeAny>) => Promise<unknown>,
): void {
  server.registerTool(name, { description, inputSchema }, async (args: any): Promise<ToolResult> => {
    try {
      return asResult(await handler(args ?? {}));
    } catch (e: any) {
      return { content: [{ type: 'text', text: `Error: ${e?.message ?? e}` }], isError: true };
    }
  });
}

const server = new McpServer({ name: 'platinum-mcp', version: VERSION });

// ── Sandbox lifecycle ─────────────────────────────────────────────────────
tool('sandbox_create',
  'Create a new sandbox microVM. Returns its id and current provisioning state.',
  {
    template: z.string().default('pt-base').describe('Template name, e.g. "pt-base".'),
    cpu: z.number().int().min(1).max(16).optional(),
    ram_mb: z.number().int().min(128).max(32768).optional(),
    disk_gb: z.number().int().min(1).max(100).optional(),
    env: z.record(z.string()).optional().describe('Env vars exported in the guest at boot.'),
    language: z.enum(['python', 'bash', 'node', 'sh']).optional().describe('Default language for run_code.'),
    auto_stop_minutes: z.number().int().optional().describe('Auto-stop after N min idle. 0 = off.'),
  },
  async (a) => api('POST', '/v1/sandboxes', a));

tool('sandbox_list',
  'List sandboxes scoped to your org. Optional state filter.',
  { state: z.string().optional(), limit: z.number().int().default(50) },
  async (a) => api('GET', `/v1/sandboxes${query(a)}`));

tool('sandbox_get', 'Get a sandbox by id.',
  { id: z.string() },
  async ({ id }) => api('GET', `/v1/sandboxes/${id}`));

tool('sandbox_delete', 'Delete a sandbox.',
  { id: z.string() },
  async ({ id }) => api('DELETE', `/v1/sandboxes/${id}`));

tool('fork', "Snapshot + clone in one call. Returns the new sandbox's id.",
  { id: z.string() },
  async ({ id }) => api('POST', `/v1/sandboxes/${id}/fork`, {}));

tool('pause', 'Freeze a running sandbox to disk; cheap to resume.',
  { id: z.string() },
  async ({ id }) => api('POST', `/v1/sandboxes/${id}/pause`, {}));

tool('resume', 'Resume a stopped sandbox.',
  { id: z.string() },
  async ({ id }) => api('POST', `/v1/sandboxes/${id}/resume`, {}));

// ── Exec / run-code ───────────────────────────────────────────────────────
tool('exec', 'Run a shell command inside a sandbox. Returns stdout, stderr, exit_code.',
  {
    id: z.string(),
    cmd: z.array(z.string()).describe('argv, e.g. ["uname","-a"]'),
    timeout_ms: z.number().int().default(30000),
  },
  async ({ id, cmd, timeout_ms }) => api('POST', `/v1/sandboxes/${id}/exec`, { cmd, timeout_ms }));

tool('run_code', "Run code (Python/Bash/Node) in a sandbox. If `lang` is omitted, falls back to the sandbox's default language.",
  {
    id: z.string(),
    code: z.string().describe('Source code. Up to 1 MiB.'),
    lang: z.enum(['python', 'bash', 'node', 'sh']).optional(),
    timeout_ms: z.number().int().default(30000),
  },
  async ({ id, ...rest }) => api('POST', `/v1/sandboxes/${id}/run-code`, rest));

// ── Files ─────────────────────────────────────────────────────────────────
tool('file_read', 'Read a file from inside a sandbox. Returns text content (UTF-8).',
  { id: z.string(), path: z.string() },
  async ({ id, path }) => {
    const r = await rawApi('GET', `/v1/sandboxes/${id}/files?path=${encodeURIComponent(path)}`);
    const txt = await r.text();
    if (!r.ok) throw new Error(`${r.status} ${txt}`);
    return { path, content: txt };
  });

tool('file_write', 'Write text content to a file inside a sandbox. Creates parent dirs only if they exist; use mkdir first otherwise.',
  { id: z.string(), path: z.string(), content: z.string(), mode: z.string().default('0644') },
  async ({ id, path, content, mode }) => {
    const r = await fetch(`${API}/v1/sandboxes/${id}/files?path=${encodeURIComponent(path)}&mode=${mode || '0644'}`, {
      method: 'PUT', headers: { 'Authorization': 'Bearer ' + TOKEN }, body: content,
    });
    const j = await r.json();
    if (!r.ok) throw new Error(JSON.stringify(j));
    return j;
  });

tool('file_list', 'List a directory inside a sandbox.',
  { id: z.string(), path: z.string() },
  async ({ id, path }) => api('GET', `/v1/sandboxes/${id}/files/list?path=${encodeURIComponent(path)}`));

tool('file_find', 'Find filenames matching a glob (`*.ts`, `**.py`, etc.) under a path. Up to `max` results.',
  { id: z.string(), path: z.string(), pattern: z.string(), max: z.number().int().default(500) },
  async ({ id, path, pattern, max }) =>
    api('GET', `/v1/sandboxes/${id}/files/find?path=${encodeURIComponent(path)}&pattern=${encodeURIComponent(pattern)}&max=${max || 500}`));

tool('file_grep', 'Recursive grep across files. Returns lines as `file:line:content`.',
  { id: z.string(), path: z.string(), pattern: z.string(), max: z.number().int().default(500) },
  async ({ id, path, pattern, max }) =>
    api('GET', `/v1/sandboxes/${id}/files/grep?path=${encodeURIComponent(path)}&pattern=${encodeURIComponent(pattern)}&max=${max || 500}`));

// ── Sessions (client-side shims over exec) ────────────────────────────────
// The control plane has no server-side session API yet. These shims track a
// working directory per session in this process and re-enter it on every
// call, which covers the common agent pattern (`cd repo && ...` sequences).
// Limits (stated in the tool descriptions): env vars, shell functions, and
// background processes do NOT persist between calls; sessions live only as
// long as this MCP server process.
const sessions = new Map<string, { sandboxId: string; cwd: string }>();
let sessionSeq = 0;
const CWD_MARKER = '__PT_SESSION_CWD__';
const shq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

tool('session_create',
  'Open a lightweight shell session in a sandbox. The working directory persists across session_exec calls (tracked by this MCP server, not in the guest). Env vars and background processes do NOT persist between calls.',
  { id: z.string(), cwd: z.string().default('/root') },
  async ({ id, cwd }) => {
    // Fail fast if the sandbox doesn't exist rather than at first exec.
    await api('GET', `/v1/sandboxes/${id}`);
    const session_id = `ses_${++sessionSeq}_${Date.now().toString(36)}`;
    sessions.set(session_id, { sandboxId: id, cwd: cwd || '/root' });
    return { session_id, sandbox_id: id, cwd: cwd || '/root' };
  });

tool('session_exec',
  'Run a shell command in a session. `cd` changes persist for the next call (cwd is tracked client-side and re-entered). Returns stdout, stderr, exit_code, cwd.',
  { id: z.string(), session_id: z.string(), cmd: z.string(), timeout_ms: z.number().int().default(60000) },
  async ({ id, session_id, cmd, timeout_ms }) => {
    const s = sessions.get(session_id);
    if (!s) throw new Error(`unknown session: ${session_id} (sessions do not survive MCP server restarts)`);
    if (s.sandboxId !== id) throw new Error(`session ${session_id} belongs to sandbox ${s.sandboxId}, not ${id}`);
    // Run the command in the tracked cwd, then emit the final cwd on a marker
    // line so `cd` survives to the next call. The marker prints even when the
    // command fails; its exit code is preserved.
    const wrapped = `cd ${shq(s.cwd)} 2>/dev/null || cd /; ${cmd}
__pt_rc=$?; printf '\\n%s%s\\n' '${CWD_MARKER}' "$(pwd)"; exit $__pt_rc`;
    const r = await api('POST', `/v1/sandboxes/${id}/exec`, { cmd: ['sh', '-c', wrapped], timeout_ms });
    const res = r?.result ?? r;
    let stdout: string = res?.stdout ?? '';
    const idx = stdout.lastIndexOf(CWD_MARKER);
    if (idx >= 0) {
      const tail = stdout.slice(idx + CWD_MARKER.length);
      const newCwd = tail.split('\n')[0].trim();
      if (newCwd.startsWith('/')) s.cwd = newCwd;
      stdout = stdout.slice(0, idx).replace(/\n$/, '');
    }
    return { stdout, stderr: res?.stderr ?? '', exit_code: res?.exit_code ?? 0, cwd: s.cwd };
  });

// ── Git (client-side shim over exec) ──────────────────────────────────────
tool('git_clone',
  'git clone inside a sandbox (runs `git clone` via exec — the guest image must have git installed; the default busybox rootfs does not). Supports private repos via username/password (token auth: pass the token as password).',
  {
    id: z.string(), url: z.string(), path: z.string(),
    branch: z.string().optional(), depth: z.number().int().optional(),
    username: z.string().optional(), password: z.string().optional(),
  },
  async ({ id, url, path, branch, depth, username, password }) => {
    let cloneUrl = url;
    if (username || password) {
      const u = new URL(url);
      if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new Error('credentials are only supported for http(s) URLs');
      u.username = username ?? '';
      u.password = password ?? '';
      cloneUrl = u.toString();
    }
    const cmd = ['git', 'clone',
      ...(branch ? ['-b', branch] : []),
      ...(depth ? ['--depth', String(depth)] : []),
      cloneUrl, path];
    const r = await api('POST', `/v1/sandboxes/${id}/exec`, { cmd, timeout_ms: 300_000 });
    const res = r?.result ?? r;
    if ((res?.exit_code ?? 1) !== 0) {
      throw new Error(`git clone failed (exit ${res?.exit_code}): ${res?.stderr || res?.stdout || 'no output'}`);
    }
    return { ok: true, path, stdout: res?.stdout ?? '', stderr: res?.stderr ?? '' };
  });

// ── Templates / metrics ───────────────────────────────────────────────────
tool('template_list', 'List available templates with their state, image, content_hash.',
  {},
  async () => api('GET', '/v1/templates'));

tool('template_from_image',
  'Build a new template from a Docker / OCI image. Async — poll template_list for state=ready (or state=failed with build_logs).',
  {
    name: z.string(),
    image: z.string().describe('e.g. "ubuntu:22.04", "python:3.13-slim". Pinned tag or @sha256 — :latest is rejected.'),
    entrypoint: z.string().optional(),
    default_cpu: z.number().int().default(1),
    default_ram_mb: z.number().int().default(512),
    default_disk_gb: z.number().int().default(2),
    size_mb: z.number().int().default(1024),
  },
  async (a) => api('POST', '/v1/templates/from-image', a));

tool('metrics', 'CPU / RAM / disk / load for a sandbox.',
  { id: z.string() },
  async ({ id }) => api('GET', `/v1/sandboxes/${id}/metrics`));

// ── Start ─────────────────────────────────────────────────────────────────
await server.connect(new StdioServerTransport());
process.stderr.write(`[platinum-mcp] ready · API=${API} · v${VERSION}\n`);
