import { expect, test } from 'bun:test';
import { Platinum } from '@platinum-dev/sdk';
import { PlatinumSandbox } from '../src/index.js';

test.skipIf(!process.env.PLATINUM_DEV_API_KEY)('Deep Agents backend on Development', async () => {
  const options = { apiUrl: process.env.GIGA_API ?? 'https://api-dev.platinum.dev', token: process.env.PLATINUM_DEV_API_KEY };
  const sandbox = await PlatinumSandbox.create({ ...options, name: `pdev-deepagents-${Date.now()}`, cpu: 1, ramMb: 512, template: process.env.GIGA_TEMPLATE ?? 'pt-base', env: { DEEPAGENTS_TEST: 'platinum' } });
  console.log(`CREATED ${sandbox.id}`);
  const report: Record<string, unknown> = { id: sandbox.id };
  try {
    report.execute = await sandbox.execute('printf "$DEEPAGENTS_TEST"; printf error >&2; exit 7');
    expect(report.execute).toEqual({ output: 'platinumerror', exitCode: 7, truncated: false });
    const bytes = new Uint8Array([0, 255, 10, 42]);
    expect(await sandbox.uploadFiles([['/tmp/deepagents/nested/binary', bytes]])).toEqual([{ path: '/tmp/deepagents/nested/binary', error: null }]);
    const download = await sandbox.downloadFiles(['/tmp/deepagents/nested/binary', '/tmp/deepagents/missing']);
    expect(download[0]!.content).toEqual(bytes); expect(download[1]!.error).toBe('file_not_found');
    report.transfer = { binaryBytes: download[0]!.content!.length, missing: download[1]!.error };
    const write = await sandbox.write('/tmp/deepagents/tool.txt', 'alpha\nbeta\n');
    expect(write.error).toBeUndefined();
    const read = await sandbox.read('/tmp/deepagents/tool.txt');
    expect(JSON.stringify(read)).toContain('alpha');
    expect(JSON.stringify(await sandbox.ls('/tmp/deepagents'))).toContain('tool.txt');
    const connected = await PlatinumSandbox.connect(sandbox.id, options);
    expect((await connected.execute('cat /tmp/deepagents/tool.txt')).output).toBe('alpha\nbeta\n');
    report.fileTools = { write, read, connected: connected.id };
  } finally {
    await sandbox.close();
    const state = await new Platinum(options).sandboxes.get(sandbox.id).then(s => s.state, (e: { status?: number }) => e.status === 404 ? 'not_found' : 'error');
    expect(['deleted', 'not_found']).toContain(state);
    report.cleanup = state;
    console.log('LIVE REPORT', JSON.stringify(report));
  }
}, 240_000);
