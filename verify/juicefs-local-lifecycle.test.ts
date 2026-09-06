import { expect, test } from 'bun:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { attachedIdentity, checksumScript, detachedIdentity, directionalReadScript, directionalWriteScript,
  expectedDirectionalChecksum, expectedWriterChecksum, fixtureId, liveWriterPrefixChecksumScript, liveWriterState,
  liveWriterAdvanced, operationId, pollLiveWriterProgress, sandboxHost, sandboxReady, seedWriterScript } from './juicefs-local-lifecycle-contract';

async function run(args: string[], env: Record<string, string> = {}) {
  const child = Bun.spawn(['bun', new URL('./juicefs-local-lifecycle.ts', import.meta.url).pathname, ...args], {
    env: { PATH: process.env.PATH!, ...env }, stdout: 'pipe', stderr: 'pipe',
  });
  const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  return { output: out + err, code };
}
test('default is non-mutating dry run without credentials', async () => {
  const result = await run([]);
  expect(result.code).toBe(0);
  expect(result.output).toContain('No network calls');
});
test('execution refuses missing explicit authorization before contacting a CP', async () => {
  expect((await run(['--execute-local'])).code).not.toBe(0);
});
test('local acceptance cannot target a hosted or arbitrary network endpoint', async () => {
  for (const base of ['https://api.platinum.dev', 'https://api-dev.platinum.dev', 'http://100.0.0.1:3002', 'http://localhost:3002@evil.invalid']) {
    const result = await run(['--execute-local'], { PT_LOCAL_JUICEFS_ALLOW: 'execute-isolated-local-juicefs', PT_LOCAL_JUICEFS_API: base });
    expect(result.code).not.toBe(0);
    expect(result.output).toContain('missing/invalid PT_LOCAL_JUICEFS_API');
  }
});

test('sandbox readiness and placement consume the actual GET camel-case host contract', () => {
  expect(sandboxHost({ id: 'sbx_one', hostId: 'host_one' })).toBe('host_one');
  expect(sandboxHost({ id: 'sbx_one', host_id: 'host_one' })).toBe('host_one');
  expect(() => sandboxHost({ hostId: 'host_one', host_id: 'host_two' })).toThrow();
  expect(sandboxReady({ state: 'running' })).toBe(false);
  expect(sandboxReady({ state: 'running', agent_ready: true, runtime_ready: null })).toBe(true);
  expect(sandboxReady({ state: 'running', agent_ready: true, runtime_ready: false })).toBe(false);
});

test('mutation shapes preserve distinct operation and resource identities', () => {
  expect(operationId({ id: 'vol_one', operation_id: 'jfop_create' })).toBe('jfop_create');
  expect(operationId({ id: 'vsnap_one', operation: { id: 'jfop_checkpoint' } })).toBe('jfop_checkpoint');
  expect(operationId({ operation: { id: 'jfop_restore' }, target_volume_id: 'vol_fork' })).toBe('jfop_restore');
  expect(operationId({ id: 'jfop_delete', operation_id: 'jfop_delete', kind: 'delete' })).toBe('jfop_delete');
  expect(() => operationId({ id: 'vol_one' })).toThrow();
  expect(() => fixtureId('jfop_one', 'vol')).toThrow();
});

test('attachment acceptance rejects vacuous empty lists, duplicate placement, or a changed epoch', () => {
  const placements = [{ sandbox: 'sbx_one', host: 'host_one' }, { sandbox: 'sbx_two', host: 'host_two' }];
  const rows = placements.map((p, i) => ({ id: `vatt_${i}`, volume_id: 'vol_one', sandbox_id: p.sandbox, host_id: p.host,
    driver: 'juicefs', mode: 'rw', state: 'attached', mount_path: '/mnt/test', attach_epoch: 1, detached_at: null }));
  const original = attachedIdentity(rows, 'vol_one', '/mnt/test', placements);
  expect(original).toHaveLength(2);
  expect(() => attachedIdentity([], 'vol_one', '/mnt/test', placements)).toThrow();
  expect(() => attachedIdentity([rows[0], rows[0]], 'vol_one', '/mnt/test', placements)).toThrow();
  expect(detachedIdentity([], original)).toBe(false);
  const detached = rows.map(row => ({ ...row, state: 'detached', detached_at: new Date().toISOString() }));
  expect(detachedIdentity(detached, original)).toBe(true);
  expect(detachedIdentity([{ ...detached[0], attach_epoch: 2 }, detached[1]], original)).toBe(false);
  expect(detachedIdentity([...detached, { ...rows[0], id: 'vatt_unexpected' }], original)).toBe(false);
});

