// Server options from the environment, for the standalone entry (index.ts).
// The same variables `pt mcp start` reads when its flags are absent, with the
// same validation: an unparseable value refuses to start rather than falling
// back to a wider tool set or an unconfined server.
import { ALL_PERMISSIONS, type BuildServerOpts, type Permission } from './server.js';

export function parsePermissions(raw: string): Permission[] {
  const valid = new Set<string>(ALL_PERMISSIONS);
  const parts = raw.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
  const bad = parts.filter((p) => !valid.has(p));
  if (bad.length) throw new Error(`unknown permission group(s) in PT_MCP_PERMISSIONS: ${bad.join(', ')} (valid: ${ALL_PERMISSIONS.join(', ')})`);
  if (!parts.length) throw new Error(`PT_MCP_PERMISSIONS is empty (valid: ${ALL_PERMISSIONS.join(', ')})`);
  return parts as Permission[];
}

function truthy(v: string | undefined): boolean {
  return v != null && !['', '0', 'false', 'no', 'off'].includes(v.toLowerCase());
}

export function serverOptionsFromEnv(env: Record<string, string | undefined>): BuildServerOpts {
  const opts: BuildServerOpts = {};
  if (env.PT_MCP_PERMISSIONS !== undefined) opts.permissions = parsePermissions(env.PT_MCP_PERMISSIONS);
  const confine = env.PT_MCP_CONFINE_SANDBOX;
  if (confine !== undefined) {
    if (confine.trim() === '') throw new Error('PT_MCP_CONFINE_SANDBOX is set but empty; pass a sandbox id');
    opts.confinedSandboxId = confine;
  }
  const pin = env.PT_MCP_SANDBOX || undefined;
  if (pin) {
    if (opts.confinedSandboxId && pin !== opts.confinedSandboxId) {
      throw new Error('PT_MCP_SANDBOX and PT_MCP_CONFINE_SANDBOX name different sandboxes; set only PT_MCP_CONFINE_SANDBOX');
    }
    opts.pinnedSandboxId = pin;
  }
  if (truthy(env.PT_MCP_ALLOW_PUBLIC_EXPOSE)) opts.allowPublicExpose = true;
  return opts;
}
