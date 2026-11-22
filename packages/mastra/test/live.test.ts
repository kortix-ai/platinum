// Live suite against a real Platinum control plane. Opt-in: without PT_E2E the
// whole file skips, so a bare `bun test` stays offline.
//
//   PT_E2E=1 PT_API_URL=https://api-dev.platinum.dev PT_TOKEN=… bun test test/live.test.ts
//
// Every sandbox it creates is named `mastra-live-*` / `mastra-agent-*` and is
// deleted at the end, pass or fail. Part 2 runs a real Mastra Agent over a
// Workspace backed by the provider, with a scripted model (no LLM key needed):
// the workspace's own tools run in the sandbox.
import { afterAll, describe, expect, test } from 'bun:test';
import { Agent } from '@mastra/core/agent';
import { FileExistsError, FileNotFoundError, Workspace } from '@mastra/core/workspace';
import { PlatinumSandbox } from '../src/index.js';
import { scriptedModel } from './scripted-model.js';

const enabled = !!process.env.PT_E2E;
const apiUrl = process.env.PT_API_URL ?? 'https://api-dev.platinum.dev';
const apiKey = process.env.PT_TOKEN;
const run = Date.now().toString(36);
const created: PlatinumSandbox[] = [];
/** Every Platinum sandbox id a test started, checked for deletion at the end. */
const ids = new Set<string>();
const track = (sandbox: PlatinumSandbox) => { if (sandbox.sandboxId) ids.add(sandbox.sandboxId); };
const report: Record<string, unknown> = {};

const timed = async <T>(label: string, fn: () => Promise<T>): Promise<T> => {
  const t = performance.now();
  try {
    return await fn();
  } finally {
    report[`${label}_ms`] = Math.round(performance.now() - t);
  }
};

function newSandbox(prefix: string, extra: ConstructorParameters<typeof PlatinumSandbox>[0] = {}) {
  const sandbox = new PlatinumSandbox({ apiUrl, apiKey, id: `${prefix}-${run}`, cpu: 1, ramMb: 1024, autoStopMinutes: 15, ...extra });
  created.push(sandbox);
  return sandbox;
}

afterAll(async () => {
  if (!enabled) return;
  for (const sandbox of created) {
    track(sandbox);
    await sandbox._destroy().catch((e) => console.error('destroy failed', sandbox.sandboxId, e));
  }
  const client = created[0]!.client;
  const deleted: Record<string, string> = {};
  for (const id of ids) {
    deleted[id] = await client.sandboxes.get(id).then((s) => s.state, (e) => (e?.status === 404 ? 'not_found' : `error: ${e}`));
  }
  const leftovers: string[] = [];
  for await (const row of client.sandboxes.iterate({ pageSize: 200 })) {
    if (row.name && /^mastra-(live|agent)-/.test(row.name) && row.name.endsWith(`-${run}`)) leftovers.push(`${row.id} ${row.name} ${row.state}`);
  }
  report.cleanup = { deleted, leftovers };
  console.log(`LIVE REPORT ${JSON.stringify(report, null, 2)}`);
  expect(leftovers).toEqual([]);
  for (const state of Object.values(deleted)) expect(['deleted', 'not_found']).toContain(state);
});

