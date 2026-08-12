import { dlopen, FFIType, ptr, type DynamicLibrary } from 'bun:ffi';

type NotifyLibrary = DynamicLibrary<{
  sd_notify: { args: [typeof FFIType.int, typeof FFIType.ptr]; returns: typeof FFIType.int };
}>;

type WatchdogDeps = {
  notify?: (state: string) => number;
  probe?: () => Promise<boolean>;
  setInterval?: typeof globalThis.setInterval;
  clearInterval?: typeof globalThis.clearInterval;
};

let library: NotifyLibrary | null = null;
let watchdogTimer: ReturnType<typeof setInterval> | null = null;

function notifySystemd(state: string): number {
  library ??= dlopen('libsystemd.so.0', {
    sd_notify: { args: [FFIType.int, FFIType.ptr], returns: FFIType.int },
  });
  const message = Buffer.from(`${state}\0`);
  return library.symbols.sd_notify(0, ptr(message));
}

export function watchdogIntervalMs(env: NodeJS.ProcessEnv = process.env): number | null {
  if (!env.NOTIFY_SOCKET) return null;
  if (env.WATCHDOG_PID && Number(env.WATCHDOG_PID) !== process.pid) return null;
  const watchdogUsec = Number(env.WATCHDOG_USEC ?? 0);
  if (!Number.isFinite(watchdogUsec) || watchdogUsec <= 0) return null;
  // systemd recommends notifying every half interval. One third leaves room for
  // a slow self-probe without making a single transient consume the full bound.
  return Math.max(1_000, Math.floor(watchdogUsec / 3_000));
}

async function privateHealthProbe(port: number): Promise<boolean> {
  try {
    const response = await fetch(`http://127.0.0.1:${port}/`, {
      signal: AbortSignal.timeout(4_000),
    });
    if (!response.ok) return false;
    const body = await response.json() as { status?: string };
    return body.status === 'ok';
  } catch {
    return false;
  }
}

/**
 * Arm systemd's process watchdog only after this exact blue/green color can
 * answer its private DB-backed health probe. A bare event-loop timer is not
 * enough: the known CP wedge kept the process alive while its request path was
 * unserving. Each WATCHDOG pulse therefore depends on a successful loopback
 * request through Bun.serve and Postgres.
 */
export async function startSystemdWatchdog(healthPort: number, deps: WatchdogDeps = {}): Promise<void> {
  const intervalMs = watchdogIntervalMs();
  if (intervalMs === null) return;
  if (!healthPort) throw new Error('systemd watchdog requires PT_HEALTH_PORT');

  const notify = deps.notify ?? notifySystemd;
  const probe = deps.probe ?? (() => privateHealthProbe(healthPort));
  const schedule = deps.setInterval ?? globalThis.setInterval;
  const cancel = deps.clearInterval ?? globalThis.clearInterval;
  let probing = false;

  const pulse = async (ready = false): Promise<boolean> => {
    if (probing) return false;
    probing = true;
    try {
      if (!(await probe())) return false;
      const state = ready
        ? 'READY=1\nWATCHDOG=1\nSTATUS=Serving; private DB health is responsive'
        : 'WATCHDOG=1\nSTATUS=Serving; private DB health is responsive';
      if (notify(state) < 0) throw new Error('sd_notify failed');
      return true;
    } finally {
      probing = false;
    }
  };

  if (!(await pulse(true))) throw new Error('systemd watchdog initial private health probe failed');
  watchdogTimer = schedule(() => {
    void pulse().then((ok) => {
      if (!ok) console.warn('[watchdog] private DB health failed; withholding systemd pulse');
    }).catch((error) => console.warn('[watchdog] pulse failed; withholding systemd pulse:', error));
  }, intervalMs);
  // This timer is supervision only and must not keep an otherwise drained
  // process resident.
  watchdogTimer.unref?.();
  console.log(`[watchdog] armed: private health every ${intervalMs}ms`);

  // Exposed through the closure below for graceful shutdown.
  stopSystemdWatchdog = () => {
    if (watchdogTimer) cancel(watchdogTimer);
    watchdogTimer = null;
    try { notify('STOPPING=1\nSTATUS=Draining'); } catch {}
  };
}

export let stopSystemdWatchdog = (): void => {};
