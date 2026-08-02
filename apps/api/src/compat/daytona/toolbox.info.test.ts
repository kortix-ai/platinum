// Daytona toolbox info/system routes — user-home-dir, work-dir, version,
// system/metrics, port discovery.
//
// Drives the REAL exported sub-app in-process. Auth, exec, and the internal
// dispatcher are stubbed so there is no DB and no vsock; sandboxService is
// re-exported verbatim except for resolveFullId, which keeps `CompatError`
// identity intact for the handlers' `instanceof` check.
//
// mock.module is process-global in bun; CI runs this file on its own, so the
// stubs here never leak into a sibling suite.

import { describe, it, expect, mock } from 'bun:test';

mock.module('../core/auth', () => ({
  authenticateCompat: async () => ({ role: 'org', orgId: 'org_test', apiKeyId: 'key_t', userId: 'usr_t' }),
  extractCompatToken: () => 'pt_live_test',
}));

const realSandboxService = await import('../core/sandboxService');
const { CompatError } = realSandboxService;

const missingIds = new Set<string>(['missing']);
mock.module('../core/sandboxService', () => ({
  ...realSandboxService,
  resolveFullId: async (_auth: any, id: string) => {
    if (missingIds.has(id)) throw new CompatError(404, 'sandbox not found', 'not_found');
    return id.startsWith('sbx_') ? id : 'sbx_' + id.toUpperCase();
  },
}));

// Native control-plane responses (only /metrics is reached from these routes).
let nativeStatus = 200;
let nativeBody: any = {};
const nativePaths: string[] = [];
mock.module('../core/dispatch', () => ({
  internalRequest: async (_auth: any, _method: string, path: string) => {
    nativePaths.push(path);
    return { status: nativeStatus, body: nativeBody };
  },
  internalRequestRaw: async () => ({ status: 200, bytes: new Uint8Array(), contentType: 'application/octet-stream' }),
}));

// Guest exec, keyed on the command the handler composes.
type ExecStub = { stdout?: string; stderr?: string; exitCode?: number };
let execFor: (cmd: string) => ExecStub = () => ({});
const execCalls: string[] = [];
mock.module('../core/execService', () => ({
  shellq: (s: string) => "'" + s.replace(/'/g, "'\\''") + "'",
  exec: async (_auth: any, _id: string, cmd: string) => {
    execCalls.push(cmd);
    const r = execFor(cmd);
    return { stdout: r.stdout ?? '', stderr: r.stderr ?? '', exitCode: r.exitCode ?? 0 };
  },
  runCode: async () => ({ stdout: '', stderr: '', exitCode: 0 }),
}));

const { daytonaToolboxRoute, HOME_DIR_CMD } = await import('./toolbox');

const get = (path: string) => daytonaToolboxRoute.request(path, { method: 'GET' });

// Command classifiers matching what the handlers actually send.
const isProcNet = (cmd: string) => cmd.startsWith('cat /proc/net/tcp');
const isSs = (cmd: string) => cmd.startsWith('ss -ltn');
const isNetstat = (cmd: string) => cmd.startsWith('netstat -ltn');
const isHomeProbe = (cmd: string) => cmd.includes('/etc/passwd');

const PROC_NET_TCP = [
  '  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode',
  '   0: 00000000:0016 00000000:0000 0A 00000000:00000000 00:00000000 00000000     0        0 111 1 0 100 0 0 10 0',
  '   1: 0100007F:1F90 00000000:0000 0A 00000000:00000000 00:00000000 00000000     0        0 112 1 0 100 0 0 10 0',
  '   2: 0100007F:1F90 0100007F:C350 01 00000000:00000000 00:00000000 00000000     0        0 113 1 0 100 0 0 10 0',
  '  sl  local_address                         remote_address                        st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode',
  '   0: 00000000000000000000000000000000:0050 00000000000000000000000000000000:0000 0A 00000000:00000000 00:00000000 00000000     0        0 114 1 0 100 0 0 10 0',
  '',
].join('\n');

const SS_LTN = [
  'State  Recv-Q Send-Q  Local Address:Port   Peer Address:Port  Process',
  'LISTEN 0      128           0.0.0.0:22          0.0.0.0:*',
  'LISTEN 0      128              [::]:443            [::]:*',
  '',
].join('\n');

const NETSTAT_LTN = [
  'Active Internet connections (only servers)',
  'Proto Recv-Q Send-Q Local Address           Foreign Address         State',
  'tcp        0      0 0.0.0.0:3000            0.0.0.0:*               LISTEN',
  'tcp6       0      0 :::5432                 :::*                    LISTEN',
  '',
].join('\n');

function reset() {
  execCalls.length = 0;
  nativePaths.length = 0;
  nativeStatus = 200;
  nativeBody = {};
  execFor = () => ({});
}

describe('daytona toolbox: user-home-dir / work-dir', () => {
  it('returns the guest $HOME under the vendor {dir} shape', async () => {
    reset();
    execFor = (cmd) => (isHomeProbe(cmd) ? { stdout: '/home/daytona\n' } : {});
    const res = await get('/sbx_1/user-home-dir');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ dir: '/home/daytona' });
  });

  it('falls back to /root when the home probe fails', async () => {
    reset();
    execFor = () => ({ exitCode: 127, stdout: '' });
    const res = await get('/sbx_1/user-home-dir');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ dir: '/root' });
  });

  it('returns pwd as the working directory', async () => {
    reset();
    execFor = (cmd) => (cmd === 'pwd' ? { stdout: '/workspace\n' } : {});
    const res = await get('/sbx_1/work-dir');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ dir: '/workspace' });
    expect(execCalls).toEqual(['pwd']);
  });

  it('falls back to / when pwd prints nothing', async () => {
    reset();
    execFor = () => ({ stdout: '   \n' });
    const res = await get('/sbx_1/work-dir');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ dir: '/' });
  });

  it('maps a sandbox-not-running exec failure to its status', async () => {
    reset();
    execFor = () => { throw new CompatError(409, 'sandbox not running', 'sandbox_not_running'); };
    const res = await get('/sbx_1/work-dir');
    expect(res.status).toBe(409);
    expect((await res.json() as any).code).toBe('sandbox_not_running');
  });
});

