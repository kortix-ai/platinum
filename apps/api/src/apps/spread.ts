// Which of an app's VMs a visitor's request goes to. No I/O: the route says
// what each VM was last known to be, and this process what it has open to each.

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
