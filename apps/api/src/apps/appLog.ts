// What an app itself printed, read in its VM.
import { execInvm } from '../invmAgent';
import { APP_LOG, appLogEnd, appTailArgv, type AppLogEnd } from '../sandboxLogs';

/** The guest answered, and could not read the log. */
export class AppLogUnreadable extends Error {}

/** The end of an app's log. One that is not there is empty; one that cannot be read throws. */
export async function readAppLog(vm: string, lines: number, timeoutMs: number): Promise<AppLogEnd> {
  let r = await execInvm(vm, appTailArgv(APP_LOG, lines), timeoutMs);
  // An image without a shell can still have `tail`.
  if (r.exit_code === 127) r = await execInvm(vm, ['tail', '-n', String(lines + 1), APP_LOG], timeoutMs);
  try { return appLogEnd(r, lines) ?? { text: '', truncated: false }; }
  catch (e) { throw new AppLogUnreadable((e as Error).message); }
}
