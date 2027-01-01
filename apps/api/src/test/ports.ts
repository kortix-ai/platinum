// Fixed local ports for tests that hand a port to a program they spawn (Chromium's
// --remote-debugging-port, the CDP proxy's PT_PROXY_PORT), where port 0 is not an option.
//
// api-unit runs test files in parallel processes (scripts/test-files.sh). Each browser e2e file
// used to pick its own random base in 21000-29000 and count up from it without asking anyone, so
// two files could pick the same port: the second proxy died with EADDRINUSE, and its client
// talked to the other file's guest (a full-access Chromium answered a navigation the restricted
// one refuses; an agent saw another guest's screencast stop).
//
// claimPorts(n) hands out n consecutive ports that no other process using it holds: each port is
// claimed with an exclusive lock file (O_EXCL) under one shared directory, the claim is checked
// by binding the port, and the locks go when the process exits. A lock whose process is gone is
// taken over.
import { closeSync, mkdirSync, openSync, readFileSync, unlinkSync, writeSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/** Below Linux's ephemeral range (32768-60999): a client socket of a test running beside this one
 *  takes its local port from that range. */
export const PORT_LO = 21000;
export const PORT_HI = 32000;

const DIR = process.env.PT_TEST_PORT_DIR ?? join(tmpdir(), 'pt-test-ports');
const held = new Set<number>();
let hooked = false;

function release(port: number) {
  if (!held.delete(port)) return;
  try { unlinkSync(join(DIR, String(port))); } catch { /* already gone */ }
}

function alive(pid: number) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === 'EPERM'; }
}

/** Takes the lock file for `port`, or false when a live process holds it. */
function lock(port: number): boolean {
  const f = join(DIR, String(port));
  for (let i = 0; i < 2; i++) {
    try {
      const fd = openSync(f, 'wx');
      writeSync(fd, String(process.pid));
      closeSync(fd);
      held.add(port);
      return true;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
      let owner = 0;
      try { owner = Number(readFileSync(f, 'utf8')); } catch { continue; }
      // A lock being written has no pid yet: a live claim, not a stale one.
      if (owner === 0 || alive(owner)) return false;
      try { unlinkSync(f); } catch { /* another process took it over first */ }
    }
  }
  return false;
}

/** True when nothing listens on 127.0.0.1:`port` (a bind succeeds). */
export function bindable(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const s = createServer();
    s.once('error', () => resolve(false));
    s.listen({ port, host: '127.0.0.1', exclusive: true }, () => s.close(() => resolve(true)));
  });
}

/** `n` consecutive ports, the first returned, held by this process until it exits (or `free`).
 *  `start` fixes the first candidate (tests); otherwise it is random in [PORT_LO, PORT_HI). */
export async function claimPorts(n: number, start?: number): Promise<number> {
  mkdirSync(DIR, { recursive: true });
  if (!hooked) { hooked = true; process.on('exit', () => { for (const p of [...held]) release(p); }); }
  const span = PORT_HI - PORT_LO - n;
  let base = start ?? PORT_LO + Math.floor(Math.random() * span);
  for (let tries = 0; tries < 400; tries++, base = PORT_LO + ((base - PORT_LO + n) % span)) {
    const got: number[] = [];
    let ok = true;
    for (let p = base; p < base + n && ok; p++) {
      if (held.has(p) || !lock(p)) ok = false;
      else got.push(p);
    }
    for (let p = base; p < base + n && ok; p++) ok = await bindable(p);
    if (ok) return base;
    for (const p of got) release(p);
  }
  throw new Error(`claimPorts(${n}): no ${n} free consecutive ports in ${PORT_LO}-${PORT_HI}`);
}

/** Gives back ports a test no longer needs. */
export function freePorts(base: number, n: number) {
  for (let p = base; p < base + n; p++) release(p);
}