// The mocked exec above proves the handler's plumbing but says nothing about
// what the probe SCRIPT does, so run the real string through a real POSIX
// shell — the same way the guest does (argv ['sh','-c',HOME_DIR_CMD]).
function runHomeProbe(env: Record<string, string>): { out: string; code: number } {
  const p = Bun.spawnSync(['sh', '-c', HOME_DIR_CMD], {
    env: { PATH: process.env.PATH ?? '/usr/bin:/bin', ...env },
    stdout: 'pipe',
    stderr: 'pipe',
  });
  return { out: new TextDecoder().decode(p.stdout), code: p.exitCode ?? -1 };
}

describe('daytona toolbox: home-dir probe script (real shell)', () => {
  it('echoes a genuine $HOME verbatim, with no trailing newline', () => {
    const r = runHomeProbe({ HOME: '/home/tester' });
    expect(r.code).toBe(0);
    expect(r.out).toBe('/home/tester');
  });

  it('never answers "/" — the kernel hands PID 1 a placeholder HOME=/', () => {
    // Regression guard: `printf %s "$HOME"` alone would return "/" for EVERY
    // sandbox, because Linux starts init with HOME=/ and nothing overrides it.
    const r = runHomeProbe({ HOME: '/' });
    expect(r.code).toBe(0);
    expect(r.out).not.toBe('/');
    expect(r.out.startsWith('/')).toBe(true);
  });

  it('still answers when HOME is unset entirely', () => {
    const r = runHomeProbe({});
    expect(r.code).toBe(0);
    expect(r.out.length).toBeGreaterThan(0);
    expect(r.out).not.toBe('/');
  });

  it('degrades to /root when the passwd lookup finds nothing', () => {
    // The default busybox rootfs ships no /etc/passwd at all. uid 4294967294
    // can never have an entry, so this reproduces that miss on any host.
    const script = HOME_DIR_CMD.replace('id -u 2>/dev/null', 'echo 4294967294');
    expect(script).not.toBe(HOME_DIR_CMD);
    const p = Bun.spawnSync(['sh', '-c', script], {
      env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: '/' },
      stdout: 'pipe',
      stderr: 'pipe',
    });
    expect(p.exitCode).toBe(0);
    expect(new TextDecoder().decode(p.stdout)).toBe('/root');
  });
});

describe('daytona toolbox: version', () => {
  it('reports a stable compatibility-layer identity', async () => {
    reset();
    const res = await get('/sbx_1/version');
    expect(res.status).toBe(200);
    const body: any = await res.json();
    expect(body.version).toBe('platinum-compat-1');
    expect(execCalls.length).toBe(0);
  });

  it('404s for a sandbox the caller cannot see', async () => {
    reset();
    const res = await get('/missing/version');
    expect(res.status).toBe(404);
    expect((await res.json() as any).code).toBe('not_found');
  });
});

