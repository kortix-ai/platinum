// An agent's definition: what POST /v1/agents takes, what agent_versions
// stores, and what the worker boots from. The worker's own types are in
// packages/pi-worker/src/protocol.ts; this schema must accept exactly that.
//
// Versioning: every create stores version 1. An update stores a new version
// only when the canonical configuration changed, so resending the same body is
// free. A session pins one version for its whole life.

import { createHash } from 'node:crypto';
import { z } from 'zod';
import { posix } from 'node:path';
import { floatingImageRefusal } from '../imageTag';

/**
 * Paths a session's working directory and mounts may not be at, under or
 * above: the system, the worker, its state. A path is taken only as written
 * in normal form (no `.`, `..` or doubled `/`).
 */
export const RESERVED_SESSION_PATHS = ['/bin', '/boot', '/dev', '/etc', '/home/agent/.pi', '/lib', '/lib64', '/opt', '/proc', '/root', '/run', '/sbin', '/state', '/sys', '/tmp', '/usr', '/var'];
const under = (p: string, root: string) => p === root || p.startsWith(`${root}/`);

/** Why an absolute session path is refused (system, worker, state), or null when it is fine. */
export function sessionPathRefusal(p: string): string | null {
  if (!p.startsWith('/') || p === '/') return 'an absolute path other than /';
  if (posix.normalize(p) !== p || p.endsWith('/')) return 'in normal form (no ., .. or doubled /, no trailing /)';
  const hit = RESERVED_SESSION_PATHS.find((r) => under(p, r) || under(r, p));
  return hit ? `not at, under or above ${hit}` : null;
}

export const BUILTIN_TOOLS = ['bash', 'read', 'write', 'edit', 'ls', 'grep', 'glob', 'web_fetch'] as const;
const permissionPolicy = z.enum(['always_allow', 'always_ask']);
// A tool name the model can call, and that no built-in or MCP tool already uses.
const customToolName = z.string().regex(/^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/)
  .refine((n) => !(BUILTIN_TOOLS as readonly string[]).includes(n), 'a custom tool cannot take a built-in tool name')
  .refine((n) => !n.startsWith('mcp'), 'a custom tool name cannot start with mcp');

const toolsetZ = z.object({
  type: z.literal('agent_toolset'),
  default_config: z.object({ enabled: z.boolean().optional(), permission_policy: permissionPolicy.optional() }).strict().optional(),
  configs: z.array(z.object({
    name: z.enum(BUILTIN_TOOLS),
    enabled: z.boolean().optional(),
    permission_policy: permissionPolicy.optional(),
  }).strict()).max(BUILTIN_TOOLS.length).optional(),
}).strict();

const customToolZ = z.object({
  type: z.literal('custom'),
  name: customToolName,
  description: z.string().min(1).max(4096),
  input_schema: z.record(z.string(), z.unknown()).refine((s) => s.type === 'object', 'input_schema must be a JSON Schema with "type": "object"'),
  permission_policy: permissionPolicy.optional(),
}).strict();

export const modelZ = z.object({
  provider: z.string().min(1).max(64).regex(/^[a-z0-9][a-z0-9._-]*$/),
  id: z.string().min(1).max(200),
  api: z.enum(['anthropic-messages', 'openai-completions', 'openai-responses']).optional(),
  base_url: z.string().url().max(512).refine((u) => u.startsWith('https://'), 'base_url must be https').optional(),
  thinking: z.enum(['off', 'minimal', 'low', 'medium', 'high']).optional(),
}).strict();

// An org secret name the egress proxy injects into the worker's requests to
// the model host (docs/secrets.md). The secret holds the model credential; the
// worker never sees it.
const secretName = z.string().min(1).max(128).regex(/^[A-Za-z0-9_.-]+$/);

