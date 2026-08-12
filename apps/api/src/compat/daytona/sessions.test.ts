// Daytona toolbox sessions — the persistent-shell framing.
//
// Drives the REAL /toolbox/:id/process/session* handlers against a fake guest
// that behaves like the thing they actually talk to: one long-lived shell whose
// stdout is an append-only ring read by absolute offset. That is the only way to
// test what can really break here — the marker framing that splits one shell's
// output stream into per-command output and exit codes, including a marker
// straddling two reads.
//
// mock.module is process-global in bun; CI runs this file on its own, so the
// stubs here never leak into a sibling suite.

import { describe, it, expect, mock, beforeEach } from 'bun:test';
import { CompatError } from '../core/sandboxService';
import * as sandboxService from '../core/sandboxService';
import { shellq } from '../core/execService';

mock.module('../core/auth', () => ({
  authenticateCompat: async () => ({ role: 'org', orgId: 'org_test', apiKeyId: 'key_t', userId: 'usr_t' }),
  extractCompatToken: () => 'pt_live_test',
}));
mock.module('../core/sandboxService', () => ({
  ...sandboxService,
  resolveFullId: async () => 'sbx_1',
}));
mock.module('../core/execService', () => ({
  exec: async () => ({ stdout: '', stderr: '', exitCode: 0 }),
  runCode: async () => ({ stdout: '', stderr: '', exitCode: 0 }),
  shellq,
}));
mock.module('../core/fileService', () => ({}));
mock.module('../core/dispatch', () => ({ internalRequest: async () => ({ status: 200, body: {} }) }));

// ── the fake guest ─────────────────────────────────────────────────────────
class ProcsUnsupportedError extends CompatError {
  constructor(message: string) { super(501, message, 'unsupported_feature'); }
}

type Shell = { handle: string; cmd: string[]; out: string; running: boolean };
let shells: Shell[] = [];
let unsupported = false;
let readChunk = 1 << 20;      // bytes returned per read; shrunk to split markers
let deferNext = false;        // hold the next command's marker back (async case)
let hold = false;             // ...and keep holding it until the test releases
let deferred: string | null = null;
const stdinLines: string[] = [];
const killed: string[] = [];

// The ring: an append-only stdout read by ABSOLUTE offset, exactly like the
// guest's. `readChunk` caps how much comes back per read so a test can force a
// marker to straddle two of them.
const readLogs = async (_a: any, _id: string, handle: string, opts: any = {}) => {
  const shell = shells.find((s) => s.handle === handle)!;
  // A deferred marker lands on the next read — the async / follow case, where
  // the command is still running when the caller first looks.
  if (deferred && !hold && (opts.stdoutOffset ?? 0) >= shell.out.length) { shell.out += deferred; deferred = null; }
  const from = opts.stdoutOffset ?? 0;
  const slice = shell.out.slice(from, from + readChunk);
  return {
    stdout: Buffer.from(slice, 'utf8'), stderr: Buffer.alloc(0),
    stdoutOffset: from + slice.length, stderrOffset: 0,
    stdoutDropped: 0, stderrDropped: 0,
    running: shell.running, exitCode: 0,
  };
};

