// The create's wait for Chromium (cdpWait.ts), with its in-guest probe (image.ts cdpWaitCmd) run for
// real: against the guest's own CDP proxy (the program the supervisor writes) and a stand-in for
// Chromium's DevTools endpoint, with the probe's ports and paths pointed at this test's.
//
// The bench lane's browsers.proxy failure, reproduced: the proxy's fingerprint session (its
// "injector") opens a WebSocket on Chromium as Chromium answers; a create's restart (proxy.ts
// applyLaunch) killed that Chromium mid-handshake, and Node 22's WebSocket fires only `error` for
// such a handshake, never `close`, which was all the proxy waited for. Its session never opened
// again, it held every client for INJECTOR_WAIT_MS, and the create's 2 s clients never got through:
// 502 after 94 s. Here the stand-in refuses the session's first handshake (as Chromium does a path
// of the one it replaced, or as a killed one cuts it off: Node 22 fires the same lone `error` for a
// refused connect, a reset, a FIN, a 404 and a cut-off 101).

import { afterAll, afterEach, expect, test } from 'bun:test';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  BROWSER_SUPERVISOR, CDP_ABSENT_MS, CDP_HELD_MS, CDP_SEEN_MARK, CDP_WAIT_EXIT, CDP_WEDGED_MS, RESTART_CDP_PROXY_CMD,
  RESTART_CHROMIUM_CMD, cdpWaitCmd, guestFiles,
} from './image';
import { cdpWaitFailure, parseCdpSeen, waitForCdp, type CdpSeen, type GuestExec } from './cdpWait';
import { fingerprintEnv, fingerprintFor } from './fingerprint';

const dir = mkdtempSync(join(tmpdir(), 'cdp-wait-'));
const guest = guestFiles(BROWSER_SUPERVISOR);
writeFileSync(join(dir, 'cdp-proxy.js'), guest['cdp-proxy.js']);
writeFileSync(join(dir, 'stealth.cjs'), guest['stealth.cjs']);
const FP = fingerprintEnv(fingerprintFor('cdp-wait-test', { country: 'DE' })).PT_BROWSER_FP;

// Ports of our own: the guest's 3000 and 9222 may be taken where the test runs. Below Linux's
// ephemeral range (32768-60999), where an outgoing connection of a test beside this one could hold
// a port picked here; clear of the other browser tests' 21000-23000 and 26000-28000.
let nextPort = 29000 + Math.floor(Math.random() * 1500);
const ports = () => { nextPort += 2; return { P: nextPort, C: nextPort + 1 }; };

const cleanup: (() => void)[] = [];
afterEach(() => { while (cleanup.length) { try { cleanup.pop()!(); } catch { /* gone */ } } });
afterAll(() => rmSync(dir, { recursive: true, force: true }));

/** A guest of this test: the paths the probe reads, and whether it was restored or is restricted. */
function fakeGuest(name: string, { restored = false, restricted = false } = {}) {
  const d = join(dir, name);
  mkdirSync(join(d, 'proc'), { recursive: true });
  const g = { d, log: join(d, 'pt-app.log'), proc: join(d, 'proc'), warm: join(d, 'warm'), filter: join(d, 'cdp-filter.cjs') };
  writeFileSync(g.log, '[pt-browser] restored from the template image; starting a fresh Chromium\n');
  if (restored) writeFileSync(g.warm, '');
  if (restricted) writeFileSync(g.filter, 'module.exports = {};\n');
  return g;
}

/** The probe as the guest would run it, with its first statement (ports and paths) pointed here,
 *  and any of its limits (its second statement: ABSENT, WEDGED, ...) shortened. */
type Limits = Partial<Record<'HELD' | 'ABSENT' | 'WEDGED', number>>;
function localProbe(cmd: string[], p: { P: number; C: number }, g: ReturnType<typeof fakeGuest>, limits: Limits = {}): string[] {
  expect(cmd.slice(0, 2)).toEqual(['sh', '-c']);
  expect(cmd[3]).toBe('cdp-wait');
  const [first, second, ...rest] = cmd[4].split('\n');
  expect(first).toMatch(/^const P=3000,C=9222,LOG="\/var\/log\/pt-app\.log",PROC="\/proc",WARM="\/run\/pt-browser\/warm",FILTER="[^"]+";$/);
  const mine = `const P=${p.P},C=${p.C},LOG=${JSON.stringify(g.log)},PROC=${JSON.stringify(g.proc)},WARM=${JSON.stringify(g.warm)},FILTER=${JSON.stringify(g.filter)};`;
  let lim = second;
  for (const [k, v] of Object.entries(limits)) {
    expect(lim).toMatch(new RegExp(`[,\\s]${k}=\\d+[,;]`));
    lim = lim.replace(new RegExp(`([,\\s])${k}=\\d+`), `$1${k}=${v}`);
  }
  return [cmd[0], cmd[1], cmd[2], cmd[3], [mine, lim, ...rest].join('\n')];
}

