// envd process.Process RPCs — wire framing + managed-process semantics.
//
// Drives the REAL handleEnvdRequest with the neutral processService mocked (no
// DB, no vsock, no guest), so what is under test is exactly what breaks a
// vendor client silently: the Connect envelope, the event ORDER inside a
// stream, which oneof case each payload lands on, and the degradation path for
// a guest whose agent has no proc_* verbs.
//
// mock.module is process-global in bun; CI runs this file on its own, so the
// stubs here never leak into a sibling suite.

import { describe, it, expect, mock, beforeEach } from 'bun:test';
// Real class — envd's error funnel does `instanceof CompatError`, and the fake
// processService below throws real ones.
import { CompatError } from '../core/sandboxService';
import * as sandboxService from '../core/sandboxService';

mock.module('../core/sandboxService', () => ({
  ...sandboxService,
  getSandbox: async () => ({ id: 'abc', fullId: 'sbx_abc', state: 'running' }),
}));
mock.module('../../orgTombstone', () => ({ isOrgTombstoned: async () => false }));
mock.module('../../orgSuspension', () => ({ getOrgSuspension: async () => null }));
mock.module('./accessToken', () => ({
  verifyEnvdAccessToken: () => ({ role: 'org', orgId: 'org_t', apiKeyId: 'key_t' }),
  mintEnvdAccessToken: () => 'tok',
}));
mock.module('./revalidate', () => ({ revalidateEnvdAuth: async () => true }));
mock.module('../core/fileService', () => ({}));

const execCalls: any[] = [];
let execResult = { stdout: '', stderr: '', exitCode: 0, error: undefined as string | undefined };
mock.module('../core/execService', () => ({
  exec: async (_a: any, id: string, cmd: any, opts: any) => { execCalls.push({ id, cmd, opts }); return execResult; },
  shellq: (s: string) => "'" + s.replace(/'/g, "'\\''") + "'",
}));

// ── the fake guest registry ────────────────────────────────────────────────
// Same shapes core/processService really returns, driven by a script per test.
class ProcsUnsupportedError extends CompatError {
  constructor(message: string) { super(501, message, 'unsupported_feature'); }
}
type Proc = { handle: string; pid: number; cmd: string[]; pty: boolean; running: boolean };

let registry: Proc[] = [];
let startFails: 'unsupported' | null = null;
let tailScript: any[] = [];
// An endless output stream, for the one property that cannot be checked with a
// scripted list: that a client hang-up actually stops the poll behind it.
let tailEndless = false;
let tailYields = 0;
const calls: any[] = [];

const asProc = (p: Proc) => ({
  ...p, startedAt: 0, exitCode: 0, exitedAt: 0, timedOut: false, stdoutLen: 0, stderrLen: 0,
});

mock.module('../core/processService', () => ({
  ProcsUnsupportedError,
  startProcess: async (_a: any, id: string, spec: any) => {
    calls.push({ op: 'start', id, spec });
    if (startFails === 'unsupported') throw new ProcsUnsupportedError('agent too old');
    const proc = { handle: 'p_deadbeef01', pid: 4242, cmd: Array.isArray(spec.cmd) ? spec.cmd : ['sh', '-c', spec.cmd], pty: spec.pty === true, running: true };
    registry.push(proc);
    return { handle: proc.handle, pid: proc.pid, pty: proc.pty };
  },
  listProcesses: async (_a: any, _id: string) => {
    calls.push({ op: 'list' });
    if (startFails === 'unsupported') throw new ProcsUnsupportedError('agent too old');
    return registry.map(asProc);
  },
  findByPid: async (_a: any, _id: string, pid: number) => {
    calls.push({ op: 'findByPid', pid });
    const found = registry.find((p) => p.pid === pid);
    if (!found) throw new CompatError(404, `no process with pid ${pid} in this sandbox`, 'process_not_found');
    return asProc(found);
  },
  writeProcessStdin: async (_a: any, _id: string, handle: string, data: Uint8Array, close = false) => {
    calls.push({ op: 'stdin', handle, data: Buffer.from(data).toString('utf8'), close });
    if (startFails === 'unsupported') throw new ProcsUnsupportedError('agent too old');
    return { written: data.length, closed: close };
  },
  signalProcess: async (_a: any, _id: string, handle: string, signal: number, group?: boolean) => {
    calls.push({ op: 'signal', handle, signal, group });
    if (startFails === 'unsupported') throw new ProcsUnsupportedError('agent too old');
  },
  resizeProcess: async (_a: any, _id: string, handle: string, cols: number, rows: number) => {
    calls.push({ op: 'resize', handle, cols, rows });
  },
  killProcess: async () => {},
  readProcessLogs: async () => ({ stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), stdoutOffset: 0, stderrOffset: 0, stdoutDropped: 0, stderrDropped: 0, running: false, exitCode: 0 }),
  tailProcess: async function* (_a: any, _id: string, handle: string) {
    calls.push({ op: 'tail', handle });
    if (tailEndless) {
      for (;;) {
        tailYields++;
        yield { type: 'stdout', data: Buffer.from('x'), offset: tailYields, dropped: 0 };
      }
    }
    for (const ev of tailScript) yield ev;
  },
}));

