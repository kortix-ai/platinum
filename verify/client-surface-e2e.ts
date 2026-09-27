#!/usr/bin/env bun
// Real Development data plane through REST, both SDKs, CLI and MCP stdio.
// Credentials are environment-only; every mutation belongs to the QA tenant.
import { strict as assert } from 'node:assert';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Platinum } from '../packages/sdk-ts/src/index';

const base = process.env.PT_API_URL;
const key = process.env.PT_QA_API_KEY;
assert.equal(base, 'https://api-dev.platinum.dev', 'Development only');
assert.ok(key, 'PT_QA_API_KEY required');
const org = 'org_01KZ79QD8FP5969YB2KG8K9EMT';
const root = resolve(import.meta.dir, '..');
const run = `qa-client-surface-${Date.now()}`;
const scratch = await mkdtemp(join(tmpdir(), `${run}-`));
const pt = new Platinum({ apiUrl: base, token: key, fetch: ((url, init) => {
  assert.equal(new URL(String(url)).origin, base, 'SDK must remain on Development');
  return fetch(url, init);
}) as typeof fetch });
const owned = { webhooks: [] as string[], sandboxes: [] as string[], templates: [] as string[], volumes: [] as string[], keys: [] as string[], secrets: [] as string[] };
const sensitive = [key];
const checks: { name: string; status: string; error?: string }[] = [];
const startedAt = new Date().toISOString();
let sourceVersion: string | undefined;
let verifiedIdentity = false;
const hash = (bytes: Uint8Array | string) => createHash('sha256').update(bytes).digest('hex');
const text = (bytes: Uint8Array) => new TextDecoder().decode(bytes);
const sanitize = (value: string) => sensitive.reduce((s, secret) => s.replaceAll(secret, '[REDACTED]'), value)
  .replace(/([?&]t=)[^\s"&]+/g, '$1[REDACTED]');

async function request(path: string, method = 'GET', body?: unknown, token = key, expected = [200, 201, 202, 204]) {
  const raw = body instanceof Uint8Array;
  const r = await fetch(base + path, {
    method, headers: { authorization: `Bearer ${token}`, 'content-type': raw ? 'application/octet-stream' : 'application/json' },
    body: body === undefined ? undefined : raw ? new Uint8Array(body).buffer : JSON.stringify(body), signal: AbortSignal.timeout(120_000),
  });
  if (!expected.includes(r.status)) {
    const data = await r.json().catch(() => ({})) as any;
    throw Error(`${method} ${path.split('?')[0]}: HTTP ${r.status} ${data.code ?? ''}`);
  }
  return r;
}
const json = async (...args: Parameters<typeof request>): Promise<any> => (await request(...args)).json();
async function check(name: string, fn: () => Promise<void>) {
  try { await fn(); checks.push({ name, status: 'passed' }); console.log(`PASS ${name}`); }
  catch (e: any) { const error = sanitize(e.message); checks.push({ name, status: 'failed', error }); console.log(`FAIL ${name}: ${error}`); }
}
async function until<T>(fn: () => Promise<T>, accept: (value: T) => boolean, label: string, timeout = 60_000): Promise<T> {
  const deadline = Date.now() + timeout;
  do { const value = await fn(); if (accept(value)) return value; await Bun.sleep(500); } while (Date.now() < deadline);
  throw Error(`timeout: ${label}`);
}
const childEnv = {
  ...process.env, HOME: scratch, XDG_CONFIG_HOME: scratch, PLATINUM_CONFIG_DIR: scratch,
  PT_API_URL: base, PLATINUM_API_URL: base, PLATINUM_API_KEY: key, PT_TOKEN: key,
  PYTHONPATH: join(root, 'packages/sdk-py'),
};
async function child(argv: string[], input?: string, expected = 0) {
  if (argv[0] === 'python3' && process.env.PT_PYTHON) argv = [process.env.PT_PYTHON, ...argv.slice(1)];
  const p = Bun.spawn(argv, { cwd: root, env: childEnv, stdin: input === undefined ? 'ignore' : new Blob([input]), stdout: 'pipe', stderr: 'pipe' });
  const timeout = setTimeout(() => p.kill(), 180_000);
  try {
    const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
    assert.equal(await p.exited, expected, sanitize(`${argv[0]} ${argv[1]} failed: ${err}`));
    return out;
  } finally { clearTimeout(timeout); }
}
const cli = (...args: string[]) => child(['bun', 'packages/cli/src/main.ts', ...args, '--api-url', base, '--no-input']);

try {
  const me = await json('/v1/auth/me');
  assert.equal(me.orgId, org);
  assert.ok(me.orgRole === 'owner' || me.orgRole === 'admin', 'QA owner/admin-attributed key required for credential management');
  verifiedIdentity = true;
  sourceVersion = (await json('/')).sourceVersion;
  assert.ok(sourceVersion?.startsWith('git:'), 'serving build must be identifiable');
  let template: { name: string; defaultCpu?: number; defaultRamMb?: number } | undefined;
  if (process.env.PT_TEMPLATE) {
    template = (await pt.templates.list()).find(t => t.name === process.env.PT_TEMPLATE && t.state === 'ready');
  } else {
    const name = run + '-template';
    const built = await json('/v1/templates/from-spec', 'POST', {
      name, base_image: 'python:3.13-slim', entrypoint: 'none', size_mb: 2048, default_disk_gb: 4,
      steps: [{ op: 'run', cmd: 'printf client-surface-ready > /qa-client-ready' }],
    });
    assert.ok(built.id); owned.templates.push(built.id);
    await until(async () => {
      const row = await json(`/v1/templates/${built.id}`);
      assert.notEqual(row.state, 'failed', 'fresh guest template build failed'); return row;
    }, row => row.state === 'ready', 'fresh guest template build', 600_000);
    template = { name, defaultCpu: 1, defaultRamMb: 1024 };
  }
  assert.ok(template, 'ready rich QA template required (Python, managed processes and volume agent)');
  const sbx = await pt.sandboxes.create({ template: template.name, name: run, cpu: Math.max(1, template.defaultCpu ?? 1), ram_mb: Math.max(512, template.defaultRamMb ?? 512), auto_stop_minutes: 15, metadata: { qa_run: run } });
  owned.sandboxes.push(sbx.id);
  await sbx.waitRunning({ timeoutMs: 180_000 });
  assert.equal((await json(`/v1/sandboxes/${sbx.id}`)).api_url, base, 'published sandbox API origin must stay in this lane');
  console.log(JSON.stringify({ run, org, sandbox: sbx.id, host: (await sbx.refresh()).hostId }));

  await check('TypeScript binary/ranged files, atomic replace, search, missing path and deletion', async () => {
    const bytes = randomBytes(1024 * 1024);
    await sbx.files.write('/tmp/qa-client/blob.bin', bytes);
    assert.equal(hash(await sbx.files.read('/tmp/qa-client/blob.bin')), hash(bytes));
    const range = await sbx.files.readRange('/tmp/qa-client/blob.bin', { offset: 65531, length: 65537 });
    assert.equal(hash(range.data), hash(bytes.subarray(65531, 131068)));
    assert.equal(range.totalBytes, bytes.length); assert.equal(range.eof, false);
    const eof = await sbx.files.readRange('/tmp/qa-client/blob.bin', { offset: bytes.length - 7, length: 100 });
    assert.equal(eof.data.length, 7); assert.equal(eof.eof, true);
    await sbx.files.replaceFile('/tmp/qa-client/note.txt', 'héllo 🌍\nneedle\n');
    assert.equal(text(await sbx.files.read('/tmp/qa-client/note.txt')), 'héllo 🌍\nneedle\n');
    assert.ok((await sbx.files.find('/tmp/qa-client', '*.txt')).includes('/tmp/qa-client/note.txt'));
    assert.ok((await sbx.files.grep('/tmp/qa-client', 'needle')).some(line => line.includes('needle')));
    assert.equal((await sbx.files.replace('/tmp/qa-client', 'needle', 'replaced', { glob: '*.txt' })).ok, true);
    assert.ok(text(await sbx.files.read('/tmp/qa-client/note.txt')).includes('replaced'));
    assert.equal(await sbx.files.exists('/tmp/qa-client/absent'), false);
    await assert.rejects(sbx.files.read('/tmp/qa-client/absent'), (e: any) => e.status === 404);
    await sbx.files.delete('/tmp/qa-client/note.txt'); assert.equal(await sbx.files.exists('/tmp/qa-client/note.txt'), false);
  });
  await check('File watch delivers a real change after readiness', async () => {
    let ready = false, changed = false;
    for await (const event of sbx.files.watch('/tmp/qa-client', { intervalMs: 500, maxSeconds: 15, signal: AbortSignal.timeout(20_000) })) {
      if (event.event === 'ready') { ready = true; await sbx.files.write('/tmp/qa-client/watch.txt', run); }
      if (event.event === 'change' && JSON.stringify(event.data).includes('watch.txt')) { changed = true; break; }
    }
    assert.ok(ready && changed, 'watch must observe the new file');
  });
  await check('Managed binary stdin/stdout, offset continuation, exit and signal', async () => {
    const p = await sbx.process.start({ cmd: ['cat'] });
    const bytes = randomBytes(8192); await p.stdin(bytes, { close: true });
    assert.equal((await p.wait({ timeoutMs: 15_000 })).exit_code, 0);
    const logs = await until(() => p.logs(), l => l.drained === true, 'output drain');
    assert.equal(hash(logs.stdout), hash(bytes)); assert.equal(logs.stdout_dropped, 0);
    assert.equal((await p.logs({ stdoutOffset: logs.stdout_offset })).stdout.length, 0);
    const sleeper = await sbx.process.start({ cmd: ['sleep', '60'] });
    assert.equal((await sleeper.info({ waitMs: 100 })).wait_timed_out, true);
    await sleeper.signal('SIGTERM'); const stopped = await sleeper.wait({ timeoutMs: 10_000 });
    assert.equal(stopped.running, false); assert.equal(stopped.signal, 15);
    await sleeper.kill();
    const timeout = await sbx.process.start({ cmd: ['sleep', '60'], timeoutMs: 250 });
    const expired = await timeout.wait({ timeoutMs: 10_000 });
    assert.equal(expired.running, false); assert.equal(expired.timed_out, true); assert.equal(expired.signal, 9);
  });
  await check('Managed process SSE preserves output and terminal exit', async () => {
    const p = await sbx.process.start({ cmd: ['sh', '-c', 'printf first; sleep 1; printf second; exit 7'] });
    let output = '', exit: number | undefined;
    for await (const event of p.stream({ signal: AbortSignal.timeout(20_000) })) {
      if (event.type === 'stdout') output += event.text;
      assert.notEqual(event.type, 'gap');
      if (event.type === 'exit') exit = event.exit_code;
    }
    assert.equal(output, 'firstsecond'); assert.equal(exit, 7);
  });
  await check('PTY stdin and resize reach the real terminal', async () => {
    const p = await sbx.process.start({ cmd: ['sh'], pty: true, cols: 80, rows: 24 });
    try {
      await p.resize(103, 37); await p.stdin('stty size\n');
      await until(() => p.logs(), l => l.stdout_text.includes('37 103'), 'PTY dimensions');
    } finally { await p.kill(); }
  });
  await check('Python sync/async execution, binary files and list/get on the same guest', async () => {
    await child(['python3', 'verify/client-surface-python.py', sbx.id]);
  });
  await check('CLI live get, exec status, binary upload/download, rename and delete-file', async () => {
    const state = JSON.parse(await cli('sandbox', 'get', sbx.id, '--output', 'json'));
    assert.equal(state.id, sbx.id);
    assert.equal(await cli('sandbox', 'exec', sbx.id, 'printf cli-client'), 'cli-client');
    await child(['bun', 'packages/cli/src/main.ts', 'sandbox', 'exec', sbx.id, 'exit 7', '--api-url', base, '--no-input'], undefined, 7);
    const bytes = randomBytes(65536); await writeFile(join(scratch, 'upload.bin'), bytes);
    await cli('sandbox', 'cp', join(scratch, 'upload.bin'), `${sbx.id}:/tmp/qa-client/cli.bin`);
    await cli('sandbox', 'cp', `${sbx.id}:/tmp/qa-client/cli.bin`, join(scratch, 'download.bin'));
    assert.equal(hash(await readFile(join(scratch, 'download.bin'))), hash(bytes));
    await cli('sandbox', 'rename', sbx.id, run + '-renamed');
    assert.equal((await sbx.refresh()).name, run + '-renamed');
    await cli('sandbox', 'fs', 'rm', sbx.id, '/tmp/qa-client/cli.bin');
    assert.equal(await sbx.files.exists('/tmp/qa-client/cli.bin'), false);
  });
  await check('MCP stdio real CLI transport, binary files, exec, permission and confinement gates', async () => {
    const require = createRequire(join(root, 'packages/cli/package.json'));
    const { Client } = await import(require.resolve('@modelcontextprotocol/sdk/client/index.js'));
    const { StdioClientTransport } = await import(require.resolve('@modelcontextprotocol/sdk/client/stdio.js'));
    const transport = new StdioClientTransport({ command: process.execPath, args: ['packages/cli/src/main.ts', 'mcp', 'start', '--api-url', base, '--permissions', 'read,exec,write,manage', '--confine-sandbox', sbx.id], cwd: root,
      env: Object.fromEntries(Object.entries(childEnv).filter((entry): entry is [string, string] => typeof entry[1] === 'string')), stderr: 'pipe' });
    const client = new Client({ name: 'platinum-development-e2e', version: '1.0.0' });
    try {
      await client.connect(transport);
      const tools = (await client.listTools()).tools.map((t: any) => t.name);
      assert.ok(tools.includes('run_command') && tools.includes('fs_read'));
      assert.ok(!tools.includes('sandbox_create') && !tools.includes('sandbox_delete'));
      const call = async (name: string, args: any) => {
        const r = await client.callTool({ name, arguments: args });
        assert.ok(!r.isError, sanitize(JSON.stringify(r))); return r.structuredContent as any;
      };
      assert.equal((await call('run_command', { command: 'printf mcp-client' })).stdout, 'mcp-client');
      const bytes = randomBytes(2048);
      await call('fs_write', { path: '/tmp/qa-client/mcp.bin', content: bytes.toString('base64'), encoding: 'base64' });
      const read = await call('fs_read', { path: '/tmp/qa-client/mcp.bin', encoding: 'base64' });
      assert.equal(hash(Buffer.from(read.content, 'base64')), hash(bytes));
      const denied = await client.callTool({ name: 'run_command', arguments: { sandbox_id: 'sbx_00000000000000000000000000', command: 'true' } });
      assert.equal(denied.isError, true);
    } finally { await client.close(); await transport.close(); }
  });
  await check('API key reveal-once, read-only enforcement, escalation denial and revocation', async () => {
    const minted = await json('/v1/auth/api-keys', 'POST', { name: run, scopes: ['sandboxes:read'], expires_at: new Date(Date.now() + 600_000).toISOString() });
    assert.ok(minted.id && minted.token); owned.keys.push(minted.id); sensitive.push(minted.token);
    const rows = await json('/v1/auth/api-keys');
    assert.ok(!JSON.stringify(rows).includes(minted.token), 'key list must not expose plaintext');
    await request(`/v1/sandboxes/${sbx.id}`, 'GET', undefined, minted.token);
    await request(`/v1/sandboxes/${sbx.id}/exec`, 'POST', { cmd: 'true' }, minted.token, [403]);
    await request('/v1/auth/api-keys', 'POST', { name: run + '-escalate', scopes: ['*'] }, minted.token, [403]);
    await request('/v1/auth/api-keys', 'POST', { name: run + '-host', scopes: [' HOST:* '] }, key, [403]);
    await request(`/v1/auth/api-keys/${minted.id}`, 'DELETE');
    await request(`/v1/sandboxes/${sbx.id}`, 'GET', undefined, minted.token, [401, 403]);
  });
  await check('API key expiry remains enforced after a successful cached request', async () => {
    const minted = await json('/v1/auth/api-keys', 'POST', { name: run + '-expiry', scopes: ['sandboxes:read'], expires_at: new Date(Date.now() + 5000).toISOString() });
    assert.ok(minted.id && minted.token); owned.keys.push(minted.id); sensitive.push(minted.token);
    await request(`/v1/sandboxes/${sbx.id}`, 'GET', undefined, minted.token);
    await until(async () => {
      const r = await request(`/v1/sandboxes/${sbx.id}`, 'GET', undefined, minted.token, [200, 401, 403]);
      await r.body?.cancel(); return r.status;
    }, status => status === 401 || status === 403, 'cached credential expiry', 15_000);
  });
  await check('Signed preview DNS/TLS/body, absent/tampered/revoked token and unexpose', async () => {
    await sbx.files.write('/tmp/qa-preview/index.html', run);
    const server = await sbx.process.start({ cmd: ['python3', '-m', 'http.server', '8080', '--bind', '0.0.0.0', '--directory', '/tmp/qa-preview'] });
    try {
      const exposed = await sbx.expose(8080, { ttlSeconds: 120 });
      assert.ok(exposed.token); sensitive.push(exposed.token);
      const url = new URL(exposed.url); assert.equal(url.protocol, 'https:');
      assert.ok(url.hostname.endsWith('.sbx-dev.platinum.dev'));
      await until(async () => {
        const r = await fetch(url, { signal: AbortSignal.timeout(10_000) });
        return { status: r.status, body: await r.text() };
      }, r => r.status === 200 && r.body === run, 'public signed preview', 30_000);
      const unsigned = new URL(url); unsigned.searchParams.delete('t');
      const denied = await fetch(unsigned, { signal: AbortSignal.timeout(10_000) });
      await denied.body?.cancel(); assert.equal(denied.status, 404); assert.equal(denied.headers.get('x-pt-edge-verdict'), 'token-required');
      const bad = new URL(url); bad.searchParams.set('t', 'invalid');
      const tampered = await fetch(bad, { signal: AbortSignal.timeout(10_000) }); await tampered.body?.cancel();
      assert.equal(tampered.status, 404); assert.equal(tampered.headers.get('x-pt-edge-verdict'), 'bad-token');
      const other = await sbx.expose(8080, { ttlSeconds: 180 });
      assert.ok(other.token && other.token !== exposed.token); sensitive.push(other.token);
      await sbx.revokeExposeToken(exposed.token);
      await until(async () => { const r = await fetch(url, { signal: AbortSignal.timeout(10_000) }); await r.body?.cancel(); return { status: r.status, verdict: r.headers.get('x-pt-edge-verdict') }; }, r => r.status === 404 && r.verdict === 'bad-token', 'preview revocation');
      const stillValid = await fetch(other.url, { signal: AbortSignal.timeout(10_000) });
      assert.equal(stillValid.status, 200); assert.equal(await stillValid.text(), run);
      await sbx.unexpose(8080);
      await until(async () => { const r = await fetch(other.url, { signal: AbortSignal.timeout(10_000) }); await r.body?.cancel(); return r.status; }, status => status === 404, 'port removal');
    } finally { await server.kill(); }
  });
  await check('Secret injection proved at HTTPS origin, guest non-disclosure, restricted egress and detach', async () => {
    // The origin stores only a SHA256 of the received header. A response echo
    // cannot prove injection because response hygiene removes protected values.
    const source = `from http.server import HTTPServer,BaseHTTPRequestHandler\nimport hashlib,pathlib\nclass H(BaseHTTPRequestHandler):\n def do_GET(self):\n  pathlib.Path('/tmp/qa-origin-header.sha').write_text(hashlib.sha256(self.headers.get('Authorization','').encode()).hexdigest())\n  self.send_response(200);self.end_headers();self.wfile.write(b'origin-ok')\n def log_message(self,*args):pass\nHTTPServer(('0.0.0.0',8081),H).serve_forever()\n`;
    await sbx.files.write('/tmp/qa-origin.py', source);
    const server = await sbx.process.start({ cmd: ['python3', '/tmp/qa-origin.py'] });
    let bound = false;
    try {
      const origin = await sbx.expose(8081, { public: true });
      const url = new URL(origin.url); assert.equal(url.protocol, 'https:');
      assert.ok(url.hostname.endsWith('.sbx-dev.platinum.dev'));
      await until(async () => { const r = await fetch(url, { signal: AbortSignal.timeout(10_000) }); return r.text(); }, body => body === 'origin-ok', 'origin ready');
      const value = 'Bearer qa-' + randomBytes(24).toString('hex'); sensitive.push(value);
      const secret = await json('/v1/secrets', 'POST', { name: run, value, allow: [url.hostname], headers: ['Authorization'] });
      assert.ok(secret.id); owned.secrets.push(secret.id);
      assert.ok(!JSON.stringify(secret).includes(value), 'secret create must not echo plaintext');
      await json('/v1/secrets/bindings', 'POST', { sandbox_id: sbx.id, secret: secret.id, env_name: 'QA_ORIGIN_TOKEN' }); bound = true;
      await until(() => json(`/v1/sandboxes/${sbx.id}/secrets`), s => s.state === 'armed', 'secret lease armed');
      const policy = await json(`/v1/sandboxes/${sbx.id}/network`);
      assert.equal(policy.allow_internet_access, true); assert.equal(policy.proxy, true);
      assert.ok(!JSON.stringify(policy).includes(value), 'network read-back must redact plaintext');
      const fetchGuest = (target: string) => sbx.runCode(`import urllib.request\nprint(urllib.request.urlopen(${JSON.stringify(target)},timeout=10).status)`, { lang: 'python' });
      const fetched = await fetchGuest(url.toString()); assert.equal(fetched.exit_code, 0); assert.equal(fetched.stdout.trim(), '200');
      assert.equal(text(await sbx.files.read('/tmp/qa-origin-header.sha')), hash(value), 'origin must receive injected credential');
      const env = await sbx.sh('env; cat /etc/pt-env 2>/dev/null');
      assert.ok(!env.stdout.includes(value) && !env.stdout.includes('pt_secret_'), 'guest environment must not contain a credential or placeholder');
      const open = await fetchGuest('https://example.com/'); assert.equal(open.exit_code, 0);
      await json(`/v1/sandboxes/${sbx.id}/network`, 'POST', { allow_internet_access: false });
      const restricted = await fetchGuest(url.toString()); assert.equal(restricted.exit_code, 0);
      assert.equal(text(await sbx.files.read('/tmp/qa-origin-header.sha')), hash(value));
      const blocked = await fetchGuest('https://example.com/'); assert.notEqual(blocked.exit_code, 0);
      await json(`/v1/sandboxes/${sbx.id}/network`, 'POST', { allow_internet_access: true });
      await json(`/v1/sandboxes/${sbx.id}/secrets`, 'PUT', { secrets: [] }); bound = false;
      const detached = await json(`/v1/sandboxes/${sbx.id}/network`);
      assert.equal(detached.proxy, false); assert.equal(detached.managed.bindings, 0);
      assert.equal((await fetchGuest('https://example.com/')).exit_code, 0);
    } finally {
      if (bound) { await json(`/v1/sandboxes/${sbx.id}/network`, 'POST', { allow_internet_access: true }); await json(`/v1/sandboxes/${sbx.id}/secrets`, 'PUT', { secrets: [] }); }
      await sbx.unexpose(8081); await server.kill();
    }
  });
  await check('Webhook HTTPS delivery, exact HMAC, real lifecycle events and SSRF refusal', async () => {
    await sbx.files.write('/tmp/qa-hook.py', `from http.server import HTTPServer,BaseHTTPRequestHandler\nimport json\nclass H(BaseHTTPRequestHandler):\n def do_GET(self):\n  self.send_response(200);self.end_headers();self.wfile.write(b'hook-ready')\n def do_POST(self):\n  body=self.rfile.read(int(self.headers.get('Content-Length','0'))).decode()\n  with open('/tmp/qa-hook.jsonl','a') as f:f.write(json.dumps({'body':body,'signature':self.headers.get('x-pt-signature')})+'\\n')\n  self.send_response(204);self.end_headers()\n def log_message(self,*args):pass\nHTTPServer(('0.0.0.0',8082),H).serve_forever()\n`);
    const receiver = await sbx.process.start({ cmd: ['python3', '/tmp/qa-hook.py'] });
    try {
      const exposure = await sbx.expose(8082, { public: true });
      await until(async () => (await fetch(exposure.url, { signal: AbortSignal.timeout(10_000) })).text(), t => t === 'hook-ready', 'webhook origin ready');
      await request('/v1/webhooks', 'POST', { url: 'http://127.0.0.1/private' }, key, [400]);
      const secret = randomBytes(24).toString('hex'); sensitive.push(secret);
      const hook = await json('/v1/webhooks', 'POST', { url: exposure.url, secret, events: ['sandbox.created', 'sandbox.deleted'] });
      assert.ok(hook.id); owned.webhooks.push(hook.id); assert.equal(hook.secret_returned_once, secret);
      assert.ok(!JSON.stringify(await json('/v1/webhooks')).includes(secret));
      const ping = await json(`/v1/webhooks/${hook.id}/test`, 'POST'); assert.ok(ping.delivery_id);
      const neighbour = await pt.sandboxes.create({ template: template!.name, name: run + '-hook', cpu: 1, ram_mb: 1024, metadata: { qa_run: run } });
      owned.sandboxes.push(neighbour.id); await neighbour.waitRunning({ timeoutMs: 120_000 });
      await neighbour.delete();
      await until(() => json(`/v1/webhooks/${hook.id}/deliveries`), page => {
        return ['ping', 'sandbox.created', 'sandbox.deleted'].every(event => page.rows.some((r: any) => r.event === event && r.status === 'success'));
      }, 'signed webhook lifecycle deliveries', 60_000);
      const records = text(await sbx.files.read('/tmp/qa-hook.jsonl')).trim().split('\n').map(line => JSON.parse(line));
      for (const record of records) {
        assert.equal(record.signature, 'sha256=' + createHmac('sha256', secret).update(record.body).digest('hex'));
        assert.equal(JSON.parse(record.body).org_id, org);
      }
      assert.ok(records.some(r => JSON.parse(r.body).event === 'sandbox.created' && r.body.includes(neighbour.id)));
      assert.ok(records.some(r => JSON.parse(r.body).event === 'sandbox.deleted' && r.body.includes(neighbour.id)));
      await request(`/v1/webhooks/${hook.id}`, 'DELETE');
      assert.ok(!(await json('/v1/webhooks')).some((row: any) => row.id === hook.id));
    } finally { await sbx.unexpose(8082); await receiver.kill(); }
  });
  await check('Volumes binary gateway, commit restore, fork isolation and tag lifecycle', async () => {
    // New namespaces initialize their canonical empty image asynchronously.
    // Retry only the documented 503, never a 500 or an accepted create.
    const vol = await until(async () => {
      const response = await request('/v1/volumes', 'POST', { name: run }, key, [200, 201, 202, 503]);
      const body = await response.json() as any;
      if (response.status === 503) { assert.equal(body.code, 'unavailable'); return null; }
      assert.ok(body.id); owned.volumes.push(body.id); return body;
    }, value => value !== null, 'canonical volume storage initialization', 120_000);
    const path = `/v1/volumes/${vol.id}/files/content?path=/probe.bin`;
    const bytes = randomBytes(65536), first = await json(path, 'PUT', bytes); assert.ok(first.commit_id);
    assert.equal(hash(new Uint8Array(await (await request(path)).arrayBuffer())), hash(bytes));
    await json(`/v1/volumes/${vol.id}/tags/baseline`, 'PUT', { commit: first.commit_id });
    await json(path, 'PUT', new TextEncoder().encode('later'));
    await json(`/v1/volumes/${vol.id}/restore`, 'POST', { to: first.commit_id });
    assert.equal(hash(new Uint8Array(await (await request(path)).arrayBuffer())), hash(bytes));
    const fork = await json(`/v1/volumes/${vol.id}/fork`, 'POST', { name: run + '-fork' }); owned.volumes.push(fork.id);
    const forkPath = `/v1/volumes/${fork.id}/files/content?path=/probe.bin`;
    assert.equal(hash(new Uint8Array(await (await request(forkPath)).arrayBuffer())), hash(bytes));
    await json(forkPath, 'PUT', new TextEncoder().encode('fork-only'));
    assert.equal(hash(new Uint8Array(await (await request(path)).arrayBuffer())), hash(bytes));
    await request(`/v1/volumes/${vol.id}/tags/baseline`, 'DELETE');
  });
  await check('Live volume mount, guest commit, read-only refusal and detach', async () => {
    assert.ok(owned.volumes[0], 'volume fixture required');
    const volume = await pt.volumes.get(owned.volumes[0]);
    let mounted = false;
    try {
      await sbx.volumes.attach('/qa-volume', volume); mounted = true;
      await until(() => sbx.volumes.get('/qa-volume').info(), m => m.state === 'mounted', 'volume mounted');
      const bytes = await (await request(`/v1/volumes/${volume.id}/files/content?path=/probe.bin`)).arrayBuffer();
      assert.equal(hash(await sbx.files.read('/qa-volume/probe.bin')), hash(new Uint8Array(bytes)));
      await sbx.files.write('/qa-volume/from-guest.txt', run);
      const commit = await sbx.volumes.get('/qa-volume').commit(); assert.ok(commit.commit_id);
      assert.equal(await (await request(`/v1/volumes/${volume.id}/files/content?path=/from-guest.txt`)).text(), run);
      await sbx.volumes.detach('/qa-volume'); mounted = false;
      await sbx.volumes.attach('/qa-volume', volume.readOnly()); mounted = true;
      await until(() => sbx.volumes.get('/qa-volume').info(), m => m.state === 'mounted', 'read-only volume mounted');
      assert.equal(text(await sbx.files.read('/qa-volume/from-guest.txt')), run);
      const write = await sbx.sh('echo should-fail > /qa-volume/forbidden.txt'); assert.notEqual(write.exit_code, 0);
      await assert.rejects(sbx.volumes.get('/qa-volume').commit(), (e: any) => e.status === 409 && e.code === 'read_only_mount');
    } finally { if (mounted) await sbx.volumes.detach('/qa-volume', { commit: false }); }
  });
  await check('Serving build stayed fixed throughout the live run', async () => {
    assert.equal((await json('/')).sourceVersion, sourceVersion);
  });
} catch (e: any) {
  checks.push({ name: 'fixture setup', status: 'failed', error: sanitize(e.message) });
} finally {
  if (verifiedIdentity) await check('Discover any run-owned create whose response was interrupted', async () => {
    for (let offset = 0; ; offset += 200) {
      const page = await json(`/v1/sandboxes?paginated=true&limit=200&offset=${offset}`);
      for (const row of page.rows) {
        if (row.metadata?.qa_run === run && row.state !== 'deleted' && !owned.sandboxes.includes(row.id)) owned.sandboxes.push(row.id);
      }
      if (!page.has_more || page.rows.length === 0) break;
    }
  });
  for (const [kind, ids] of Object.entries(owned)) {
    const prefix = kind === 'keys' ? '/v1/auth/api-keys/' : `/v1/${kind}/`;
    for (const id of ids) await check(`cleanup ${kind} ${id}`, async () => {
      await request(prefix + id, 'DELETE', undefined, key, [200, 202, 204, 404]);
      if (kind === 'webhooks') assert.ok(!(await json('/v1/webhooks')).some((row: any) => row.id === id));
      else if (kind === 'templates') assert.equal((await json(prefix + id)).state, 'deprecated');
      else if (kind !== 'keys') await request(prefix + id, 'GET', undefined, key, [404]);
    });
  }
  await rm(scratch, { recursive: true, force: true });
  const receipt = { run, sourceVersion, startedAt, completedAt: new Date().toISOString(), owned, checks, status: checks.every(c => c.status === 'passed') ? 'passed' : 'failed' };
  if (process.env.PT_E2E_RECEIPT) await writeFile(process.env.PT_E2E_RECEIPT, JSON.stringify(receipt, null, 2));
  console.log(JSON.stringify(receipt, null, 2));
  if (receipt.status !== 'passed') process.exitCode = 1;
}