/** execInvm for this test's guest: the probe runs here; the proxy restart restarts `proxy`, and
 *  Chromium's restart runs `chromium` (the supervisor's next start, as this test stages it). */
function localExec(p: { P: number; C: number }, g: ReturnType<typeof fakeGuest>, proxy?: { restart: () => Promise<void> },
  more: { limits?: Limits; chromium?: () => void } = {}) {
  const calls = { probes: [] as { code: number; seen: CdpSeen | null }[], restarts: 0, chromiumRestarts: 0 };
  const exec: GuestExec = async (cmd, timeoutMs) => {
    if (Bun.deepEquals(cmd, RESTART_CDP_PROXY_CMD)) { calls.restarts++; await proxy?.restart(); return { exit_code: 0, stdout: '' }; }
    if (Bun.deepEquals(cmd, RESTART_CHROMIUM_CMD)) { calls.chromiumRestarts++; more.chromium?.(); return { exit_code: 0, stdout: '' }; }
    const child = Bun.spawn(localProbe(cmd, p, g, more.limits), { stdout: 'pipe', stderr: 'inherit' });
    const timer = setTimeout(() => child.kill(9), timeoutMs);
    const stdout = await new Response(child.stdout).text();
    const code = await child.exited;
    clearTimeout(timer);
    calls.probes.push({ code, seen: parseCdpSeen(stdout) });
    return { exit_code: code, stdout };
  };
  return { exec, calls };
}

/** Chromium's DevTools endpoint: its version over HTTP, and its browser target over a WebSocket that
 *  answers every command (Browser.getVersion with the product). Refuses the first `refuse` upgrades. */
function standInChromium(port: number, refuse = 0) {
  const target = '/devtools/browser/0b5c1c1e-1111-2222-3333-444455556666';
  const seen = { refused: 0, methods: [] as string[] };
  const server = Bun.serve({
    port, hostname: '127.0.0.1',
    fetch(req, srv) {
      const path = new URL(req.url).pathname;
      if (path === '/json/version') {
        return Response.json({ Browser: 'Chrome/155.0.8059.84', 'Protocol-Version': '1.3', webSocketDebuggerUrl: `ws://127.0.0.1:${port}${target}` });
      }
      if (path === target) {
        if (refuse > 0) { refuse--; seen.refused++; return new Response('No such target id', { status: 404 }); }
        if (srv.upgrade(req)) return undefined;
      }
      return new Response(null, { status: 404 });
    },
    websocket: {
      message(ws, m) {
        const x = JSON.parse(String(m));
        seen.methods.push(x.method);
        ws.send(JSON.stringify({ id: x.id, result: x.method === 'Browser.getVersion' ? { protocolVersion: '1.3', product: 'Chrome/155.0.8059.84' } : {} }));
      },
    },
  });
  cleanup.push(() => server.stop(true));
  return seen;
}

/** The guest's CDP proxy, run by node as the supervisor runs it; `restart` does what the supervisor
 *  does when it exits (start it again). */
function guestProxy(p: { P: number; C: number }, g: ReturnType<typeof fakeGuest>) {
  const start = () => Bun.spawn(['node', join(dir, 'cdp-proxy.js')], {
    stdout: 'ignore', stderr: 'ignore',
    env: {
      ...process.env, PT_PROXY_PORT: String(p.P), PT_CHROMIUM_PORT: String(p.C), PT_BROWSER_FP: FP,
      PT_BROWSER_FP_FILE: join(g.d, 'no-launch-fp'), PT_CDP_FILTER_FILE: join(g.d, 'no-filter'),
    },
  });
  let child = start();
  cleanup.push(() => child.kill(9));
  return {
    restart: async () => { child.kill(9); await child.exited; child = start(); },
  };
}

/** A CDP proxy stuck as the lane's was: it takes every upgrade and never answers it. */
function holdingProxy(port: number) {
  const held: net.Socket[] = [];
  const server = net.createServer((s) => { held.push(s); s.on('error', () => {}); }).listen(port, '127.0.0.1');
  cleanup.push(() => { for (const s of held) s.destroy(); server.close(); });
}

