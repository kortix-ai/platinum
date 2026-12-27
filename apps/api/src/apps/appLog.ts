// What an app itself printed, read in its VM.
import { RpcReplyTooLarge, execInvm } from '../invmAgent';
import { APP_LOG, LOG_WINDOWS, appLogEnd, appTailArgv, type AppLogEnd } from '../sandboxLogs';

/** The guest answered, and could not read the log. */
export class AppLogUnreadable extends Error {}

/** The end of an app's log; null = there is none. One that cannot be read throws. */
export async function readAppLog(vm: string, lines: number, timeoutMs: number): Promise<AppLogEnd | null> {
  for (const window of LOG_WINDOWS) {
    let r: Awaited<ReturnType<typeof execInvm>>;
    try { r = await execInvm(vm, appTailArgv(APP_LOG, lines, window), timeoutMs); }
    catch (e) {
      if (e instanceof RpcReplyTooLarge && window !== LOG_WINDOWS.at(-1)) continue;
      throw e;
    }
    // An image without a shell can still have `tail`, which does not say whether there is more.
    if (r.exit_code === 127) {
      r = await execInvm(vm, ['tail', '-n', String(lines), APP_LOG], timeoutMs);
      if (!r.error && !r.exit_code) return { text: r.stdout ?? '', truncated: (r.stdout ?? '').split('\n').length > lines };
    }
    try { return appLogEnd(r); }
    catch (e) { throw new AppLogUnreadable((e as Error).message); }
  }
  throw new Error('unreachable');
}