test('the actual guest checksum script verifies declared bytes, not merely cross-host agreement', async () => {
  const fixture = await mkdtemp(join(tmpdir(), 'platinum-juicefs-checksum-'));
  const execute = async (script: string) => {
    const child = Bun.spawn(['sh', '-c', script], { stdout: 'pipe', stderr: 'pipe' });
    const [output, error, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    return { output: output.trim(), error, code };
  };
  try {
    expect((await execute(checksumScript(fixture))).code).not.toBe(0);
    for (const writer of [0, 1]) expect((await execute(seedWriterScript(fixture, writer))).code).toBe(0);
    const good = await execute(checksumScript(fixture));
    expect(good.code).toBe(0);
    expect(good.output).toBe(expectedWriterChecksum());
    await writeFile(join(fixture, 'writer1', '99'), 'corrupt but present\n');
    const corrupt = await execute(checksumScript(fixture));
    expect(corrupt.code).toBe(0);
    expect(corrupt.output).not.toBe(expectedWriterChecksum());
    await rm(join(fixture, 'writer1', '99'));
    expect((await execute(checksumScript(fixture))).code).not.toBe(0);
  } finally {
    await rm(fixture, { recursive: true, force: true });
  }
});

test('live-writer acceptance requires every acknowledged prefix file and exact bytes', async () => {
  const fixture = await mkdtemp(join(tmpdir(), 'platinum-juicefs-live-prefix-'));
  const execute = async (script: string) => {
    const child = Bun.spawn(['sh', '-c', script], { stdout: 'pipe', stderr: 'pipe' });
    const [output, error, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    return { output: output.trim(), error, code };
  };
  try {
    await mkdir(join(fixture, 'live-writer0'), { recursive: true });
    await Bun.write(join(fixture, 'live-writer0', 'sequence-00000001'), 'writer=0 sequence=00000001\n');
    await Bun.write(join(fixture, 'live-writer0', 'sequence-00000002'), 'writer=0 sequence=00000002\n');
    await Bun.write(join(fixture, 'live-writer0', 'sequence-00000003'), 'writer=0 sequence=00000003\n');
    expect((await execute(liveWriterPrefixChecksumScript(fixture, 0, 3))).code).toBe(0);
    await writeFile(join(fixture, 'live-writer0', 'sequence-00000002'), 'corrupt\n');
    expect((await execute(liveWriterPrefixChecksumScript(fixture, 0, 3))).code).not.toBe(0);
    await writeFile(join(fixture, 'live-writer0', 'sequence-00000002'), 'writer=0 sequence=00000002');
    expect((await execute(liveWriterPrefixChecksumScript(fixture, 0, 3))).code).not.toBe(0);
    await writeFile(join(fixture, 'live-writer0', 'sequence-00000002'), 'writer=0 sequence=00000002\n\n');
    expect((await execute(liveWriterPrefixChecksumScript(fixture, 0, 3))).code).not.toBe(0);
    await writeFile(join(fixture, 'live-writer0', 'sequence-00000002'), 'writer=0 sequence=00000002\n');
    await rm(join(fixture, 'live-writer0', 'sequence-00000002'));
    expect((await execute(liveWriterPrefixChecksumScript(fixture, 0, 3))).code).not.toBe(0);
    expect(() => liveWriterPrefixChecksumScript(fixture, 0, 0)).toThrow('positive integer');
  } finally {
    await rm(fixture, { recursive: true, force: true });
  }
});

test('writer state evidence has a strict checkpoint boundary', () => {
  expect(liveWriterState({ running: true, pid: 12, handle: 'proc_writer', timed_out: false }, 1)).toBe(true);
  expect(liveWriterState({ running: false, pid: 12, handle: 'proc_writer' }, 1)).toBe(false);
  expect(liveWriterState({ running: true, pid: 12, handle: 'proc_writer', timed_out: true }, 1)).toBe(false);
  expect(liveWriterState({ running: true, pid: 12, handle: 'proc_writer' }, 0)).toBe(false);
  expect(liveWriterState({ running: true, pid: 12, handle: 'exec_writer' }, 1)).toBe(false);
  expect(liveWriterAdvanced({ running: true, pid: 12, handle: 'proc_writer' }, { pid: 12, handle: 'proc_writer' }, 3, 4)).toBe(true);
  expect(liveWriterAdvanced({ running: true, pid: 12, handle: 'proc_replaced' }, { pid: 12, handle: 'proc_writer' }, 3, 4)).toBe(false);
  expect(liveWriterAdvanced({ running: false, pid: 12, handle: 'proc_writer' }, { pid: 12, handle: 'proc_writer' }, 3, 4)).toBe(false);
  expect(liveWriterAdvanced({ running: true, pid: 12, handle: 'proc_writer' }, { pid: 12, handle: 'proc_writer' }, 3, 3)).toBe(false);
});

test('live-writer progress polling uses a fresh baseline and bounded identity-safe samples', async () => {
  const sample = (info: any, acknowledged: number) => async () => ({ info, acknowledged });
  await expect(pollLiveWriterProgress({ pid: 12, handle: 'proc_writer' }, 4, sample({ running: true, pid: 12, handle: 'proc_writer' }, 4), { timeoutMs: 5, pollMs: 2 })).rejects.toThrow('did not advance');
  expect(await pollLiveWriterProgress({ pid: 12, handle: 'proc_writer' }, 4, sample({ running: true, pid: 12, handle: 'proc_writer' }, 5), { timeoutMs: 5 })).toBe(5);
  await expect(pollLiveWriterProgress({ pid: 12, handle: 'proc_writer' }, 4, sample({ running: true, pid: 12, handle: 'proc_writer' }, 3), { timeoutMs: 5 })).rejects.toThrow('regressed');
  await expect(pollLiveWriterProgress({ pid: 12, handle: 'proc_writer' }, 4, sample({ running: true, pid: 13, handle: 'proc_writer' }, 5))).rejects.toThrow('same running managed process');
  await expect(pollLiveWriterProgress({ pid: 12, handle: 'proc_writer' }, 4, sample({ running: false, pid: 12, handle: 'proc_writer' }, 5))).rejects.toThrow('same running managed process');
  await expect(pollLiveWriterProgress({ pid: 12, handle: 'proc_writer' }, 4, sample({ running: true, pid: 12, handle: 'proc_writer', timed_out: true }, 5))).rejects.toThrow('same running managed process');
  await expect(pollLiveWriterProgress({ pid: 12, handle: 'proc_writer' }, 4, async () => { throw new Error('sample failure'); })).rejects.toThrow('sample failure');
  let remaining = 0;
  let clock = 0;
  await expect(pollLiveWriterProgress({ pid: 12, handle: 'proc_writer' }, 4, sample({ running: true, pid: 12, handle: 'proc_writer' }, 4), {
    timeoutMs: 7, pollMs: 50, now: () => clock, sleep: async (ms) => { remaining = ms; clock += ms; },
  })).rejects.toThrow('did not advance');
  expect(remaining).toBeLessThanOrEqual(7);
  await expect(pollLiveWriterProgress({ pid: 12, handle: 'proc_writer' }, 4, async () => new Promise(() => {}), { timeoutMs: 5 })).rejects.toThrow('sample exceeded');
  let lateClock = 0;
  await expect(pollLiveWriterProgress({ pid: 12, handle: 'proc_writer' }, 4, async () => {
    lateClock = 10;
    return { info: { running: true, pid: 12, handle: 'proc_writer' }, acknowledged: 5 };
  }, { timeoutMs: 7, now: () => lateClock })).rejects.toThrow('did not advance');
});

test('directional write then read scripts prove exact cross-host bytes', async () => {
  const fixture = await mkdtemp(join(tmpdir(), 'platinum-juicefs-direction-'));
  const execute = async (script: string) => {
    const child = Bun.spawn(['sh', '-c', script], { stdout: 'pipe', stderr: 'pipe' });
    const [output, error, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    return { output: output.trim(), error, code };
  };
  try {
    expect((await execute(directionalWriteScript(fixture, 'a-to-b'))).output).toBe(expectedDirectionalChecksum('a-to-b'));
    expect((await execute(directionalReadScript(fixture, 'a-to-b'))).output).toBe(expectedDirectionalChecksum('a-to-b'));
    expect((await execute(directionalReadScript(fixture, 'b-to-a'))).code).not.toBe(0);
  } finally {
    await rm(fixture, { recursive: true, force: true });
  }
});
