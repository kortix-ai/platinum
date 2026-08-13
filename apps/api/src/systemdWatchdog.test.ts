import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { startSystemdWatchdog, stopSystemdWatchdog, watchdogIntervalMs } from './systemdWatchdog';

describe('systemd watchdog', () => {
  test('is disabled unless systemd supplies both notify socket and watchdog interval', () => {
    expect(watchdogIntervalMs({} as NodeJS.ProcessEnv)).toBeNull();
    expect(watchdogIntervalMs({ NOTIFY_SOCKET: '/run/x' } as NodeJS.ProcessEnv)).toBeNull();
  });

  test('uses one third of the systemd interval', () => {
    expect(watchdogIntervalMs({ NOTIFY_SOCKET: '/run/x', WATCHDOG_USEC: '30000000' } as NodeJS.ProcessEnv)).toBe(10_000);
  });

  test('the deployed unit requires application readiness and DB-backed watchdog pulses', () => {
    const unit = readFileSync(resolve(import.meta.dir, '../../../infra/systemd/platinum-control-plane@.service'), 'utf8');
    expect(unit).toContain('Type=notify');
    expect(unit).toContain('NotifyAccess=main');
    expect(unit).toContain('WatchdogSec=30s');
  });

  test('notifies readiness only after a successful probe and withholds failed pulses', async () => {
    const prior = { ...process.env };
    process.env.NOTIFY_SOCKET = '/run/test-notify';
    process.env.WATCHDOG_USEC = '30000000';
    delete process.env.WATCHDOG_PID;
    const states: string[] = [];
    const scheduled: Array<() => void> = [];
    let healthy = true;
    try {
      await startSystemdWatchdog(3101, {
        notify: (state) => { states.push(state); return 1; },
        probe: async () => healthy,
        setInterval: ((fn: () => void) => { scheduled.push(fn); return { unref() {} } as any; }) as any,
        clearInterval: (() => {}) as any,
      });
      expect(states[0]).toContain('READY=1');
      healthy = false;
      scheduled[0]();
      await Bun.sleep(0);
      expect(states).toHaveLength(1);
    } finally {
      stopSystemdWatchdog();
      process.env = prior;
    }
  });
});
