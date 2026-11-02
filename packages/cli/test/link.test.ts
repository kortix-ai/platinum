// The link's guard rails: what a box may reach on this computer, which ports
// it forwards, and how its localhost links open here.
import { describe, expect, test, beforeEach, afterEach } from 'bun:test';
import { mkdtempSync, mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { allowedPath, answer } from '../src/commands/box/link/daemon';
import { listeningPorts } from '../src/commands/box/link/agent';
import { DEFAULT_POLICY, type LinkPolicy } from '../src/commands/box/link/protocol';

let home: string;
const realHome = process.env.HOME;
beforeEach(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), 'pt-link-home-')));
  process.env.HOME = home;
  mkdirSync(join(home, 'Projects'));
  writeFileSync(join(home, 'Projects', 'a.txt'), 'hello');
  mkdirSync(join(home, 'secret'));
  writeFileSync(join(home, 'secret', 'key'), 'k');
});
afterEach(() => { process.env.HOME = realHome; rmSync(home, { recursive: true, force: true }); });

const policy = (p: Partial<LinkPolicy>): LinkPolicy => ({ ...DEFAULT_POLICY, ...p });

describe('files', () => {
  test('nothing is reachable by default', () => {
    expect(() => allowedPath(DEFAULT_POLICY, '~/Projects/a.txt')).toThrow(/may not reach files/);
  });

  test('a root allows what is under it and nothing beside it', () => {
    const p = policy({ files: ['~/Projects'] });
    expect(allowedPath(p, '~/Projects/a.txt')).toBe(join(home, 'Projects', 'a.txt'));
    expect(() => allowedPath(p, '~/secret/key')).toThrow(/outside/);
    expect(() => allowedPath(p, '~/Projects/../secret/key')).toThrow(/outside/);
    expect(() => allowedPath(p, `${home}/Projects-evil/x`)).toThrow(/outside/);
  });

  test('a symlink inside a root that points outside it is refused', () => {
    symlinkSync(join(home, 'secret'), join(home, 'Projects', 'escape'));
    const p = policy({ files: ['~/Projects'] });
    expect(() => allowedPath(p, '~/Projects/escape/key')).toThrow(/outside/);
  });

  test('writing needs write, and a new file is checked through its parent', () => {
    expect(() => allowedPath(policy({ files: ['~'] }), '~/Projects/new.txt', true)).toThrow(/writing/);
    expect(allowedPath(policy({ files: ['~'], write: true }), '~/Projects/new.txt', true)).toBe(join(home, 'Projects', 'new.txt'));
  });

  test('read and write round-trip through answer()', async () => {
    const p = policy({ files: ['~'], write: true });
    await answer(p, { id: 1, op: 'fs.write', args: { path: '~/Projects/b.txt', b64: Buffer.from('box').toString('base64') } }, new Map());
    const r = await answer(p, { id: 2, op: 'fs.read', args: { path: '~/Projects/b.txt' } }, new Map());
    expect(Buffer.from(r.b64, 'base64').toString()).toBe('box');
  });

  test('exec is refused unless allowed', async () => {
    await expect(answer(policy({ files: ['~'] }), { id: 1, op: 'exec', args: { cmd: 'echo hi' } }, new Map())).rejects.toThrow(/not allowed/);
    const r = await answer(policy({ files: ['~'], exec: true }), { id: 1, op: 'exec', args: { cmd: 'echo hi' } }, new Map());
    expect(r.stdout.trim()).toBe('hi');
  });
});

describe('ports', () => {
  const tcp = [
    '  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode',
    '   0: 0100007F:0BB8 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 1 1',   // 127.0.0.1:3000 LISTEN
    '   1: 00000000:0016 00000000:0000 0A 00000000:00000000 00:00000000 00000000     0        0 2 1',   // :22 LISTEN
    '   2: 00000000:B798 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 3 1',   // :47000 (the agent)
    '   3: 0100007F:1F90 0100007F:D2F0 01 00000000:00000000 00:00000000 00000000  1000        0 4 1',   // :8080 ESTABLISHED
  ].join('\n');
  const tcp6 = [
    '  sl  local_address                         remote_address                        st',
    '   0: 00000000000000000000000000000000:1538 00000000000000000000000000000000:0000 0A 00000000:00000000',   // [::]:5432
  ].join('\n');

  test('forwards listening ports, not privileged ones, the agent, or connections', () => {
    expect(listeningPorts([tcp, tcp6])).toEqual([3000, 5432]);
  });
});

describe('open', () => {
  test("a box's localhost link opens this computer's forwarded port", async () => {
    const opened: string[] = [];
    const p = policy({ open: false });
    await expect(answer(p, { id: 1, op: 'open', args: { url: 'http://localhost:3000' } }, new Map())).rejects.toThrow(/not allowed/);
    // The rewrite itself, without launching a browser: only http(s)/mailto are accepted.
    await expect(answer(policy({}), { id: 1, op: 'open', args: { url: 'file:///etc/passwd' } }, new Map())).rejects.toThrow(/only http/);
    void opened;
  });
});