// Run a command line the way the real shell would: everything before the
// framing printf is the command, and the printf's marker + `$?` terminate it.
function feed(shell: Shell, line: string) {
  stdinLines.push(line);
  // `[\s\S]*` and not `.`: a command may legally contain newlines, and the
  // whole point of the eval + single-quote framing is that they survive.
  const m = /^eval ([\s\S]*); printf '\\n(__PT_CMD_[A-Za-z0-9._-]+_\d+__)%s\\n' "\$\?"\n$/.exec(line);
  if (!m) return;
  // Undo shellq: the body is single-quoted with '\'' for embedded quotes.
  const quoted = m[1];
  const command = quoted.slice(1, -1).replace(/'\\''/g, "'");
  const marker = m[2];
  // `exit` ends the shell without ever printing a marker — the one case where a
  // command's status genuinely cannot be reported.
  if (command === 'exit') { shell.running = false; return; }
  const code = command.includes('fail') ? 3 : 0;
  const output = command.startsWith('echo ') ? `${command.slice(5)}\n` : (command === 'quiet' ? '' : `ran:${command}\n`);
  shell.out += output;
  if (deferNext) { deferred = `\n${marker}${code}\n`; deferNext = false; return; }
  shell.out += `\n${marker}${code}\n`;
}

mock.module('../core/processService', () => ({
  ProcsUnsupportedError,
  startProcess: async (_a: any, _id: string, spec: any) => {
    if (unsupported) throw new ProcsUnsupportedError('agent too old');
    const shell: Shell = { handle: `p_${(shells.length + 1).toString(16).padStart(8, '0')}`, cmd: spec.cmd, out: '', running: true };
    shells.push(shell);
    return { handle: shell.handle, pid: 100 + shells.length, pty: false };
  },
  listProcesses: async () => {
    if (unsupported) throw new ProcsUnsupportedError('agent too old');
    return shells.map((s, i) => ({
      handle: s.handle, pid: 100 + i + 1, cmd: s.cmd, startedAt: 0, running: s.running,
      exitCode: 0, exitedAt: 0, pty: false, timedOut: false, stdoutLen: s.out.length, stderrLen: 0,
    }));
  },
  writeProcessStdin: async (_a: any, _id: string, handle: string, data: Uint8Array) => {
    const shell = shells.find((s) => s.handle === handle);
    if (!shell) throw new CompatError(404, 'no such process', 'process_not_found');
    feed(shell, Buffer.from(data).toString('utf8'));
    return { written: data.length, closed: false };
  },
  // The drain loop reads through the pre-resolved variant (one fewer DB round
  // trip per poll); both names point at the same fake ring.
  readProcessLogs: (...args: any[]) => (readLogs as any)(...args),
  readProcessLogsResolved: (...args: any[]) => (readLogs as any)(...args),
  killProcess: async (_a: any, _id: string, handle: string) => {
    killed.push(handle);
    const shell = shells.find((s) => s.handle === handle);
    if (shell) shell.running = false;
  },
  findByPid: async () => { throw new CompatError(404, 'not used here', 'not_found'); },
  signalProcess: async () => {},
  resizeProcess: async () => {},
  tailProcess: async function* () {},
}));

const { daytonaToolboxRoute } = await import('./toolbox');

const call = (method: string, path: string, body?: unknown) =>
  daytonaToolboxRoute.request(path, {
    method,
    ...(body === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
  });
const createSession = (id = 'sess1') => call('POST', '/sbx_1/process/session', { sessionId: id });
const execIn = (body: unknown, id = 'sess1') => call('POST', `/sbx_1/process/session/${id}/exec`, body);

beforeEach(() => {
  shells = [];
  unsupported = false;
  readChunk = 1 << 20;
  deferNext = false;
  hold = false;
  deferred = null;
  stdinLines.length = 0;
  killed.length = 0;
});

describe('daytona session lifecycle', () => {
  it('creates a session as ONE shell whose id is recoverable from its argv', async () => {
    const res = await createSession();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ sessionId: 'sess1' });
    // The id is embedded in the argv so another CP instance can re-discover the
    // session from proc_list alone, and stderr is merged into stdout so the
    // vendor's single `output` field carries both.
    expect(shells[0].cmd[2]).toContain('# pt-session:sess1');
    expect(shells[0].cmd[2]).toContain('exec 2>&1');
  });

  it('refuses a duplicate id instead of orphaning the first shell', async () => {
    await createSession();
    const res = await createSession();
    expect(res.status).toBe(409);
    expect(shells.length).toBe(1);
  });

  it('rejects an id that could escape the shell text it is embedded in', async () => {
    const res = await call('POST', '/sbx_1/process/session', { sessionId: 'a\nrm -rf /' });
    expect(res.status).toBe(400);
    expect(shells.length).toBe(0);
  });

  it('lists live sessions from the guest, not from local memory', async () => {
    await createSession('alpha');
    await createSession('beta');
    const body: any = await (await call('GET', '/sbx_1/process/session')).json();
    expect(body.map((s: any) => s.sessionId).sort()).toEqual(['alpha', 'beta']);
  });

  it('deletes the session by killing its shell', async () => {
    await createSession();
    expect((await call('DELETE', '/sbx_1/process/session/sess1')).status).toBe(200);
    expect(killed).toEqual(['p_00000001']);
    expect((await call('GET', '/sbx_1/process/session/sess1')).status).toBe(404);
  });

  it('an unknown session is a 404', async () => {
    expect((await call('GET', '/sbx_1/process/session/nope')).status).toBe(404);
    expect((await execIn({ command: 'ls' }, 'nope')).status).toBe(404);
  });
});

