// Which ports the programs in an app's VM listen on, for a health check that nothing answers: an app set to 3000 whose
// program listens on 80 is told so, rather than that something is wrong. And for the ports that no health check asks.
import { execInvm } from '../invmAgent';
import type { ReleaseConfig } from './schema';

/** `open`: a visitor can be sent there. `local`: only from inside the VM (127.0.0.1). */
export type Listening = { open: number[]; local: number[] };

/** From /proc/net/tcp and tcp6: `sl local_address rem_address st …`, the address in hex and st 0A for one that listens. */
export function listeningIn(table: string): Listening {
  const open = new Set<number>(), local = new Set<number>();
  for (const line of table.split('\n')) {
    const [, at = '', , state] = line.trim().split(/\s+/), [address = '', port = ''] = at.split(':');
    if (state !== '0A') continue;
    // Each four bytes the other way round: 127.0.0.1 is 0100007F, also at the end of an IPv4 address in IPv6.
    (/^(0{24}01000000|(0{16}FFFF0000)?[0-9A-F]{6}7F)$/i.test(address) ? local : open).add(parseInt(port, 16));
  }
  return { open: [...open], local: [...local] };
}

/** What listens in this VM now; null when it does not say, as an image without `cat` does not. */
export async function readListening(vm: string): Promise<Listening | null> {
  try {
    // Not its exit code: without IPv6 there is no second file, and the first was printed.
    const { stdout } = await execInvm(vm, ['cat', '/proc/net/tcp', '/proc/net/tcp6'], 5000);
    return stdout ? listeningIn(stdout) : null;
  } catch { return null; }
}

/** The one other port the app can be reached on, when nothing answers on its main one. Null when something is on that, or when there are several: which is the app's is not to be guessed. One that the app has beside the main one is known, and is not it. */
export function listensInstead(on: Listening | null, cfg: Pick<ReleaseConfig, 'port' | 'ports'>): number | null {
  if (!on || [...on.open, ...on.local].includes(cfg.port)) return null;
  const [only, ...more] = on.open.filter((port) => !Object.values(cfg.ports ?? {}).includes(port));
  return only !== undefined && !more.length ? only : null;
}

/** What a release's log says of the app's other ports that no visitor can reach; null when there are none. Nothing is said when the main port is closed too: then the app is not up, and that is another matter. */
export function notListening(on: Listening | null, cfg: Pick<ReleaseConfig, 'port' | 'ports'>): string | null {
  if (!on?.open.includes(cfg.port)) return null;
  return Object.entries(cfg.ports ?? {}).filter(([, port]) => !on.open.includes(port)).map(([name, port]) => (on.local.includes(port)
    ? `\n[ports] The app listens on port ${port} (${name}) only for its own VM (127.0.0.1), so nobody can reach it there. Have it listen on 0.0.0.0.\n`
    : `\n[ports] Nothing listened on port ${port} (${name}) when the release had gone live. Have the app listen on it, or change the port.\n`)).join('') || null;
}
