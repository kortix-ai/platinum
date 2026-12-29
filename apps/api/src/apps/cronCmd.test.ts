// What a job's command is started with in its VM: the guest is asked over its own socket, stood in for here, and the
// script that it is sent is run for real.
import { expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

test('a command that reads its input is told at once that there is none, and what it prints and its errors are one stream', async () => {
  const root = mkdtempSync(join(tmpdir(), 'cronc-')), was = process.env.PT_VM_DATA_ROOT, sent: any[] = [];
  process.env.PT_VM_DATA_ROOT = root;
  mkdirSync(join(root, 'sbx_1'));
  const guest = createServer((s) => {
    let shook = false, got = Buffer.alloc(0);
    s.on('data', (more) => {
      if (!shook) { shook = true; s.write('OK 1024\n'); return; }
      got = Buffer.concat([got, more as Buffer]);
      if (got.length < 4 || got.length < 4 + got.readUInt32BE(0)) return;
      sent.push(JSON.parse(got.subarray(4).toString()));
      const body = Buffer.from(JSON.stringify({ ok: true, handle: 'p_1' })), n = Buffer.alloc(4);
      n.writeUInt32BE(body.length);
      s.end(Buffer.concat([n, body]));
    });
  });
  try {
    await new Promise<void>((r) => guest.listen(join(root, 'sbx_1', 'vsock.sock'), r));
    const { platform } = await import('./platform');
    expect(await platform.startCmd('sbx_1', ['node', 'clean.js'], 60_000)).toBe('p_1');
    expect([sent[0].timeout_ms, sent[0].cmd.slice(-2)]).toEqual([60_000, ['node', 'clean.js']]);
    // The guest gives a command an input that stays open. Without the part that needs the app's image.
    const p = Bun.spawn([...sent[0].cmd.slice(0, 4), '/bin/sh', '-c', 'cat; echo out; echo err >&2'], { stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' });
    const ended = await Promise.race([p.exited, Bun.sleep(2_000).then(() => 'still waits for input')]);
    p.kill();
    expect([ended, await new Response(p.stdout).text(), await new Response(p.stderr).text()]).toEqual([0, 'out\nerr\n', '']);
  } finally {
    guest.close();
    if (was === undefined) delete process.env.PT_VM_DATA_ROOT; else process.env.PT_VM_DATA_ROOT = was;
    rmSync(root, { recursive: true, force: true });
  }
});