export const definitionZ = z.object({
  name: z.string().min(1).max(120),
  description: z.string().max(2000).nullish(),
  model: modelZ,
  model_secret: secretName.nullish(),
  system: z.string().max(100_000).nullish(),
  tools: z.array(z.discriminatedUnion('type', [toolsetZ, customToolZ])).max(128)
    .refine((ts) => ts.filter((t) => t.type === 'agent_toolset').length <= 1, 'at most one agent_toolset')
    .refine((ts) => new Set(ts.filter((t) => t.type === 'custom').map((t: any) => t.name)).size === ts.filter((t) => t.type === 'custom').length,
      'custom tool names must be unique')
    .default([{ type: 'agent_toolset' }]),
  mcp_servers: z.array(z.object({
    name: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,31}$/),
    url: z.string().url().max(1024).refine((u) => u.startsWith('https://'), 'an MCP server url must be https'),
    // Header values may hold a placeholder the egress proxy replaces with a secret.
    headers: z.record(z.string(), z.string().max(4096)).optional(),
    // The organization secret that holds its key, bound to the session's
    // sandbox as model_secret is: the egress proxy writes it onto requests.
    secret: secretName.optional(),
    // Its tools ask before each call unless this says always_allow.
    permission_policy: permissionPolicy.optional(),
  }).strict()).max(20)
    // PI names a server's tools mcp__<name>__<tool>, with - as _.
    .refine((ms) => new Set(ms.map((m) => m.name.replaceAll('-', '_'))).size === ms.length, 'MCP server names must be unique (- and _ count as the same)')
    .default([]),
  skills: z.array(z.object({
    name: z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/),
    description: z.string().min(1).max(1024),
    content: z.string().min(1).max(100_000),
  }).strict()).max(50).default([]),
  // PI packages, pinned: an npm source must name an exact version so a version
  // of the agent always loads the same code.
  extensions: z.array(z.string().max(512).refine(
    (s) => /^npm:(@[a-z0-9][\w.-]*\/)?[a-z0-9][\w.-]*@\d+\.\d+\.\d+([-+][\w.-]+)?$/.test(s) || /^git:[^\s]+@[\w./-]+$/.test(s),
    'an extension is npm:<name>@<exact version> or git:<repo>@<ref>',
  )).max(20).default([]),
  // The session's sandbox: one per session, where PI runs and the tools act.
  sandbox: z.object({
    // An OCI image to build it from, pinned. Default: Platinum's agent image
    // (Debian with git, ripgrep, Python, Node and Bun). Any other image gets
    // Bun and the worker added on top, once per image.
    image: z.string().min(1).max(512).regex(/^[\w][\w.\-/:@]*$/, 'an OCI image reference')
      .refine((r) => !floatingImageRefusal(r), 'the image tag must be pinned (not latest, and not left out)').optional(),
    // Shell commands run as root when the image is built: packages, tools.
    setup: z.array(z.string().min(1).max(4000)).max(20).default([]),
    // Size. Default: 2 vCPU, 4 GB, 10 GB of disk, each held to the
    // organization's per-sandbox limit.
    cpu: z.number().int().min(1).max(16).optional(),
    ram_mb: z.number().int().min(1024).max(32768).optional(),
    disk_gb: z.number().int().min(5).max(100).optional(),
    // The tools' working directory, owned by the unprivileged user they run as.
    cwd: z.string().regex(/^\/[^\0'"\\$`]*$/).max(512).superRefine((p, ctx) => {
      const bad = sessionPathRefusal(p);
      if (bad) ctx.addIssue({ code: 'custom', message: `cwd must be ${bad}` });
    }).default('/workspace'),
  }).strict().prefault({}),
  metadata: z.record(z.string().max(64), z.string().max(512)).refine((m) => Object.keys(m).length <= 16, 'at most 16 metadata keys').default({}),
}).strict();

// ── what one session changes of its agent ──────────────────────────────────

/** Names a session variable may not take: the worker's own, the user its tools run as, the loader's. */
const RESERVED_ENV = /^(PT_AGENT_.*|PI_WORKER_.*|LD_.*|HOME|USER|LOGNAME)$/;
const ENV_MAX_BYTES = 128 * 1024;
const envName = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,127}$/, 'an environment variable name')
  .refine((n) => !RESERVED_ENV.test(n), 'this variable name is reserved');
const envValue = z.string().max(32 * 1024).refine((v) => !v.includes('\0'), 'a value cannot hold a NUL');

/** Why a session's variables, taken together, are refused; null when they are fine. */
export function envRefusal(env: Record<string, string>): string | null {
  const names = Object.keys(env);
  if (names.length > 100) return 'at most 100 variables';
  return names.reduce((n, k) => n + Buffer.byteLength(k) + Buffer.byteLength(env[k]!), 0) > ENV_MAX_BYTES ? `at most ${ENV_MAX_BYTES} bytes of variables` : null;
}

/** The fields a session takes for itself, at create, on an update and on a fork. */
export const sessionOverrideFields = {
  // Variables for the commands the agent runs: merged per name, null removes one.
  env: z.record(envName, envValue.nullable()).optional(),
  // Organization secrets bound to the session's sandbox besides the model's.
  secrets: z.array(secretName).max(50).optional(),
  model: modelZ.nullable().optional(),
  model_secret: secretName.nullable().optional(),
  // Added after the agent's own system prompt.
  instructions: z.string().max(100_000).nullable().optional(),
};