describe('daytona toolbox: system/metrics', () => {
  it('converts the native sample to the vendor byte-denominated shape', async () => {
    reset();
    nativeBody = {
      ts: '2026-08-01T12:00:00.000Z',
      state: 'running',
      cpu_count: 2,
      mem_total_mb: 1024,
      disk_total_gb: 10,
      cpu_pct: 12.5,
      mem_used_mb: 256,
      disk_used_mb: 2048,
    };
    const res = await get('/sbx_1/system/metrics');
    expect(res.status).toBe(200);
    expect(nativePaths).toEqual(['/sbx_1/metrics']);
    const body: any = await res.json();
    expect(body).toEqual({
      timestamp: '2026-08-01T12:00:00.000Z',
      timestampUnix: Math.floor(Date.parse('2026-08-01T12:00:00.000Z') / 1000),
      cpuCount: 2,
      cpuUsedPct: 12.5,
      memTotal: 1024 * 1024 * 1024,
      memUsed: 256 * 1024 * 1024,
      diskTotal: 10 * 1024 * 1024 * 1024,
      diskUsed: 2048 * 1024 * 1024,
    });
    // diskFree/memCache have no honest source here and must not be invented:
    // the two disk figures have different bases, so their difference would
    // systematically overstate free space.
    expect('diskFree' in body).toBe(false);
    expect('memCache' in body).toBe(false);
  });

  it('omits the live keys that are null before the first heartbeat', async () => {
    reset();
    nativeBody = {
      ts: '2026-08-01T12:00:00.000Z',
      state: 'running',
      cpu_count: 2,
      mem_total_mb: 1024,
      disk_total_gb: 10,
      cpu_pct: null,
      mem_used_mb: null,
      disk_used_mb: null,
    };
    const res = await get('/sbx_1/system/metrics');
    expect(res.status).toBe(200);
    const body: any = await res.json();
    expect(body).toEqual({
      timestamp: '2026-08-01T12:00:00.000Z',
      timestampUnix: Math.floor(Date.parse('2026-08-01T12:00:00.000Z') / 1000),
      cpuCount: 2,
      memTotal: 1024 * 1024 * 1024,
      diskTotal: 10 * 1024 * 1024 * 1024,
    });
    // Absent, not null — a generated client's non-nullable optionals must not trip.
    expect('cpuUsedPct' in body).toBe(false);
    expect('memUsed' in body).toBe(false);
    expect('diskUsed' in body).toBe(false);
    expect('diskFree' in body).toBe(false);
  });

  it('propagates the native error status', async () => {
    reset();
    nativeStatus = 404;
    nativeBody = { error: 'sandbox not found', code: 'sandbox_not_found' };
    const res = await get('/sbx_1/system/metrics');
    expect(res.status).toBe(404);
    expect((await res.json() as any).code).toBe('sandbox_not_found');
  });
});

describe('daytona toolbox: port discovery', () => {
  it('parses LISTEN sockets out of /proc/net/tcp{,6}', async () => {
    reset();
    execFor = (cmd) => (isProcNet(cmd) ? { stdout: PROC_NET_TCP } : {});
    const res = await get('/sbx_1/port');
    expect(res.status).toBe(200);
    // 0x16=22, 0x0050=80, 0x1F90=8080; the ESTABLISHED (st=01) row is excluded.
    expect(await res.json()).toEqual({ ports: [22, 80, 8080] });
    // /proc is authoritative — no fallback shell-out.
    expect(execCalls.length).toBe(1);
  });

  it('returns an empty list (not an error) on a busybox rootfs with no tool', async () => {
    reset();
    execFor = () => ({ exitCode: 127, stdout: '' }); // cat, ss, netstat all absent
    const res = await get('/sbx_1/port');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ports: [] });
    expect(execCalls.filter(isProcNet).length).toBe(1);
    expect(execCalls.filter(isSs).length).toBe(1);
    expect(execCalls.filter(isNetstat).length).toBe(1);
  });

  it('reports zero listeners when /proc/net/tcp is readable but empty', async () => {
    reset();
    const headerOnly = PROC_NET_TCP.split('\n')[0] + '\n';
    execFor = (cmd) => (isProcNet(cmd) ? { stdout: headerOnly } : { exitCode: 127, stdout: '' });
    const res = await get('/sbx_1/port');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ports: [] });
    // A readable-but-empty table is an answer, so no fallback is attempted.
    expect(execCalls.length).toBe(1);
  });

  it('falls back to ss when /proc/net/tcp is unreadable', async () => {
    reset();
    execFor = (cmd) => (isSs(cmd) ? { stdout: SS_LTN } : { exitCode: 1, stdout: '' });
    const res = await get('/sbx_1/port');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ports: [22, 443] });
    expect(execCalls.filter(isNetstat).length).toBe(0);
  });

  it('falls back to netstat when neither /proc nor ss is available', async () => {
    reset();
    execFor = (cmd) => (isNetstat(cmd) ? { stdout: NETSTAT_LTN } : { exitCode: 127, stdout: '' });
    const res = await get('/sbx_1/port');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ports: [3000, 5432] });
  });

  it('answers in-use for a listening and a non-listening port', async () => {
    reset();
    execFor = (cmd) => (isProcNet(cmd) ? { stdout: PROC_NET_TCP } : {});
    const listening = await get('/sbx_1/port/8080/in-use');
    expect(listening.status).toBe(200);
    expect(await listening.json()).toEqual({ isInUse: true });

    const idle = await get('/sbx_1/port/9999/in-use');
    expect(idle.status).toBe(200);
    expect(await idle.json()).toEqual({ isInUse: false });
  });

  it('reports not-in-use rather than failing when no tool exists', async () => {
    reset();
    execFor = () => ({ exitCode: 127, stdout: '' });
    const res = await get('/sbx_1/port/8080/in-use');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ isInUse: false });
  });

  it('rejects a non-integer or out-of-range port before touching the guest', async () => {
    reset();
    for (const bad of ['abc', '0', '70000', '-1', '80;id']) {
      const res = await get(`/sbx_1/port/${encodeURIComponent(bad)}/in-use`);
      expect(res.status).toBe(400);
      expect((await res.json() as any).code).toBe('invalid_request');
    }
    expect(execCalls.length).toBe(0);
  });
});
