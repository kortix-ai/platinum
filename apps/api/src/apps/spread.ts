// Which of an app's VMs a visitor's request goes to. No I/O: the route says
// what each VM was last known to be, and this process what it has open to each
// and which it could not reach just now.

/** `well`: its last health check passed, and nothing was done to it since. */
export type Spreadable = { sbxId: string; state: string | null; well: boolean };

/**
 * The VMs to choose from. One that is down is out while another is up. One that
 * is up but fails its check is out while at least half of the app's VMs pass:
 * past that the cause is likely their load, which taking more of them out would
 * only add to. When nothing is left to choose from, all of them are.
 */
export function eligible<V extends Spreadable>(vms: V[]): V[] {
  if (vms.length <= 1) return vms;
  const up = vms.filter((v) => v.state === 'running');
  const well = up.filter((v) => v.well);
  if (well.length && well.length * 2 >= vms.length) return well;
  return up.length ? up : vms;
}

/** The less busy of two taken at random: close to even, without every visitor going to the one that is least busy at that moment. */
export function pick<V extends { sbxId: string }>(vms: V[], openTo: (sbxId: string) => number, random: () => number = Math.random): V {
  if (vms.length === 1) return vms[0]!;
  const a = Math.floor(random() * vms.length);
  const b = (a + 1 + Math.floor(random() * (vms.length - 1))) % vms.length;
  return openTo(vms[b]!.sbxId) < openTo(vms[a]!.sbxId) ? vms[b]! : vms[a]!;
}

/** How long this process sends an app's visitors elsewhere after it could not reach one of its VMs. The monitor's next look says more. */
export const SHUN_MS = 10_000;
const SHUNNED_MAX = 10_000;
/** By VM, and by VM and port. */
const shunned = new Map<string, number>();
/**
 * With `port`, nothing listens on that one: a VM whose second port is closed goes on being chosen for its main one.
 * Without, it is the VM or its host that cannot be reached, on any port.
 */
export function shun(sbxId: string, port?: number, now = Date.now()): void {
  if (shunned.size >= SHUNNED_MAX) {
    for (const [id, until] of shunned) if (until <= now) shunned.delete(id);
    if (shunned.size >= SHUNNED_MAX) shunned.clear();
  }
  shunned.set(port === undefined ? sbxId : `${sbxId}:${port}`, now + SHUN_MS);
}
/** Test seam. */
export const __forgetShunnedForTests = (): void => shunned.clear();
export function isShunned(sbxId: string, port: number, now = Date.now()): boolean {
  return [sbxId, `${sbxId}:${port}`].some((key) => {
    const until = shunned.get(key);
    if (until !== undefined && until <= now) shunned.delete(key);
    return until !== undefined && until > now;
  });
}