/** A session's own model, model secret, secrets and instructions. Absent: the agent's. */
export interface SessionOverrides {
  model?: z.output<typeof modelZ>;
  model_secret?: string;
  secrets?: string[];
  instructions?: string;
}

/** Applies a request's fields: absent keeps, null goes back to the agent's. */
export function applyOverrides(cur: SessionOverrides, patch: { model?: SessionOverrides['model'] | null; model_secret?: string | null; secrets?: string[]; instructions?: string | null }): SessionOverrides {
  const next: SessionOverrides = { ...cur };
  for (const k of ['model', 'model_secret', 'instructions'] as const) {
    if (patch[k] === undefined) continue;
    if (patch[k] === null) delete next[k]; else (next as any)[k] = patch[k];
  }
  if (patch.secrets) { if (patch.secrets.length) next.secrets = [...new Set(patch.secrets)].sort(); else delete next.secrets; }
  return next;
}

/** The agent's configuration as one session runs it. */
export function effectiveConfig(d: AgentDefinition, o: SessionOverrides): AgentDefinition {
  return {
    ...d, model: o.model ?? d.model, model_secret: o.model_secret ?? d.model_secret,
    system: [d.system, o.instructions].filter(Boolean).join('\n\n') || null,
  };
}

/** Every organization secret the session's sandbox is bound to. */
export function boundSecrets(d: AgentDefinition, o: SessionOverrides): string[] {
  const model = o.model_secret ?? d.model_secret;
  return [...new Set([...(model ? [model] : []), ...d.mcp_servers.flatMap((m) => m.secret ?? []), ...(o.secrets ?? [])])];
}

export type AgentDefinitionInput = z.input<typeof definitionZ>;
export type AgentDefinition = z.output<typeof definitionZ>;

/** The fields that make a version. name, description and metadata do not. */
export function versionedPart(d: AgentDefinition) {
  return {
    model: d.model, model_secret: d.model_secret ?? null, system: d.system ?? null, tools: d.tools,
    mcp_servers: d.mcp_servers, skills: d.skills, extensions: d.extensions, sandbox: d.sandbox,
  };
}

export function configHash(d: AgentDefinition): string {
  return createHash('sha256').update(canonicalJson(versionedPart(d))).digest('hex');
}

/** JSON with object keys sorted, so equal configurations hash equal. */
export function canonicalJson(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(',')}]`;
  if (v && typeof v === 'object') {
    return `{${Object.keys(v).sort().filter((k) => (v as any)[k] !== undefined)
      .map((k) => `${JSON.stringify(k)}:${canonicalJson((v as any)[k])}`).join(',')}}`;
  }
  return JSON.stringify(v ?? null);
}

/**
 * An update: omitted fields keep their value, arrays replace in full, null
 * clears a nullable field, metadata merges per key (null deletes the key).
 */
export const updateZ = z.object({
  version: z.number().int().min(1).optional(),
  name: z.string().min(1).max(120).optional(),
  description: z.string().max(2000).nullable().optional(),
  model: modelZ.optional(),
  model_secret: secretName.nullable().optional(),
  system: z.string().max(100_000).nullable().optional(),
  tools: z.array(z.unknown()).optional(),
  mcp_servers: z.array(z.unknown()).optional(),
  skills: z.array(z.unknown()).optional(),
  extensions: z.array(z.unknown()).optional(),
  sandbox: z.unknown().optional(),
  metadata: z.record(z.string(), z.string().nullable()).optional(),
}).strict();

export function applyUpdate(current: AgentDefinition, patch: z.output<typeof updateZ>): AgentDefinition {
  const { version: _v, metadata, ...rest } = patch;
  const merged: Record<string, unknown> = { ...current };
  for (const [k, v] of Object.entries(rest)) if (v !== undefined) merged[k] = v;
  const meta: Record<string, string> = { ...current.metadata };
  for (const [k, v] of Object.entries(metadata ?? {})) { if (v === null) delete meta[k]; else meta[k] = v; }
  merged.metadata = meta;
  return definitionZ.parse(merged);
}

/** What the worker boots from (pi-worker protocol.ts AgentConfig). */
export function toWorkerAgent(agentId: string, version: number, d: AgentDefinition) {
  return {
    agent_id: agentId, version, name: d.name, model: d.model, system: d.system ?? null,
    tools: d.tools, mcp_servers: d.mcp_servers, skills: d.skills, extensions: d.extensions,
  };
}
