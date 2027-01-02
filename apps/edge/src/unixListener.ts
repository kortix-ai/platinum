// A listener on a unix socket, and its file. Bun removes the file when the listener is stopped. A process that ends any
// other way leaves it, and then nothing can listen at that path again. Such a leftover is replaced here, and only that:
// never the file of a process that still runs, whether it answers, hangs or is just starting. That takes two looks: one
// that hangs with a full queue refuses connections as if it were gone, and the kernel's list of open sockets has only
// this network namespace's.
import { lstatSync, readFileSync, renameSync, unlinkSync } from 'node:fs';

/** How often to look for a leftover that nobody else is replacing: about 1 s in all. */
const TRIES = 10;

type Listener = { stop(force?: boolean): unknown };

/** A listener at `path`, made by `bind`. Throws what `bind` throws, also when somebody else has the path. */
export async function listenUnix(path: string, bind: (path: string) => Listener): Promise<Listener> {
  let at = path, listener: Listener;
  for (let tries = 1; ; tries++) {
    try { listener = bind(at = path); break; } catch (e: any) {
      if (e?.code !== 'EADDRINUSE') throw e;
      const there = await whoIsAt(path);
      if (there === 'somebody') throw e;
      // Its process took it away since: it stopped while this one started. The path is free, or the next one's.
      if (there === 'nobody') {
        if (tries === TRIES) throw e;
        continue;
      }
      // Listen under a name of its own, look who else is there, then take the leftover's place in one step. In this
      // order: of two that start at once, at least one sees the other and steps back.
      at = `${path}.${crypto.randomUUID().slice(0, 8)}`;
      listener = bind(at);
      if (!somebodyElseHas(path, at)) {
        try { renameSync(at, path); } catch (failed) { listener.stop(true); throw failed; }
        console.log(`[edge] replaced ${path}: the process that listened there is gone`);
        break;
      }
      // Both may have stepped back, and then nobody listens: look again, each after a time of its own. Whoever has
      // the path by then answers, or is still in the list after the last look.
      listener.stop(true);
      if (tries === TRIES) throw e;
      await Bun.sleep(20 + Math.random() * 180);
    }
  }
  const own = inodeOf(path);
  return {
    stop(force) {
      if (inodeOf(path) !== own) return;   // another listener's by now: leave both to the end of the process
      if (at !== path) unlinkSync(path);
      listener.stop(force);                // Bun removes the file at `at`, whoever's it is
    },
  };
}

/** What is at `path`: nothing, a socket that takes no connections (a leftover, perhaps), or anything else. */
async function whoIsAt(path: string): Promise<'nobody' | 'leftover' | 'somebody'> {
  const file = lstatSync(path, { throwIfNoEntry: false });
  if (!file) return 'nobody';
  if (!file.isSocket()) return 'somebody';
  return Bun.connect({ unix: path, socket: { data() {} } }).then((s) => { s.end(); return 'somebody'; },
    (e) => e?.code === 'ECONNREFUSED' ? 'leftover' : e?.code === 'ENOENT' ? 'nobody' : 'somebody');
}

/** Whether some process has a socket open at `path`, or at a name of its own beside it (listenUnix), `me` aside. Where
 *  the kernel's list cannot be read, somebody may. */
function somebodyElseHas(path: string, me: string): boolean {
  try { return readFileSync('/proc/net/unix', 'utf8').split('\n').some((l) => {
    const at = l.indexOf(` ${path}`);
    return at >= 0 && /^(\.[0-9a-f]{8})?$/.test(l.slice(at + 1 + path.length)) && !l.endsWith(` ${me}`);
  }); } catch { return true; }
}

const inodeOf = (path: string): number | undefined => lstatSync(path, { throwIfNoEntry: false })?.ino;
