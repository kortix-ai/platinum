// How big an app's VM is, and how small it may be.
import { sandboxSpecMin } from '../config';

export type Size = { cpu: number; ram_mb: number; disk_gb: number };
type Field = keyof Size;
const FIELDS: Record<Field, { name: string; unit: string; of?: string }> = {
  cpu: { name: 'CPU', unit: 'vCPU' }, ram_mb: { name: 'memory', unit: 'MB', of: ' of memory' }, disk_gb: { name: 'disk', unit: 'GB', of: ' of disk' },
};
/** An app that names no size gets this one. */
const USUAL: Size = { cpu: 1, ram_mb: 512, disk_gb: 2 };

/**
 * The least an app can have, whatever smaller sandbox the platform allows. Memory: our
 * own services take about 120 MB of the guest. At 256 one with a small idle Node or Python server ran
 * out; 320 was the least that did not. Disk: a VM's is never smaller than its image's, so less would
 * only be counted, not given.
 */
const LEAST: Size = { cpu: 1, ram_mb: 384, disk_gb: 2 };

/** LEAST, or the platform's floor for every sandbox (limits.min_*) where that is higher. */
export function smallest(): Size {
  const m = sandboxSpecMin();
  return { cpu: Math.max(LEAST.cpu, m.cpu), ram_mb: Math.max(LEAST.ram_mb, m.ramMb), disk_gb: Math.max(LEAST.disk_gb, m.diskGb) };
}

export function vmSize(s: { [f in Field]?: number | null }): Size {
  const min = smallest();
  const of = (f: Field) => s[f] ?? Math.max(USUAL[f], min[f]);
  return { cpu: of('cpu'), ram_mb: of('ram_mb'), disk_gb: of('disk_gb') };
}

/** The refusal of a size no VM may have, or null. What it does not name is not looked at. */
export function tooSmall(s: { [f in Field]?: number | null }) {
  const min = smallest();
  for (const f of Object.keys(FIELDS) as Field[]) {
    const n = s[f];
    if (n != null && n < min[f]) {
      return { error: `${f} is ${n}, but an app needs at least ${min[f]} ${FIELDS[f].unit}${FIELDS[f].of ?? ''}`, code: 'spec_below_minimum', field: f, requested: n, minimum: min[f] };
    }
  }
  return null;
}

/** What to change when a VM was refused for its size, from the refusal's body. */
export function sizeHint(b: any): string | null {
  const f = FIELDS[b?.field as Field];
  const to = b?.minimum ? `at least ${b.minimum}` : b?.cap ? `at most ${b.cap}` : null;
  return f && to ? `Set the app's ${f.name} (${b.field}) to ${to} ${f.unit}, then deploy again.` : null;
}
