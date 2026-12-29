import { describe, expect, test } from 'bun:test';
import { applyUpdate, boundSecrets, canonicalJson, configHash, definitionZ, updateZ } from './config';
import { pathToResource, requiredScope } from '../scopes';
import { DEFAULT_AGENT_BASE_IMAGE, sessionImageSpec } from './workerImage';

const base = () => definitionZ.parse({ name: 'a', model: { provider: 'anthropic', id: 'claude-opus-5-5' }, system: 'hi' });

describe('agent definitions', () => {
  test('defaults: the full toolset, the default sandbox, nothing else', () => {
    const d = base();
    expect(d.tools).toEqual([{ type: 'agent_toolset' }]);
    expect(d.mcp_servers).toEqual([]);
    expect(d.extensions).toEqual([]);
    expect(d.sandbox).toEqual({ setup: [], cwd: '/workspace' });
  });

  test('a sandbox image must be pinned, and its working directory stays off /state', () => {
    const ok = (sandbox: unknown) => definitionZ.safeParse({ ...base(), sandbox }).success;
    expect(ok({ image: 'python:3.12-slim' })).toBe(true);
    expect(ok({ image: 'ghcr.io/acme/dev@sha256:' + 'a'.repeat(64) })).toBe(true);
    expect(ok({ image: 'python' })).toBe(false);
    expect(ok({ image: 'python:latest' })).toBe(false);
    expect(ok({ cwd: '/state/x' })).toBe(false);
    expect(ok({ cwd: "/work'; rm -rf /" })).toBe(false);
    expect(ok({ ram_mb: 512 })).toBe(false);
  });

  test('the hash ignores key order and the fields that are not a version', () => {
    const a = base();
    const b = definitionZ.parse({ system: 'hi', model: { id: 'claude-opus-5-5', provider: 'anthropic' }, name: 'other name', metadata: { x: 'y' } });
    expect(configHash(a)).toBe(configHash(b));
    expect(configHash(a)).not.toBe(configHash({ ...a, system: 'hello' }));
    expect(canonicalJson({ b: 1, a: [{ d: 2, c: 3 }] })).toBe('{"a":[{"c":3,"d":2}],"b":1}');
  });

  test('an update keeps omitted fields, replaces arrays, clears with null and merges metadata', () => {
    const cur = definitionZ.parse({ ...base(), metadata: { keep: '1', drop: '2' }, skills: [{ name: 's', description: 'd', content: 'c' }] });
    const next = applyUpdate(cur, updateZ.parse({ system: null, skills: [], metadata: { drop: null, add: '3' } }));
    expect(next.system).toBeNull();
    expect(next.skills).toEqual([]);
    expect(next.model).toEqual(cur.model);
    expect(next.metadata).toEqual({ keep: '1', add: '3' });
  });

  test('an update is validated as a whole definition', () => {
    expect(() => applyUpdate(base(), updateZ.parse({ tools: [{ type: 'custom', name: 'read', description: 'x', input_schema: { type: 'object' } }] }))).toThrow(/built-in/);
  });

  test('extensions must be pinned', () => {
    const ok = (e: string) => definitionZ.safeParse({ ...base(), extensions: [e] }).success;
    expect(ok('npm:pi-goal-mode@0.3.1')).toBe(true);
    expect(ok('npm:@kortix/pi-messaging@1.2.0')).toBe(true);
    expect(ok('git:github.com/acme/pi-tools@v1.2')).toBe(true);
    expect(ok('npm:pi-goal-mode')).toBe(false);
    expect(ok('npm:pi-goal-mode@^1.0.0')).toBe(false);
    expect(ok('npm:pi-goal-mode@latest')).toBe(false);
  });

  test('a model base_url and an MCP url must be https', () => {
    expect(definitionZ.safeParse({ ...base(), model: { provider: 'x', id: 'y', base_url: 'http://insecure' } }).success).toBe(false);
    expect(definitionZ.safeParse({ ...base(), mcp_servers: [{ name: 'linear', url: 'http://mcp.linear.app' }] }).success).toBe(false);
  });
});

describe('connectors', () => {
  const server = (o: object) => ({ name: 'linear', url: 'https://mcp.linear.app/mcp', ...o });
  test("a connector's secret is bound to the session beside the model's", () => {
    const d = definitionZ.parse({ ...base(), model_secret: 'anthropic', mcp_servers: [server({ secret: 'linear', permission_policy: 'always_allow' }), server({ name: 'docs' })] });
    expect(boundSecrets(d, {})).toEqual(['anthropic', 'linear']);
    expect(boundSecrets(d, { model_secret: 'mine', secrets: ['linear', 'x'] })).toEqual(['mine', 'linear', 'x']);
  });
  test('two connectors whose tools would share a name are refused', () => {
    expect(definitionZ.safeParse({ ...base(), mcp_servers: [server({ name: 'a-b' }), server({ name: 'a_b' })] }).success).toBe(false);
  });
});

describe('agents scopes', () => {
  test('/v1/agents and /v1/sessions are both the agents resource', () => {
    expect(pathToResource('/v1/agents/agt_1')).toBe('agents');
    expect(pathToResource('/v1/sessions/ses_1/events')).toBe('agents');
    expect(requiredScope('GET', '/v1/sessions/ses_1/events/stream')).toEqual({ resource: 'agents', action: 'read' });
    expect(requiredScope('POST', '/v1/sessions/ses_1/events')).toEqual({ resource: 'agents', action: 'write' });
  });
});