describe.skipIf(!enabled)('PlatinumSandbox on a live control plane', () => {
  const sandbox = enabled ? newSandbox('live', { env: { CREATED_WITH: 'create-env' } }) : (null as unknown as PlatinumSandbox);

  test('start creates the sandbox', async () => {
    const r = await timed('start_create', () => sandbox._start());
    expect(r).toEqual({ outcome: 'created' });
    expect(sandbox.sandboxId).toMatch(/^sbx_/);
    track(sandbox);
    report.sandbox = { id: sandbox.sandboxId, name: `mastra-live-${run}`, info: await sandbox.getInfo() };
  }, 180_000);

  test('the default instructions match the image', async () => {
    const r = await sandbox.executeCommand(
      'grep PRETTY_NAME /etc/os-release; python3 --version; pip --version | cut -d" " -f1-2; for c in bash apt-get git node curl; do command -v $c >/dev/null && echo "$c: yes" || echo "$c: no"; done; pwd',
      [], { timeout: 30_000 });
    report.image = r.stdout;
    expect(r.stdout).toContain('Debian GNU/Linux 13');
    expect(r.stdout).toContain('Python 3.12');
    expect(r.stdout).toContain('bash: yes');
    expect(r.stdout).toContain('apt-get: yes');
    expect(r.stdout).toContain('git: no');
    expect(r.stdout).toContain('node: no');
    expect(r.stdout).toContain('curl: no');
    expect(r.stdout.trim().endsWith('/workspace')).toBe(true);
    const text = sandbox.getInstructions();
    for (const claim of ['Debian 13', 'Python 3.12', 'apt-get', 'git, Node.js and curl are not installed', '/workspace']) expect(text).toContain(claim);
  }, 60_000);

  test('executeCommand: exit codes, cwd, env, quoting (one POST /exec each)', async () => {
    const ok = await timed('exec_echo', () => sandbox.executeCommand('echo hello; echo oops >&2', [], { timeout: 30_000 }));
    expect(ok).toMatchObject({ success: true, exitCode: 0, stdout: 'hello\n', stderr: 'oops\n' });
    const three = await sandbox.executeCommand('exit 3', [], { timeout: 30_000 });
    expect(three).toMatchObject({ success: false, exitCode: 3 });
    const missing = await sandbox.executeCommand('definitely-not-a-command', [], { timeout: 30_000 });
    expect(missing.exitCode).toBe(127);
    expect((await sandbox.executeCommand('pwd', [], { timeout: 30_000, cwd: '/tmp' })).stdout).toBe('/tmp\n');
    const quoted = await sandbox.executeCommand('printf "%s|"', ['two words', "it's", '$HOME', '`id`'], { timeout: 30_000 });
    expect(quoted.stdout).toBe("two words|it's|$HOME|`id`|");
    sandbox.setEnv((env) => ({ ...env, FROM_SETENV: 'overlay' }));
    const env = await sandbox.executeCommand('echo "$CREATED_WITH $FROM_SETENV $PER_CALL"', [], { timeout: 30_000, env: { PER_CALL: 'call' } });
    expect(env.stdout).toBe('create-env overlay call\n');
    report.exec = { ok, three: three.exitCode, missing: { exitCode: missing.exitCode, stderr: missing.stderr }, quoted: quoted.stdout, env: env.stdout };
  }, 120_000);

  test('executeCommand: a timeout kills the command and reports timedOut', async () => {
    const r = await timed('exec_timeout', () => sandbox.executeCommand('echo before; sleep 20; echo after', [], { timeout: 1_500 }));
    expect(r).toMatchObject({ success: false, exitCode: 124, timedOut: true, stdout: 'before\n' });
    report.exec_timeout = { exitCode: r.exitCode, timedOut: r.timedOut, stdout: r.stdout, stderr: r.stderr };
  }, 60_000);

  test('executeCommand past 80 s of timeout runs as a managed process and streams', async () => {
    const chunks: string[] = [];
    const r = await timed('exec_managed', () => sandbox.executeCommand(
      'for i in 1 2 3; do echo tick $i; sleep 0.3; done; exit 4', [], { timeout: 120_000, onStdout: (d) => chunks.push(d) }));
    expect(r).toMatchObject({ success: false, exitCode: 4, stdout: 'tick 1\ntick 2\ntick 3\n' });
    expect(chunks.length).toBeGreaterThan(1);
    const quick = await timed('exec_managed_quick', () => sandbox.executeCommand('true'));
    expect(quick.exitCode).toBe(0);
    const killed = await timed('exec_managed_timeout', () => sandbox.processes.spawn('sleep 30', { timeout: 1_000, stdinMode: 'ignore' }).then((h) => h.wait()));
    expect(killed).toMatchObject({ exitCode: 124, timedOut: true });
    report.exec_managed = { exitCode: r.exitCode, chunks: chunks.length, stdout: r.stdout, timeout: { exitCode: killed.exitCode, timedOut: killed.timedOut } };
  }, 120_000);

  test('processes: spawn, read output, list, stdin, kill', async () => {
    const h = await timed('process_spawn', () => sandbox.processes.spawn(`python3 -u -c 'import time\nfor i in range(1000):\n  print("line", i)\n  time.sleep(0.1)'`));
    const deadline = Date.now() + 15_000;
    while (!h.stdout.includes('line 3') && Date.now() < deadline) await new Promise((r) => setTimeout(r, 100));
    expect(h.stdout).toContain('line 0\nline 1\nline 2\nline 3');
    const listed = await sandbox.processes.list();
    expect(listed.find((p) => p.pid === h.pid)).toMatchObject({ running: true });
    expect(await sandbox.processes.kill(h.pid)).toBe(true);
    const done = await h.wait();
    expect(done.exitCode).toBe(137);
    const cat = await sandbox.processes.spawn('cat');
    await cat.sendStdin('ping\n');
    await cat.closeStdin();
    const catDone = await cat.wait();
    expect(catDone).toMatchObject({ exitCode: 0, stdout: 'ping\n' });
    report.processes = { pid: h.pid, osPid: (h as unknown as { osPid: number }).osPid, linesBeforeKill: h.stdout.split('\n').length - 1, killedExit: done.exitCode, cat: catDone.stdout };
  }, 60_000);

  test('filesystem: write, read, list, stat, copy, move, append, delete', async () => {
    const fs = sandbox.filesystem;
    await timed('fs_write', () => fs.writeFile('notes/a.txt', 'alpha\n'));
    expect(await timed('fs_read', () => fs.readFile('/workspace/notes/a.txt', { encoding: 'utf-8' }))).toBe('alpha\n');
    await fs.appendFile('notes/a.txt', 'beta\n');
    expect(await fs.readFile('notes/a.txt', { encoding: 'utf-8' })).toBe('alpha\nbeta\n');
    await expect(fs.writeFile('notes/a.txt', 'x', { overwrite: false })).rejects.toBeInstanceOf(FileExistsError);
    await fs.copyFile('notes/a.txt', 'notes/sub/b.txt');
    await fs.moveFile('notes/sub/b.txt', 'notes/sub/c.txt');
    await fs.mkdir('notes/empty');
    const top = await timed('fs_readdir', () => fs.readdir('notes'));
    expect(top.map((e) => `${e.name}:${e.type}`).sort()).toEqual(['a.txt:file', 'empty:directory', 'sub:directory']);
    const all = await timed('fs_readdir_recursive', () => fs.readdir('notes', { recursive: true }));
    expect(all.map((e) => e.name).sort()).toEqual(['a.txt', 'empty', 'sub', 'sub/c.txt']);
    const st = await fs.stat('notes/sub/c.txt');
    expect(st).toMatchObject({ type: 'file', size: 11, path: '/workspace/notes/sub/c.txt' });
    await fs.deleteFile('notes/sub/c.txt');
    await expect(fs.readFile('notes/sub/c.txt')).rejects.toBeInstanceOf(FileNotFoundError);
    await sandbox.writeFiles([{ path: 'bin/run.sh', content: '#!/bin/sh\necho ran\n', mode: 0o755 }]);
    const ran = await sandbox.executeCommand('./bin/run.sh', [], { timeout: 30_000 });
    expect(ran.stdout).toBe('ran\n');
    report.filesystem = { readdir: top, recursive: all.map((e) => e.name), stat: { ...st, createdAt: undefined }, writeFilesMode: ran.stdout };
  }, 120_000);

  test('networking: a published port serves a background server', async () => {
    await sandbox.filesystem.writeFile('site/index.html', 'hello from platinum\n');
    const server = await sandbox.processes.spawn('python3 -m http.server 8000', { cwd: '/workspace/site' });
    await new Promise((r) => setTimeout(r, 1_500));
    const url = await sandbox.networking.getPortUrl(8000);
    expect(url).toBeTruthy();
    let body = '';
    for (let i = 0; i < 10 && !body.includes('hello'); i++) {
      body = await fetch(url!).then((r) => r.text()).catch(() => '');
      if (!body.includes('hello')) await new Promise((r) => setTimeout(r, 1_000));
    }
    expect(body).toBe('hello from platinum\n');
    report.networking = { host: new URL(url!).host, tokened: new URL(url!).search.length > 0, body };
    await server.kill();
  }, 60_000);

  test('snapshot, then roll the disk back to it', async () => {
    await sandbox.filesystem.writeFile('state.txt', 'v1');
    await timed('snapshot', () => sandbox.snapshot());
    expect(sandbox.lastSnapshotId).toMatch(/^snap_/);
    await sandbox.filesystem.writeFile('state.txt', 'v2');
    await timed('restore_snapshot', () => sandbox.restoreSnapshot());
    expect(await sandbox.filesystem.readFile('state.txt', { encoding: 'utf-8' })).toBe('v1');
    report.snapshot = { id: sandbox.lastSnapshotId };
  }, 240_000);

  test('stop keeps memory and processes; start resumes them', async () => {
    const keeper = await sandbox.processes.spawn('sleep 600');
    await new Promise((r) => setTimeout(r, 500));
    await timed('stop', () => sandbox._stop());
    expect(sandbox.status).toBe('stopped');
    expect((await sandbox.platinum.refresh()).state).toBe('stopped');
    const r = await timed('start_resume', () => sandbox._start());
    track(sandbox);
    expect(r).toEqual({ outcome: 'connected' });
    const listed = await sandbox.processes.list();
    const alive = listed.find((p) => p.pid === keeper.pid);
    report.stop_start = { memorySaved: sandbox.lastStopMemorySaved, restore: sandbox.lastRestore, processSurvived: alive?.running === true };
    if (sandbox.lastRestore === 'memory') expect(alive?.running).toBe(true);
    const after = await sandbox.executeCommand('cat /workspace/state.txt', [], { timeout: 30_000 });
    expect(after.stdout).toBe('v1');
  }, 240_000);

  test('destroy deletes the sandbox', async () => {
    const id = sandbox.sandboxId!;
    await timed('destroy', () => sandbox._destroy());
    expect(sandbox.status).toBe('destroyed');
    const state = await sandbox.client.sandboxes.get(id).then((s) => s.state, (e) => (e?.status === 404 ? 'not_found' : `error ${e}`));
    expect(['deleted', 'not_found']).toContain(state);
    report.destroy = { id, state };
  }, 120_000);
});