const { handleEnvdRequest } = await import('./envd');

// ── Connect framing helpers ────────────────────────────────────────────────
const enc = new TextEncoder();
function frameOf(json: unknown): Uint8Array {
  const payload = enc.encode(JSON.stringify(json));
  const out = new Uint8Array(payload.length + 5);
  new DataView(out.buffer).setUint32(1, payload.length);
  out.set(payload, 5);
  return out;
}
function readFrames(bytes: Uint8Array): Array<{ flags: number; body: any }> {
  const out: Array<{ flags: number; body: any }> = [];
  for (let i = 0; i < bytes.length;) {
    const flags = bytes[i];
    const length = new DataView(bytes.buffer, bytes.byteOffset + i + 1, 4).getUint32(0);
    out.push({ flags, body: JSON.parse(new TextDecoder().decode(bytes.subarray(i + 5, i + 5 + length))) });
    i += 5 + length;
  }
  return out;
}
const b64 = (s: string) => Buffer.from(s, 'utf8').toString('base64');

// Streaming RPCs carry `application/connect+json` and an enveloped request;
// unary ones carry plain `application/json` with a bare message. Both shapes
// are exercised, because a vendor client uses both.
function streamRpc(method: string, body: unknown, query = '', headers: Record<string, string> = {}) {
  return new Request(`https://49983-abc.e2b.example.dev/process.Process/${method}${query}`, {
    method: 'POST',
    headers: { 'content-type': 'application/connect+json', 'x-access-token': 'tok', ...headers },
    body: frameOf(body),
  });
}
function unaryRpc(method: string, body: unknown) {
  return new Request(`https://49983-abc.e2b.example.dev/process.Process/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-access-token': 'tok' },
    body: JSON.stringify(body),
  });
}
async function framesOf(res: Response) {
  return readFrames(new Uint8Array(await res.arrayBuffer()));
}

beforeEach(() => {
  registry = [];
  startFails = null;
  tailScript = [];
  tailEndless = false;
  tailYields = 0;
  calls.length = 0;
  execCalls.length = 0;
  execResult = { stdout: '', stderr: '', exitCode: 0, error: undefined };
});

describe('process.Process/Start', () => {
  it('reports the REAL pid and streams output as it arrives', async () => {
    tailScript = [
      { type: 'stdout', data: Buffer.from('hello\n'), offset: 6, dropped: 0 },
      { type: 'stderr', data: Buffer.from('warn\n'), offset: 5, dropped: 0 },
      { type: 'exit', exitCode: 0, stdoutOffset: 6, stderrOffset: 5 },
    ];
    const res = await handleEnvdRequest(streamRpc('Start', {
      process: { cmd: '/bin/bash', args: ['-l', '-c', 'echo hello'], envs: { FOO: 'bar' }, cwd: '/w' },
    }, '', { 'connect-timeout-ms': '60000' }), 'abc');
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('application/connect+json');

    const frames = await framesOf(res);
    // start → stdout → stderr → end → end-of-stream. Order is the contract.
    expect(frames.map((f) => Object.keys(f.body.event ?? {})[0] ?? 'eos'))
      .toEqual(['start', 'data', 'data', 'end', 'eos']);
    expect(frames[0].body.event.start.pid).toBe(4242);   // not the old hardcoded 1
    expect(frames[1].body.event.data.stdout).toBe(b64('hello\n'));
    expect(frames[2].body.event.data.stderr).toBe(b64('warn\n'));
    expect(frames[3].body.event.end).toMatchObject({ exited: true, status: 'exited' });
    expect(frames[4].flags).toBe(2);
    expect(frames[4].body).toEqual({});

    // The bash wrapper is unwrapped (busybox rootfs has no bash), env and cwd
    // are forwarded, and the SDK's Connect deadline becomes an in-guest process
    // deadline. It remains armed even if the Start response is disconnected.
    const start = calls.find((c) => c.op === 'start');
    expect(start.spec.cmd).toBe('echo hello');
    expect(start.spec.env).toEqual({ FOO: 'bar' });
    expect(start.spec.cwd).toBe('/w');
    expect(start.spec.timeoutMs).toBe(60_000);
  });

  it('an omitted Connect deadline retains the legacy 300 s safety limit', async () => {
    tailScript = [{ type: 'exit', exitCode: 0, stdoutOffset: 0, stderrOffset: 0 }];
    await framesOf(await handleEnvdRequest(streamRpc('Start', { process: { cmd: 'sleep', args: ['9'] } }), 'abc'));
    expect(calls.find((c) => c.op === 'start').spec.timeoutMs).toBe(300_000);
  });

  it('an explicit zero Connect deadline keeps intentional background servers unbounded', async () => {
    tailScript = [{ type: 'exit', exitCode: 0, stdoutOffset: 0, stderrOffset: 0 }];
    await framesOf(await handleEnvdRequest(streamRpc('Start', { process: { cmd: 'sleep', args: ['9'] } }, '', {
      'connect-timeout-ms': '0',
    }), 'abc'));
    expect(calls.find((c) => c.op === 'start').spec.timeoutMs).toBe(0);
  });

  it('rejects a malformed Connect deadline before starting anything', async () => {
    const res = await handleEnvdRequest(streamRpc('Start', { process: { cmd: 'true', args: [] } }, '', {
      'connect-timeout-ms': 'forever',
    }), 'abc');
    expect(res.status).toBe(400);
    expect(calls.some((c) => c.op === 'start')).toBe(false);
  });

  it('a non-zero exit is reported as failed, with the code', async () => {
    tailScript = [{ type: 'exit', exitCode: 127, stdoutOffset: 0, stderrOffset: 0 }];
    const frames = await framesOf(await handleEnvdRequest(streamRpc('Start', { process: { cmd: 'nope', args: [] } }), 'abc'));
    expect(frames[1].body.event.end).toMatchObject({ exitCode: 127, exited: true, status: 'failed' });
  });

  it('PTY output is framed as pty, and the size is forwarded', async () => {
    tailScript = [
      { type: 'stdout', data: Buffer.from('$ '), offset: 2, dropped: 0 },
      { type: 'exit', exitCode: 0, stdoutOffset: 2, stderrOffset: 0 },
    ];
    const frames = await framesOf(await handleEnvdRequest(streamRpc('Start', {
      process: { cmd: 'sh', args: [] },
      pty: { size: { cols: 120, rows: 40 } },
    }), 'abc'));
    expect(frames[1].body.event.data.pty).toBe(b64('$ '));
    expect(frames[1].body.event.data.stdout).toBeUndefined();
    const start = calls.find((c) => c.op === 'start');
    expect(start.spec).toMatchObject({ pty: true, cols: 120, rows: 40 });
  });

  it('keepalives ride the stream instead of an out-of-band comment', async () => {
    tailScript = [{ type: 'keepalive' }, { type: 'exit', exitCode: 0, stdoutOffset: 0, stderrOffset: 0 }];
    const frames = await framesOf(await handleEnvdRequest(streamRpc('Start', { process: { cmd: 'sleep', args: ['9'] } }), 'abc'));
    expect(Object.keys(frames[1].body.event)[0]).toBe('keepalive');
  });

  it('a guest error after the headers went out arrives in the end-of-stream frame', async () => {
    tailScript = [{ type: 'error', message: 'guest went away' }];
    const res = await handleEnvdRequest(streamRpc('Start', { process: { cmd: 'x', args: [] } }), 'abc');
    expect(res.status).toBe(200);   // spent the moment the stream opened
    const frames = await framesOf(res);
    const last = frames[frames.length - 1];
    expect(last.flags).toBe(2);
    expect(last.body.error).toMatchObject({ code: 'internal' });
    expect(last.body.error.message).toContain('guest went away');
  });

  it('?wait=1 buffers the identical frames for a caller that cannot stream', async () => {
    tailScript = [
      { type: 'stdout', data: Buffer.from('hi'), offset: 2, dropped: 0 },
      { type: 'exit', exitCode: 0, stdoutOffset: 2, stderrOffset: 0 },
    ];
    const buffered = await framesOf(await handleEnvdRequest(streamRpc('Start', { process: { cmd: 'x', args: [] } }, '?wait=1'), 'abc'));
    registry = [];
    tailScript = [
      { type: 'stdout', data: Buffer.from('hi'), offset: 2, dropped: 0 },
      { type: 'exit', exitCode: 0, stdoutOffset: 2, stderrOffset: 0 },
    ];
    const streamed = await framesOf(await handleEnvdRequest(streamRpc('Start', { process: { cmd: 'x', args: [] } }), 'abc'));
    expect(buffered).toEqual(streamed);
  });

  it('?wait=1 refuses output above the control-plane buffer cap', async () => {
    const chunk = Buffer.alloc(64 * 1024, 0x78);
    // Framing/base64 makes these 17 chunks exceed the 1 MiB cap. The command keeps running and
    // remains reconnectable; only this unsafe buffered representation fails.
    tailScript = Array.from({ length: 17 }, (_, i) => ({
      type: 'stdout', data: chunk, offset: (i + 1) * chunk.length, dropped: 0,
    }));
    const res = await handleEnvdRequest(streamRpc('Start', { process: { cmd: 'yes', args: [] } }, '?wait=1'), 'abc');
    expect(res.status).toBe(413);
    expect((await res.json() as any).message).toContain('remove ?wait=1');
  });

  it('a client hang-up stops the poll behind the stream', async () => {
    tailEndless = true;
    const res = await handleEnvdRequest(streamRpc('Start', { process: { cmd: 'yes', args: [] } }), 'abc');
    const reader = res.body!.getReader();
    await reader.read();          // start
    await reader.read();          // one data frame
    await reader.cancel();
    const atCancel = tailYields;
    await new Promise((r) => setTimeout(r, 50));
    // Nothing pulled after the cancel: a leaked loop here would be one guest RPC
    // per interval for the entire life of the process.
    expect(tailYields).toBe(atCancel);
  });

  it('a missing command is a 400, not a started process', async () => {
    const res = await handleEnvdRequest(streamRpc('Start', { process: { args: [] } }), 'abc');
    expect(res.status).toBe(400);
    expect(calls.some((c) => c.op === 'start')).toBe(false);
  });

  it('an agent with no proc_* verbs degrades to the old run-to-completion path', async () => {
    startFails = 'unsupported';
    execResult = { stdout: 'legacy\n', stderr: '', exitCode: 0, error: undefined };
    const res = await handleEnvdRequest(streamRpc('Start', {
      process: { cmd: '/bin/bash', args: ['-l', '-c', 'echo legacy'], envs: {}, cwd: '/' },
    }), 'abc');
    expect(res.status).toBe(200);
    const frames = await framesOf(res);
    expect(frames.map((f) => Object.keys(f.body.event ?? {})[0] ?? 'eos')).toEqual(['start', 'data', 'end', 'eos']);
    expect(frames[0].body.event.start.pid).toBe(1);
    expect(frames[1].body.event.data.stdout).toBe(b64('legacy\n'));
    expect(execCalls.length).toBe(1);
  });
});

describe('process.Process/List', () => {
  it('reports running processes with cmd and args split apart', async () => {
    registry = [
      { handle: 'p_a', pid: 10, cmd: ['python3', '-m', 'http.server'], pty: false, running: true },
      { handle: 'p_b', pid: 11, cmd: ['sh', '-c', 'done'], pty: false, running: false },
    ];
    const res = await handleEnvdRequest(unaryRpc('List', {}), 'abc');
    expect(res.status).toBe(200);
    const body: any = await res.json();
    // Exited-but-retained records are NOT vendor processes: the shape has no way
    // to say "finished", so listing one shows a client something it cannot use.
    expect(body.processes.length).toBe(1);
    expect(body.processes[0]).toMatchObject({ pid: 10, config: { cmd: 'python3', args: ['-m', 'http.server'] } });
  });

  it('an empty request body is a legal List, not a 500', async () => {
    registry = [{ handle: 'p_a', pid: 10, cmd: ['sh'], pty: false, running: true }];
    const res = await handleEnvdRequest(new Request('https://49983-abc.e2b.example.dev/process.Process/List', {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-access-token': 'tok' },
    }), 'abc');
    expect(res.status).toBe(200);
    expect((await res.json() as any).processes.length).toBe(1);
  });

  it('an old agent has no registry, which is an empty list and not a 501', async () => {
    startFails = 'unsupported';
    const res = await handleEnvdRequest(unaryRpc('List', {}), 'abc');
    expect(res.status).toBe(200);
    expect((await res.json() as any).processes ?? []).toEqual([]);
  });
});

describe('process.Process/Connect', () => {
  it('reattaches by pid and replays the buffered output', async () => {
    registry = [{ handle: 'p_a', pid: 77, cmd: ['sleep', '99'], pty: false, running: true }];
    tailScript = [
      { type: 'stdout', data: Buffer.from('tail\n'), offset: 5, dropped: 0 },
      { type: 'exit', exitCode: 0, stdoutOffset: 5, stderrOffset: 0 },
    ];
    const frames = await framesOf(await handleEnvdRequest(streamRpc('Connect', { process: { pid: 77 } }), 'abc'));
    expect(frames[0].body.event.start.pid).toBe(77);
    expect(frames[1].body.event.data.stdout).toBe(b64('tail\n'));
    expect(calls.find((c) => c.op === 'tail').handle).toBe('p_a');
  });

  it('an unknown pid is a 404 before the stream opens', async () => {
    const res = await handleEnvdRequest(streamRpc('Connect', { process: { pid: 999 } }), 'abc');
    expect(res.status).toBe(404);
    expect(calls.some((c) => c.op === 'tail')).toBe(false);
  });

  it('no selector at all is a 400', async () => {
    const res = await handleEnvdRequest(streamRpc('Connect', {}), 'abc');
    expect(res.status).toBe(400);
  });
});

describe('process.Process input, signals and resize', () => {
  beforeEach(() => { registry = [{ handle: 'p_a', pid: 77, cmd: ['sh'], pty: false, running: true }]; });

  it('SendInput writes the bytes to stdin', async () => {
    const res = await handleEnvdRequest(unaryRpc('SendInput', { process: { pid: 77 }, input: { stdin: b64('yes\n') } }), 'abc');
    expect(res.status).toBe(200);
    expect(calls.find((c) => c.op === 'stdin')).toMatchObject({ handle: 'p_a', data: 'yes\n', close: false });
  });

  it('SendInput with no input payload is a 400', async () => {
    const res = await handleEnvdRequest(unaryRpc('SendInput', { process: { pid: 77 } }), 'abc');
    expect(res.status).toBe(400);
    expect(calls.some((c) => c.op === 'stdin')).toBe(false);
  });

  it('StreamInput writes every data frame in order, once', async () => {
    const body = [
      frameOf({ start: { process: { pid: 77 } } }),
      frameOf({ data: { input: { stdin: b64('a') } } }),
      frameOf({ keepalive: {} }),
      frameOf({ data: { input: { pty: b64('b') } } }),
    ];
    const merged = Buffer.concat(body.map((f) => Buffer.from(f)));
    const res = await handleEnvdRequest(new Request('https://49983-abc.e2b.example.dev/process.Process/StreamInput', {
      method: 'POST',
      headers: { 'content-type': 'application/connect+json', 'x-access-token': 'tok' },
      body: merged,
    }), 'abc');
    expect(res.status).toBe(200);
    expect(calls.filter((c) => c.op === 'stdin').map((c) => c.data)).toEqual(['a', 'b']);
    // Client-streaming answers are framed, end frame included.
    const frames = await framesOf(res);
    expect(frames.length).toBe(2);
    expect(frames[1].flags).toBe(2);
  });

  it('StreamInput data before its start event is a 400', async () => {
    const res = await handleEnvdRequest(new Request('https://49983-abc.e2b.example.dev/process.Process/StreamInput', {
      method: 'POST',
      headers: { 'content-type': 'application/connect+json', 'x-access-token': 'tok' },
      body: Buffer.from(frameOf({ data: { input: { stdin: b64('a') } } })),
    }), 'abc');
    expect(res.status).toBe(400);
    expect(calls.some((c) => c.op === 'stdin')).toBe(false);
  });

  it('SendSignal maps the vendor enum onto the numbers the guest takes', async () => {
    expect((await handleEnvdRequest(unaryRpc('SendSignal', { process: { pid: 77 }, signal: 'SIGNAL_SIGKILL' }), 'abc')).status).toBe(200);
    expect((await handleEnvdRequest(unaryRpc('SendSignal', { process: { pid: 77 }, signal: 'SIGNAL_SIGTERM' }), 'abc')).status).toBe(200);
    expect(calls.filter((c) => c.op === 'signal').map((c) => c.signal)).toEqual([9, 15]);
    // group is NOT sent: the guest defaults it to the whole process group, which
    // is what actually stops a shell that spawned children.
    expect(calls.find((c) => c.op === 'signal').group).toBeUndefined();
  });

  it('an unspecified signal is refused rather than guessed at', async () => {
    const res = await handleEnvdRequest(unaryRpc('SendSignal', { process: { pid: 77 } }), 'abc');
    expect(res.status).toBe(400);
    expect(calls.some((c) => c.op === 'signal')).toBe(false);
  });

  it('CloseStdin closes the pipe with an empty write', async () => {
    const res = await handleEnvdRequest(unaryRpc('CloseStdin', { process: { pid: 77 } }), 'abc');
    expect(res.status).toBe(200);
    expect(calls.find((c) => c.op === 'stdin')).toMatchObject({ data: '', close: true });
  });

  it('Update resizes the PTY when that is what it carries', async () => {
    const res = await handleEnvdRequest(unaryRpc('Update', { process: { pid: 77 }, pty: { size: { cols: 100, rows: 30 } } }), 'abc');
    expect(res.status).toBe(200);
    expect(calls.find((c) => c.op === 'resize')).toMatchObject({ handle: 'p_a', cols: 100, rows: 30 });
  });

  it('Update with nothing actionable is a clean unimplemented, not a silent 200', async () => {
    const res = await handleEnvdRequest(unaryRpc('Update', { process: { pid: 77 } }), 'abc');
    expect(res.status).toBe(501);
    expect(calls.some((c) => c.op === 'resize')).toBe(false);
  });

  it('an old agent answers 501 on a verb it cannot degrade, never a 500', async () => {
    startFails = 'unsupported';
    // findByPid is served from the same registry read, so the unsupported error
    // surfaces on the selector lookup — still a typed 501.
    const res = await handleEnvdRequest(unaryRpc('SendSignal', { process: { pid: 77 }, signal: 'SIGNAL_SIGKILL' }), 'abc');
    expect(res.status).toBe(501);
  });
});

describe('process tags', () => {
  it('a tagged Start can be addressed by that tag afterwards', async () => {
    tailScript = [{ type: 'exit', exitCode: 0, stdoutOffset: 0, stderrOffset: 0 }];
    await framesOf(await handleEnvdRequest(streamRpc('Start', { process: { cmd: 'sh', args: [] }, tag: 'my-server' }), 'abc'));
    const res = await handleEnvdRequest(unaryRpc('SendSignal', { process: { tag: 'my-server' }, signal: 'SIGNAL_SIGTERM' }), 'abc');
    expect(res.status).toBe(200);
    expect(calls.find((c) => c.op === 'signal').handle).toBe('p_deadbeef01');
    // And it comes back on List, which is where a client looks for it.
    const list: any = await (await handleEnvdRequest(unaryRpc('List', {}), 'abc')).json();
    expect(list.processes[0].tag).toBe('my-server');
  });

  it('an unknown tag is a 404 rather than a wrong process', async () => {
    const res = await handleEnvdRequest(unaryRpc('SendSignal', { process: { tag: 'nope' }, signal: 'SIGNAL_SIGKILL' }), 'abc');
    expect(res.status).toBe(404);
  });
});

describe('envd routing', () => {
  it('an unknown process method still 501s with its name', async () => {
    const res = await handleEnvdRequest(unaryRpc('Frobnicate', {}), 'abc');
    expect(res.status).toBe(501);
    expect((await res.json() as any).message).toContain('Frobnicate');
  });
});