async function until(f: () => boolean | Promise<boolean>, ms: number): Promise<boolean> {
  for (const end = Date.now() + ms; Date.now() < end;) { if (await f()) return true; await Bun.sleep(25); }
  return false;
}
const listening = (port: number) => new Promise<boolean>((ok) => {
  const s = net.connect(port, '127.0.0.1').on('connect', () => { s.destroy(); ok(true); }).on('error', () => ok(false));
});

test('the probe is a CDP client through the clients\' port and parses, its ports and paths first', () => {
  const cmd = cdpWaitCmd(15);
  expect(cmd.slice(0, 2)).toEqual(['sh', '-c']);
  // A held capture guest is released first, as by every probe (image.ts RELEASE_HOLD).
  expect(cmd[2]).toStartWith('[ -p /run/pt-browser/go ] && timeout 1 sh -c');
  expect(cmd[2]).toEndWith('exec node -e "$1"');
  expect(cmd[4]).toContain('new WebSocket("ws://127.0.0.1:"+P+"/")');
  expect(cmd[4]).toContain('const S=15,HELD=4000,EXITS=3,');
  expect(() => new Function(cmd[4])).not.toThrow();
  expect(cdpWaitCmd(0.2)[4]).toContain('const S=1,');
});

test('a guest CDP proxy whose fingerprint session lost its handshake lets the create through within seconds, session on', async () => {
  const p = ports();
  const g = fakeGuest('lane');
  const chromium = standInChromium(p.C, 1);
  const proxy = guestProxy(p, g);
  // The session's first try is the one refused: from here the proxy as shipped before this change
  // held every client for good.
  expect(await until(() => chromium.refused === 1, 5000)).toBe(true);
  expect(await until(() => listening(p.P), 5000)).toBe(true);
  const { exec, calls } = localExec(p, g, proxy);
  const logged: string[] = [];
  const t0 = Date.now();
  await waitForCdp(exec, t0 + 30_000, { log: (m) => logged.push(m) });
  const tookMs = Date.now() - t0;
  // Was 90 s and a 502. The proxy shipped here opens its session again by itself (its retry on the
  // handshake's lone `error`), so the create's fallback, a proxy restart, is never needed: the first
  // probe gets through. The fallback itself is the next test's.
  expect(tookMs).toBeLessThan(CDP_HELD_MS);
  expect(calls.restarts).toBe(0);
  expect(calls.probes.map((x) => x.code)).toEqual([0]);
  expect(logged).toEqual([]);
  // The browser is handed out with its fingerprint session on Chromium.
  expect(chromium.methods).toContain('Target.setAutoAttach');
  expect(chromium.methods).toContain('Browser.getVersion');
  console.log(`[cdp-wait test] through in ${tookMs} ms, ${calls.restarts} proxy restart(s), probes ${JSON.stringify(calls.probes.map((x) => x.code))}`);
}, 40_000);

test('the create calls a proxy held only after the proxy\'s own session try could have ended', () => {
  // One mechanism in two steps (cdpWait.ts): the proxy drops a session try that hangs after
  // INJECTOR_TRY_MS and makes it again; the create restarts a proxy held for CDP_HELD_MS, and fails
  // when the restarted one is held that long again. The first must end before the second starts.
  // The shipped bundle is minified: its source, guest/cdp-proxy.cjs, names them.
  const src = readFileSync(join(import.meta.dir, 'guest', 'cdp-proxy.cjs'), 'utf8');
  const num = (name: string) => { const m = new RegExp(`^const ${name} = (\\d+);$`, 'm').exec(src); expect(m).not.toBeNull(); return Number(m![1]); };
  const tryMs = num('INJECTOR_TRY_MS');
  expect(tryMs).toBeLessThan(num('INJECTOR_WAIT_MS'));
  expect(CDP_HELD_MS).toBeGreaterThan(tryMs);
});

test('a proxy that holds every client while Chromium answers is restarted once, then the create fails at once', async () => {
  const p = ports();
  const g = fakeGuest('held');
  standInChromium(p.C);
  holdingProxy(p.P);
  const { exec, calls } = localExec(p, g, { restart: async () => {} });
  const t0 = Date.now();
  const err = await waitForCdp(exec, t0 + 60_000).catch((e) => e as Error);
  expect(err).toBeInstanceOf(Error);
  expect((err as Error).message).toBe(cdpWaitFailure(null, 'held', 0));
  expect(calls.restarts).toBe(1);
  expect(calls.probes.map((x) => x.code)).toEqual([3, 3]);
  // Two probes of about CDP_HELD_MS each, not the 60 s deadline.
  expect(Date.now() - t0).toBeLessThan(15_000);
}, 30_000);