describe('daytona session exec', () => {
  beforeEach(async () => { await createSession(); });

  it('runs a command in the session shell and returns its output and exit code', async () => {
    const res = await execIn({ command: 'echo hello' });
    expect(res.status).toBe(200);
    const body: any = await res.json();
    expect(body).toEqual({ cmdId: 'cmd_1', output: 'hello\n', exitCode: 0 });
    // The command reaches the shell through eval + single quoting, so nothing
    // in it can terminate the input line early and swallow the marker.
    expect(stdinLines[0]).toStartWith("eval 'echo hello'; printf ");
  });

  it('every command in a session goes to the SAME shell — that is the point', async () => {
    await execIn({ command: 'cd /app' });
    await execIn({ command: 'echo second' });
    expect(shells.length).toBe(1);
    expect(stdinLines.length).toBe(2);
  });

  it('carries a non-zero exit code back', async () => {
    const body: any = await (await execIn({ command: 'do-fail' })).json();
    expect(body.exitCode).toBe(3);
  });

  it('a command full of quotes and newlines survives intact', async () => {
    const command = "printf 'it'\\''s %s\\n' \"multi\nline\"";
    const body: any = await (await execIn({ command })).json();
    // The fake echoes the command it decoded, which proves the round trip.
    expect(body.output).toBe(`ran:${command}\n`);
    expect(body.exitCode).toBe(0);
  });

  it('output with no trailing newline keeps its exact bytes', async () => {
    const body: any = await (await execIn({ command: 'quiet' })).json();
    expect(body.output).toBe('');
  });

  it('resolves the marker even when it straddles two reads', async () => {
    // 3 bytes per read: the marker cannot arrive whole, which is exactly the
    // case that used to attribute half of it to the command's output and then
    // never complete the command.
    readChunk = 3;
    const body: any = await (await execIn({ command: 'echo split' })).json();
    expect(body.output).toBe('split\n');
    expect(body.exitCode).toBe(0);
  });

  it('a command that ends the shell is a typed 409, not a timeout blamed on the command', async () => {
    const res = await execIn({ command: 'exit' });
    expect(res.status).toBe(409);
    const body: any = await res.json();
    expect(body.code).toBe('session_shell_exited');
  });

  it('an empty command is refused before anything is written to the shell', async () => {
    const res = await execIn({ command: '' });
    expect(res.status).toBe(400);
    expect(stdinLines.length).toBe(0);
  });
});

describe('daytona session async exec', () => {
  beforeEach(async () => { await createSession(); });

  it('runAsync returns the id immediately, and the status arrives on a later poll', async () => {
    deferNext = true;
    hold = true;
    const body: any = await (await execIn({ command: 'echo later', runAsync: true })).json();
    expect(body).toEqual({ cmdId: 'cmd_1' });

    // Still running: the exit code is OMITTED rather than reported as 0, which a
    // client would read as "finished, successfully".
    const pending: any = await (await call('GET', '/sbx_1/process/session/sess1/command/cmd_1')).json();
    expect(pending).toEqual({ id: 'cmd_1', command: 'echo later' });

    hold = false;
    const done: any = await (await call('GET', '/sbx_1/process/session/sess1/command/cmd_1')).json();
    expect(done.exitCode).toBe(0);
  });

  it('the older `async` spelling of the flag is honoured too', async () => {
    const body: any = await (await execIn({ command: 'echo x', async: true })).json();
    expect(body).toEqual({ cmdId: 'cmd_1' });
  });

  it('logs come back as plain text carrying no framing marker', async () => {
    await execIn({ command: 'echo logged' });
    const res = await call('GET', '/sbx_1/process/session/sess1/command/cmd_1/logs');
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/plain');
    const text = await res.text();
    expect(text).toBe('logged\n');
    expect(text).not.toContain('__PT_CMD_');
  });

  it('follow streams to the end of the command and nothing more', async () => {
    deferNext = true;
    await execIn({ command: 'echo followed', runAsync: true });
    const res = await call('GET', '/sbx_1/process/session/sess1/command/cmd_1/logs?follow=true');
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('followed\n');
  });

  it('an unknown command id is a 404', async () => {
    expect((await call('GET', '/sbx_1/process/session/sess1/command/cmd_99')).status).toBe(404);
    expect((await call('GET', '/sbx_1/process/session/sess1/command/cmd_99/logs')).status).toBe(404);
  });
});

describe('daytona sessions on an agent without managed processes', () => {
  it('answer 501 with a rebuild-the-template message, never a 500', async () => {
    unsupported = true;
    for (const res of [
      await createSession(),
      await call('GET', '/sbx_1/process/session'),
      await call('GET', '/sbx_1/process/session/sess1'),
      await execIn({ command: 'ls' }),
    ]) {
      expect(res.status).toBe(501);
      expect((await res.json() as any).message).toContain('managed processes');
    }
  });
});
