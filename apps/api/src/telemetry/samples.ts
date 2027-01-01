// What each VM of an app uses, a row a minute: the samples its host reports
// anyway (apps/monitor.ts reads them). Nothing more is measured for it.
import { offer } from './client';
import { telemetryOn } from './store';

/** What liveUtil() (api/sandboxes.ts) says of one VM. */
export type Used = { id: string; cpu_pct: number | null; mem_used_mb: number | null; mem_limit_mb: number | null; disk_used_mb: number | null; disk_avail_bytes: number | null };

const MIN = 60_000;
/** The apps sampled in `minute`. One minute's: it never holds more than the apps there are. */
let minute = 0;
const done = new Set<string>();

/** Whether this app is still to be sampled this minute. Says so once. */
export function sampleDue(app: string, now: Date): boolean {
  if (!telemetryOn()) return false;
  const at = Math.floor(now.getTime() / MIN);
  if (at !== minute) { minute = at; done.clear(); }
  if (done.has(app)) return false;
  done.add(app);
  return true;
}

/** The disk's numbers come from inside the VM: one the column cannot hold is left out, and does not cost others their rows. */
const whole = (n: number | null): number | null => (n !== null && n >= 0 && n <= 2 ** 32 - 1 ? Math.round(n) : null);

/** Hand over what these VMs of one release use now. What a VM does not report is null, and not zero. */
export function offerSamples(app: { orgId: string; id: string }, release: number, now: Date, vms: Used[]): void {
  offer('samples', vms.map((u) => {
    const used = whole(u.disk_used_mb), free = u.disk_avail_bytes === null ? null : whole(u.disk_avail_bytes / 2 ** 20);
    return {
      org_id: app.orgId, app_id: app.id, minute: new Date(Math.floor(now.getTime() / MIN) * MIN).toISOString(), sandbox_id: u.id, release,
      cpu_pct: u.cpu_pct !== null && u.cpu_pct >= 0 ? u.cpu_pct : null, mem_mb: whole(u.mem_used_mb), mem_limit_mb: whole(u.mem_limit_mb),
      disk_used_mb: used, disk_total_mb: used === null || free === null ? null : whole(used + free),
    };
  }));
}
