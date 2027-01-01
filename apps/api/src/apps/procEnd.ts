// How a command that runs on its own in a VM ended, and what it printed (platform.ts cmdEnd).
import type { ProcLogs } from '../invmAgent';

/** After the program has ended, for its last words. Longer only when it left something behind that holds its output open. */
export const DRAIN = { maxMs: 2_000, everyMs: 100 };
export const NOT_READ = '[its output could not be read]\n';
export const ONE_LINE = '[the output is not shown: it is one line, too long to keep whole]\n';

/**
 * Null while it runs. `lost`: the VM knows nothing of it.
 *
 * What is returned begins at the beginning or at a line, never within one: the VM keeps the last 256 KiB, and the half
 * of a secret that a cut leaves is not found when secrets are taken out.
 */
export async function procEnd(read: (limit: number) => Promise<ProcLogs>): Promise<null | { lost: string } | { exitCode: number; timedOut: boolean; output: string }> {
  const end = await read(1);
  if (!end.ok) return { lost: end.error ?? 'its VM knows nothing of it' };
  if (end.running) return null;
  const said = (output: string) => ({ exitCode: end.exit_code, timedOut: !!end.timed_out, output });
  // How it ended is known from here on, whatever becomes of its output.
  try {
    let now = end;
    for (const until = Date.now() + DRAIN.maxMs; now.ok && now.drained !== true && Date.now() < until;) {
      await Bun.sleep(DRAIN.everyMs);
      now = await read(1);
    }
    const all = await read(1024 * 1024);
    if (!all.ok) return said(NOT_READ);
    const text = all.stdout.toString('utf8');
    if (!all.stdout_dropped) return said(text);
    const cut = text.search(/[\r\n]/);
    return said(cut < 0 ? ONE_LINE : text.slice(cut + 1));
  } catch { return said(NOT_READ); }
}