test('a restricted browser\'s held clients are its filter proving the policy: no proxy restart', async () => {
  const p = ports();
  const g = fakeGuest('restricted', { restricted: true });
  standInChromium(p.C);
  holdingProxy(p.P);
  const { exec, calls } = localExec(p, g, { restart: async () => {} });
  const err = await waitForCdp(exec, Date.now() + 5_000).catch((e) => e as Error);
  expect(calls.restarts).toBe(0);
  expect((err as Error).message).toBe('Chromium did not answer on its CDP endpoint in time (Chromium answers on its own port, but the CDP proxy refused every client)');
}, 20_000);

test('a Chromium that exits as it starts fails the create within seconds, with its exit and last line', async () => {
  const p = ports();
  const g = fakeGuest('crash');
  // The supervisor's loop over a Chromium that dies at once (image.ts supervisor: exit, 1 s pause).
  const loop = setInterval(() => appendFileSync(g.log,
    '[1204/085038.123456:FATAL:zygote_host_impl_linux.cc(127)] No usable sandbox!\n[pt-browser] Chromium exited (1); starting it again\n'), 300);
  cleanup.push(() => clearInterval(loop));
  const { exec, calls } = localExec(p, g);
  const t0 = Date.now();
  const err = await waitForCdp(exec, t0 + 90_000).catch((e) => e as Error);
  expect(Date.now() - t0).toBeLessThan(5_000);
  expect(calls.probes).toHaveLength(1);
  expect(calls.probes[0].code).toBe(4);
  expect((err as Error).message).toMatch(/^Chromium exits as it starts; Chromium exited [3-9] times, the last with status 1; Chromium's last line: \[1204\/085038\.123456:FATAL:zygote_host_impl_linux\.cc\(127\)\] No usable sandbox!$/);
}, 20_000);

test('a restored guest whose Chromium never answers fails at its own deadline; a cold boot keeps the whole one', async () => {
  const p = ports();
  const warm = fakeGuest('restored', { restored: true });
  const a = localExec(p, warm);
  let t0 = Date.now();
  let err = await waitForCdp(a.exec, t0 + 60_000, { restoredTimeoutMs: 3_000, probeWaitMs: 1_000 }).catch((e) => e as Error);
  // The first probe says the guest is restored; the wait ends at its own deadline, not the 60 s.
  expect(Date.now() - t0).toBeGreaterThanOrEqual(3_000);
  expect(Date.now() - t0).toBeLessThan(6_000);
  expect((err as Error).message).toBe('Chromium did not answer on its CDP endpoint within 3 s of its start (no Chromium process runs)');
  expect(a.calls.probes.at(-1)!.seen).toMatchObject({ restored: true, own: false, chromium: false, state: 'absent' });

  const cold = fakeGuest('cold');
  const b = localExec(p, cold);
  t0 = Date.now();
  err = await waitForCdp(b.exec, t0 + 4_000, { restoredTimeoutMs: 1_000, probeWaitMs: 1_000 }).catch((e) => e as Error);
  expect(Date.now() - t0).toBeGreaterThanOrEqual(3_900);
  expect((err as Error).message).toBe('Chromium did not answer on its CDP endpoint in time (no Chromium process runs)');
}, 40_000);

test('the wait, step by step: a held proxy restarted once; a guest that never answers; what the probe printed', async () => {
  const seen = (s: Partial<CdpSeen>): string => `${CDP_SEEN_MARK}${JSON.stringify({ own: true, chromium: true, exits: 0, exit: '', said: '', restored: true, restricted: false, ...s })}\n`;
  const ok = '{"protocolVersion":"1.3","product":"Chrome/155.0.8059.84"}\n';
  const scripted = (answers: ({ exit_code: number; stdout: string } | Error)[]) => {
    const calls: string[] = [];
    const exec: GuestExec = async (cmd) => {
      if (Bun.deepEquals(cmd, RESTART_CDP_PROXY_CMD)) { calls.push('restart'); return { exit_code: 0, stdout: '' }; }
      calls.push('probe');
      const a = answers.shift() ?? new Error('no more');
      if (a instanceof Error) throw a;
      return a;
    };
    return { exec, calls };
  };
  // Held, the proxy restarted, then through.
  let s = scripted([{ exit_code: 3, stdout: seen({ state: 'held' }) }, { exit_code: 0, stdout: ok }]);
  await waitForCdp(s.exec, Date.now() + 60_000);
  expect(s.calls).toEqual(['probe', 'restart', 'probe']);
  // An exec that fails outright (the guest agent not up yet) is tried again until the deadline.
  s = scripted([new Error('exec failed'), new Error('exec failed')]);
  const err = await waitForCdp(s.exec, Date.now() + 300).catch((e) => e as Error);
  expect((err as Error).message).toBe('Chromium did not answer on its CDP endpoint in time (the guest did not answer the probe)');
  // A line that is not the probe's is not read as one.
  expect(parseCdpSeen('PT_CDP {not json\n')).toBeNull();
  expect(parseCdpSeen('noise\n' + seen({ state: 'starting', own: false }))).toMatchObject({ state: 'starting', own: false });
  expect(cdpWaitFailure({ ...parseCdpSeen(seen({ state: 'starting', own: false, exits: 1, exit: '137' }))! }, 'deadline', 0))
    .toBe('Chromium did not answer on its CDP endpoint in time (its process runs, but its DevTools port does not answer; Chromium exited 1 time, the last with status 137)');
});

// ── a Chromium that is gone, wedged, or waiting on the guest's disk ─────────

/** A process in the test guest's proc: its stat (state, parent, kernel-thread flag) and cmdline. */
function fakeProc(g: ReturnType<typeof fakeGuest>, pid: number, comm: string, state: string, ppid: number, cmdline: string[], kthread = false) {
  const d = join(g.proc, String(pid));
  mkdirSync(d, { recursive: true });
  // pid (comm) state ppid pgrp session tty_nr tpgid flags ... (proc(5)); PF_KTHREAD is 0x200000.
  writeFileSync(join(d, 'stat'), `${pid} (${comm}) ${state} ${ppid} ${pid} ${pid} 0 -1 ${kthread ? 0x208040 : 0x400100} 0 0 0 0 1 1 0 0 20 0 1 0 100 0 0\n`);
  writeFileSync(join(d, 'cmdline'), cmdline.length ? cmdline.join('\0') + '\0' : '');
  return { gone: () => rmSync(d, { recursive: true, force: true }) };
}
/** The browser's supervisor as the guest runs it: the template's entrypoint, `exec sh -c "<script>"`. */
const supervisorProc = (g: ReturnType<typeof fakeGuest>) => fakeProc(g, 77, 'sh', 'S', 1, ['sh', '-c', BROWSER_SUPERVISOR]);
const chromiumArgv = ['/usr/bin/chromium', '--headless=new', '--remote-debugging-port=9222'];

test('the probe\'s limits are the exported ones, in its second statement', () => {
  const second = cdpWaitCmd(15)[4].split('\n')[1];
  expect(second).toContain(`ABSENT=${CDP_ABSENT_MS},WEDGED=${CDP_WEDGED_MS},SUP="exec >>/var/log/pt-app.log 2>&1\\nR=/run/pt-browser ",H0=0,A0=0,W0=0,WP=0;`);
  // The next probe goes on from the last one's clocks.
  expect(cdpWaitCmd(15, { heldMs: 1200.4, absentMs: 0, wedgedMs: 9000, pid: 4242 })[4].split('\n')[1]).toEndWith(',H0=1200,A0=0,W0=9000,WP=4242;');
  // Gone or wedged is called only past a restored Chromium's slowest start, and never before the
  // proxy's own held call could have been made.
  expect(CDP_ABSENT_MS).toBeGreaterThan(CDP_HELD_MS);
  expect(CDP_WEDGED_MS).toBeGreaterThanOrEqual(CDP_ABSENT_MS);
});

test('no Chromium process: started again once, then the create fails in seconds, not after the deadline', async () => {
  const p = ports();
  const g = fakeGuest('absent');
  supervisorProc(g);
  // A kernel thread waiting on the disk is the kernel's writeback, not the guest stalled.
  fakeProc(g, 5, 'jbd2/vda-8', 'D', 2, [], true);
  // A crash handler left behind is not Chromium, nor is a zygote whose browser process was killed,
  // nor that process itself while no one has reaped it.
  fakeProc(g, 92, 'chromium', 'Z', 77, []);
  fakeProc(g, 90, 'chrome_crashpad', 'S', 1, ['/opt/chrome-for-testing/chrome_crashpad_handler', '--monitor-self']);
  fakeProc(g, 91, 'chromium', 'S', 1, ['/opt/chrome-for-testing/chromium', '--type=zygote', '--no-zygote-sandbox']);
  const { exec, calls } = localExec(p, g, undefined, { limits: { ABSENT: 1_500 } });
  const logged: string[] = [];
  const t0 = Date.now();
  const err = await waitForCdp(exec, t0 + 90_000, { log: (m) => logged.push(m) }).catch((e) => e as Error);
  // Was the whole 90 s.
  expect(Date.now() - t0).toBeLessThan(10_000);
  expect(calls.probes.map((x) => x.code)).toEqual([CDP_WAIT_EXIT.absent, CDP_WAIT_EXIT.absent]);
  expect(calls.chromiumRestarts).toBe(1);
  expect(calls.probes[0].seen).toMatchObject({ state: 'absent', chromium: false, supervisor: true, stalledMs: 0 });
  expect(logged).toEqual([expect.stringMatching(/^no Chromium process runs \(\d+ s into the wait\); starting Chromium again$/)]);
  expect((err as Error).message).toBe(`no Chromium process ran for ${CDP_ABSENT_MS / 1000} s, even after Chromium was started again (the browser's supervisor did not start one)`);
}, 30_000);

test('no Chromium process and no supervisor to start one: the create fails at once, saying so', async () => {
  const p = ports();
  const g = fakeGuest('no-supervisor');
  const { exec, calls } = localExec(p, g, undefined, { limits: { ABSENT: 1_000 } });
  const t0 = Date.now();
  const err = await waitForCdp(exec, t0 + 90_000).catch((e) => e as Error);
  expect(Date.now() - t0).toBeLessThan(5_000);
  expect(calls.chromiumRestarts).toBe(0);
  expect(calls.probes.map((x) => x.code)).toEqual([CDP_WAIT_EXIT.absent]);
  expect((err as Error).message).toBe('no Chromium process runs, and the browser\'s supervisor, which starts it, is not running');
}, 20_000);

test('a Chromium that runs but never answers is started again once, and the one started then lets the create through', async () => {
  const p = ports();
  const g = fakeGuest('wedged');
  supervisorProc(g);
  let chromium = fakeProc(g, 88, 'chromium', 'S', 77, chromiumArgv);
  // Its renderer is not the browser process.
  fakeProc(g, 89, 'chromium', 'S', 88, ['/opt/chrome-for-testing/chromium', '--type=renderer']);
  // The proxy as the guest runs it, in front of a DevTools port nothing answers on.
  const proxy = guestProxy(p, g);
  expect(await until(() => listening(p.P), 5000)).toBe(true);
  let stood: ReturnType<typeof standInChromium> | null = null;
  const { exec, calls } = localExec(p, g, proxy, {
    limits: { WEDGED: 1_500 },
    // The supervisor's next start: a new browser process, and this one answers.
    chromium: () => { chromium.gone(); chromium = fakeProc(g, 120, 'chromium', 'S', 77, chromiumArgv); stood = standInChromium(p.C); },
  });
  const t0 = Date.now();
  await waitForCdp(exec, t0 + 90_000);
  expect(Date.now() - t0).toBeLessThan(15_000);
  expect(calls.chromiumRestarts).toBe(1);
  expect(calls.restarts).toBe(0);
  expect(calls.probes.map((x) => x.code)).toEqual([CDP_WAIT_EXIT.wedged, 0]);
  expect(calls.probes[0].seen).toMatchObject({ state: 'wedged', own: false, chromium: true, supervisor: true });
  // Handed out with the fingerprint's session on the new Chromium.
  expect(stood!.methods).toContain('Target.setAutoAttach');
}, 40_000);

test('a Chromium that stops answering across probes is still called wedged: each probe goes on from the last one\'s clocks', async () => {
  const p = ports();
  const g = fakeGuest('wedged-across');
  supervisorProc(g);
  fakeProc(g, 88, 'chromium', 'S', 77, chromiumArgv);
  // Probes of 2 s, a wedged limit of 3 s: no single probe sees it.
  const { exec, calls } = localExec(p, g, undefined, { limits: { WEDGED: 3_000 } });
  const t0 = Date.now();
  const err = await waitForCdp(exec, t0 + 30_000, { probeWaitMs: 2_000 }).catch((e) => e as Error);
  expect(Date.now() - t0).toBeLessThan(15_000);
  expect(calls.chromiumRestarts).toBe(1);
  const codes = calls.probes.map((x) => x.code);
  expect(codes[0]).toBe(CDP_WAIT_EXIT.timeout);
  expect(codes.filter((c) => c === CDP_WAIT_EXIT.wedged)).toHaveLength(2);
  expect(calls.probes[0].seen).toMatchObject({ pid: 88 });
  expect(calls.probes[0].seen!.wedgedMs!).toBeGreaterThan(0);
  expect((err as Error).message).toStartWith('Chromium runs but its DevTools port did not answer');
}, 40_000);

test('a guest waiting on its disk is waited for: no restart, its clocks stand still, and the error says it waited', async () => {
  const p = ports();
  // Chromium itself waiting on I/O: not wedged.
  const a = fakeGuest('stalled-d');
  supervisorProc(a);
  fakeProc(a, 88, 'chromium', 'D', 77, chromiumArgv);
  let x = localExec(p, a, undefined, { limits: { WEDGED: 1_000, ABSENT: 1_000 } });
  let t0 = Date.now();
  let err = await waitForCdp(x.exec, t0 + 4_000, { probeWaitMs: 2_000 }).catch((e) => e as Error);
  expect(x.calls.chromiumRestarts).toBe(0);
  expect(x.calls.probes.every((q) => q.code === CDP_WAIT_EXIT.timeout)).toBe(true);
  expect(x.calls.probes[0].seen).toMatchObject({ state: 'starting', chromium: true, waited: ['chromium'] });
  expect(x.calls.probes[0].seen!.stalledMs!).toBeGreaterThan(1_000);
  expect((err as Error).message).toMatch(/^Chromium did not answer on its CDP endpoint in time \(its process runs, but its DevTools port does not answer; the guest waited on its disk for [3-5] s \(chromium\)\)$/);

  // Chromium's browser process itself running, one of its threads waiting on I/O: not wedged either.
  // An idle guest's I/O pressure and the kernel's journal thread waiting are not the guest stalled.
  const b = fakeGuest('stalled-thread');
  supervisorProc(b);
  fakeProc(b, 88, 'chromium', 'S', 77, chromiumArgv);
  mkdirSync(join(b.proc, '88', 'task', '91'), { recursive: true });
  writeFileSync(join(b.proc, '88', 'task', '91', 'stat'), '91 (ThreadPoolForeg) D 77 88 88 0 -1 4194368 0 0 0 0 1 1 0 0 20 0 1 0 100 0 0\n');
  fakeProc(b, 5, 'jbd2/vda-8', 'D', 2, [], true);
  mkdirSync(join(b.proc, 'pressure'), { recursive: true });
  writeFileSync(join(b.proc, 'pressure', 'io'), 'some avg10=60.00 avg60=20.00 avg300=5.00 total=1\nfull avg10=41.50 avg60=12.00 avg300=3.00 total=1\n');
  x = localExec(p, b, undefined, { limits: { WEDGED: 1_000 } });
  t0 = Date.now();
  err = await waitForCdp(x.exec, t0 + 3_000, { probeWaitMs: 3_000 }).catch((e) => e as Error);
  expect(x.calls.chromiumRestarts).toBe(0);
  expect(x.calls.probes.map((q) => q.code)).toEqual([CDP_WAIT_EXIT.timeout]);
  expect(x.calls.probes[0].seen).toMatchObject({ chromium: true, waited: ['jbd2/vda-8', 'chromium'] });
  expect((err as Error).message).toMatch(/^Chromium did not answer on its CDP endpoint in time \(its process runs, but its DevTools port does not answer; the guest waited on its disk for [2-4] s \(jbd2\/vda-8, chromium\)\)$/);

  // The kernel's threads and the I/O pressure alone: the guest is not stalled, and a Chromium that
  // does not answer is started again.
  const c = fakeGuest('kernel-only');
  supervisorProc(c);
  fakeProc(c, 88, 'chromium', 'S', 77, chromiumArgv);
  fakeProc(c, 5, 'jbd2/vda-8', 'D', 2, [], true);
  mkdirSync(join(c.proc, 'pressure'), { recursive: true });
  writeFileSync(join(c.proc, 'pressure', 'io'), 'full avg10=99.00 avg60=12.00 avg300=3.00 total=1\n');
  x = localExec(p, c, undefined, { limits: { WEDGED: 1_000 } });
  err = await waitForCdp(x.exec, Date.now() + 20_000).catch((e) => e as Error);
  expect(x.calls.chromiumRestarts).toBe(1);
  expect(x.calls.probes.map((q) => q.code)).toEqual([CDP_WAIT_EXIT.wedged, CDP_WAIT_EXIT.wedged]);
  expect((err as Error).message).toBe(`Chromium runs but its DevTools port did not answer for ${CDP_WEDGED_MS / 1000} s, even after Chromium was started again`);
}, 30_000);

test('the wait, step by step: gone or wedged is started again once; a restored guest\'s deadline does not count disk waits', async () => {
  const seen = (s: Partial<CdpSeen>): string => `${CDP_SEEN_MARK}${JSON.stringify({ own: false, chromium: true, exits: 0, exit: '', said: '', restored: true, restricted: false, supervisor: true, stalledMs: 0, waited: [], ...s })}\n`;
  const ok = '{"protocolVersion":"1.3","product":"Chrome/155.0.8059.84"}\n';
  const scripted = (answers: { exit_code: number; stdout: string; ms?: number }[]) => {
    const calls: string[] = [];
    const exec: GuestExec = async (cmd) => {
      if (Bun.deepEquals(cmd, RESTART_CHROMIUM_CMD)) { calls.push('chromium'); return { exit_code: 0, stdout: '' }; }
      if (Bun.deepEquals(cmd, RESTART_CDP_PROXY_CMD)) { calls.push('proxy'); return { exit_code: 0, stdout: '' }; }
      calls.push('probe');
      const a = answers.shift() ?? { exit_code: 1, stdout: seen({ state: 'starting' }) };
      if (a.ms) await Bun.sleep(a.ms);
      return a;
    };
    return { exec, calls };
  };
  // Wedged, started again, then through.
  let s = scripted([{ exit_code: 6, stdout: seen({ state: 'wedged' }) }, { exit_code: 0, stdout: ok }]);
  await waitForCdp(s.exec, Date.now() + 60_000);
  expect(s.calls).toEqual(['probe', 'chromium', 'probe']);
  // Wedged again after the restart: the create fails at once, with Chromium's last line.
  s = scripted([{ exit_code: 6, stdout: seen({ state: 'wedged' }) }, { exit_code: 6, stdout: seen({ state: 'wedged', said: 'ERROR:gpu_init.cc(1)] stuck' }) }]);
  let err = await waitForCdp(s.exec, Date.now() + 60_000).catch((e) => e as Error);
  expect(s.calls).toEqual(['probe', 'chromium', 'probe']);
  expect((err as Error).message).toBe(`Chromium runs but its DevTools port did not answer for ${CDP_WEDGED_MS / 1000} s, even after Chromium was started again; Chromium's last line: ERROR:gpu_init.cc(1)] stuck`);
  // Held, then gone: each is acted on once, on its own.
  s = scripted([{ exit_code: 3, stdout: seen({ state: 'held', own: true }) }, { exit_code: 5, stdout: seen({ state: 'absent', chromium: false }) }, { exit_code: 0, stdout: ok }]);
  await waitForCdp(s.exec, Date.now() + 60_000);
  expect(s.calls).toEqual(['probe', 'proxy', 'probe', 'chromium', 'probe']);
  // A probe that ran out says 'absent' as what it saw last: not acted on (only its exit is).
  s = scripted([{ exit_code: 1, stdout: seen({ state: 'absent', chromium: false, restored: false }) }, { exit_code: 0, stdout: ok }]);
  await waitForCdp(s.exec, Date.now() + 60_000);
  expect(s.calls).toEqual(['probe', 'probe']);
  // Restored, its Chromium waiting on the disk the whole time: the restored deadline (0.5 s here)
  // never comes; the wait's own deadline does, and says the guest waited.
  s = scripted(Array.from({ length: 20 }, () => ({ exit_code: 1, ms: 600, stdout: seen({ state: 'starting', stalledMs: 600, waited: ['chromium', 'jbd2/vda-8'] }) })));
  const t0 = Date.now();
  err = await waitForCdp(s.exec, t0 + 4_000, { restoredTimeoutMs: 1_500, probeWaitMs: 1_000 }).catch((e) => e as Error);
  expect(Date.now() - t0).toBeGreaterThanOrEqual(4_000);
  expect((err as Error).message).toMatch(/^Chromium did not answer on its CDP endpoint in time \(its process runs, but its DevTools port does not answer; the guest waited on its disk for [3-4] s \(chromium, jbd2\/vda-8\)\)$/);
  // The same guest not waiting on its disk fails at the restored deadline.
  s = scripted(Array.from({ length: 20 }, () => ({ exit_code: 1, ms: 600, stdout: seen({ state: 'starting' }) })));
  const t1 = Date.now();
  err = await waitForCdp(s.exec, t1 + 4_000, { restoredTimeoutMs: 1_500, probeWaitMs: 1_000 }).catch((e) => e as Error);
  expect(Date.now() - t1).toBeLessThan(3_000);
  expect((err as Error).message).toBe('Chromium did not answer on its CDP endpoint within 2 s of its start (its process runs, but its DevTools port does not answer)');
}, 20_000);