// ── Part 2: a Mastra Agent over a Platinum-backed Workspace ────────────────

describe.skipIf(!enabled)('a Mastra Agent with a Platinum workspace', () => {
  test('the workspace tools write, run, background and list in the sandbox', async () => {
    const sandbox = newSandbox('agent');
    const workspace = new Workspace({ id: `ws-${run}`, name: 'platinum-live', sandbox, filesystem: sandbox.filesystem });
    const seen = { prompts: [] as unknown[] };
    const pidOf = (s: string) => s.match(/PID: (p_[A-Za-z0-9]+)/)?.[1] ?? 'missing';
    const model = scriptedModel([
      { tool: 'mastra_workspace_write_file', input: () => ({ path: 'hello.py', content: 'import sys, platform\nprint("hello from python", sys.version.split()[0], "on", platform.freedesktop_os_release()["PRETTY_NAME"])\n' }) },
      { tool: 'mastra_workspace_execute_command', input: () => ({ command: 'python3 hello.py && pwd' }) },
      { tool: 'mastra_workspace_execute_command', input: () => ({ command: 'python3 -u -m http.server 8000', background: true }) },
      { tool: 'mastra_workspace_execute_command', input: () => ({ command: 'sleep 1; python3 -c "import urllib.request; print(urllib.request.urlopen(\'http://127.0.0.1:8000/hello.py\').status)"', timeout: 30 }) },
      { tool: 'mastra_workspace_get_process_output', input: () => ({ pid: pidOf(JSON.stringify(seen.prompts.at(-1))) }) },
      { tool: 'mastra_workspace_kill_process', input: () => ({ pid: pidOf(JSON.stringify(seen.prompts.at(-1))) }) },
      { tool: 'mastra_workspace_list_files', input: () => ({ path: '.' }) },
      { tool: 'mastra_workspace_read_file', input: () => ({ path: 'hello.py' }) },
    ], seen);
    const agent = new Agent({
      id: 'platinum-live-agent', name: 'platinum-live-agent',
      instructions: 'You are a coding agent. Use the workspace tools.',
      model, workspace,
    });
    await timed('workspace_init', () => workspace.init());
    track(sandbox);
    const result = await timed('agent_generate', () => agent.generate('Write hello.py that prints the Python version, run it, serve the folder and show me the files.', { maxSteps: 12 }));
    const text = result.text;
    report.agent = {
      sandboxId: sandbox.sandboxId,
      steps: result.steps?.length,
      toolCalls: result.steps?.flatMap((s: { toolCalls?: Array<{ payload?: { toolName?: string }; toolName?: string }> }) => (s.toolCalls ?? []).map((c) => c.payload?.toolName ?? c.toolName)),
      text,
      systemPromptHasSandboxInstructions: JSON.stringify(seen.prompts[0]).includes('Platinum sandbox: an isolated microVM'),
    };
    expect(text).toContain('mastra_workspace_write_file');
    expect(text).toMatch(/hello from python 3\.12\.\d+ on Debian GNU\/Linux 13/);
    expect(text).toContain('/workspace');
    expect(text).toMatch(/Started background process \(PID: p_/);
    expect(text).toMatch(/execute_command => 200/);
    expect(text).toContain('hello.py');
    expect(JSON.stringify(seen.prompts[0])).toContain('Platinum sandbox: an isolated microVM');
    // The tools really ran in the sandbox: read back what the agent wrote.
    expect(await sandbox.filesystem.readFile('/workspace/hello.py', { encoding: 'utf-8' })).toContain('hello from python');
    await timed('workspace_destroy', () => workspace.destroy());
    expect(sandbox.status).toBe('destroyed');
  }, 300_000);
});