describe('the session image', () => {
  test('the default: Debian with Bun and the tools, the worker on top, tools run as the agent user', () => {
    const spec = sessionImageSpec({ setup: [], cwd: '/workspace' });
    expect(spec.base_image).toBe(DEFAULT_AGENT_BASE_IMAGE);
    expect(spec.base_image).toMatch(/^oven\/bun:\d+\.\d+\.\d+$/);
    expect(JSON.stringify(spec.steps)).toContain('ripgrep');
    expect(spec.entrypoint).toContain('PI_WORKER_RUN_AS=agent');
    // One executable: a session's boot reads no packages from a cold disk.
    expect(spec.entrypoint).toContain('exec ./pi-worker');
    expect(JSON.stringify(spec.steps)).toContain('--compile --bytecode');
    const copy = spec.steps.find((s: any) => s.op === 'copy' && s.dst.endsWith('worker.js')) as any;
    expect(Buffer.from(copy.content_b64, 'base64').toString()).toContain('agent-worker/v1/boot');
  });

  test("an agent's own image gets Bun if it lacks it, then its setup, then the worker", () => {
    const spec = sessionImageSpec({ image: 'python:3.12-slim', setup: ['pip install uv'], cwd: '/srv/app' });
    expect(spec.base_image).toBe('python:3.12-slim');
    const runs = spec.steps.filter((s: any) => s.op === 'run').map((s: any) => s.cmd as string);
    expect(runs[0]).toContain('bun.sh/install');
    expect(runs[1]).toBe('pip install uv');
    expect(runs[2]).toContain("mkdir -p '/srv/app' && chown agent: '/srv/app'");
  });

  test('the size defaults to 2 vCPU, 4 GB and 10 GB, held to the plan; a size the agent names is its own', async () => {
    const { sessionSize } = await import('./provisioner');
    const big = { maxCpu: 16, maxRamMb: 32768, maxDiskGb: 100 };
    const free = { maxCpu: 2, maxRamMb: 2048, maxDiskGb: 10 };
    const spec = { setup: [], cwd: '/workspace' };
    expect(sessionSize(spec, big)).toEqual({ cpu: 2, ram_mb: 4096, disk_gb: 10 });
    expect(sessionSize(spec, free)).toEqual({ cpu: 2, ram_mb: 2048, disk_gb: 10 });
    expect(sessionSize({ ...spec, cpu: 8, ram_mb: 16384 }, free)).toEqual({ cpu: 8, ram_mb: 16384, disk_gb: 10 });
  });

  test("a gateway's answer is retried; the platform's own error is not", async () => {
    const { lostAnswer } = await import('./provisioner');
    expect(lostAnswer({ status: 504, body: '<html>Gateway Time-out</html>' })).toBe(true);
    expect(lostAnswer({ status: 502, body: null })).toBe(true);
    expect(lostAnswer({ status: 503, body: { code: 'image_build_pending' } })).toBe(false);
    expect(lostAnswer({ status: 502, body: { error: 'inline-image build failed', code: 'x' } })).toBe(false);
    expect(lostAnswer({ status: 400, body: 'bad' })).toBe(false);
  });

  test("a create whose image is still building is retried; a failed build is not", async () => {
    const { buildPending } = await import('./provisioner');
    expect(buildPending({ status: 503, body: { code: 'image_build_pending', retryable: true, retry_after: 10 } })).toBe(true);
    expect(buildPending({ status: 503, body: { code: 'image_build_unavailable', retryable: true } })).toBe(true);
    expect(buildPending({ status: 503, body: { code: 'image_build_unavailable', retryable: false } })).toBe(false);
    expect(buildPending({ status: 422, body: { code: 'image_build_failed' } })).toBe(false);
    expect(buildPending({ status: 201, body: { id: 'sbx_1' } })).toBe(false);
  });

  test("a worker that could not start is explained by its own last error", async () => {
    const { workerError } = await import('./provisioner');
    expect(workerError(['booting', '{"event":"error","where":"boot","message":"first"}', '12:00 {"event":"error","where":"boot","message":"boot: HTTP 401"}', 'exit 1'])).toBe('boot: HTTP 401');
    expect(workerError(['{"event":"booted"}', 'plain'])).toBeNull();
    expect(workerError(null)).toBeNull();
  });

  test('an agents key carries its secrets:use and its confinement to the platform calls, nothing wider', async () => {
    const { platformCaller } = await import('./provisioner');
    const auth: any = { orgId: 'o', role: 'org', scopes: ['agents:write', 'secrets:use', 'sandbox:sbx_1'] };
    expect(platformCaller(auth).scopes).toEqual(['sandboxes:write', 'volumes:write', 'templates:write', 'secrets:use', 'sandbox:sbx_1']);
    expect(platformCaller({ ...auth, scopes: ['agents:read'] }).scopes).toEqual(['sandboxes:write', 'volumes:write', 'templates:write']);
    const full: any = { orgId: 'o', role: 'org', scopes: ['*'] };
    expect(platformCaller(full)).toBe(full);
  });
});
