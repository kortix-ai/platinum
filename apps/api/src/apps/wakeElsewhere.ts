// A visit to an app that sleeps on a host which will not start it again: one that is silent, or takes no VM.
//
// A sleeping VM is woken by its own host's edge: the visit reaches it, and it asks for the start
// (apps/edge/src/autoResume.ts). A silent host asks for nothing, and the monitor leaves the app asleep, because the
// next request is to wake it (monitor.ts). The edge of a host that takes no VM does ask, but the VM comes up on
// another host, and an edge may only see its own host's. So the control plane asks here, as that host would: the same
// route judges the app, its credit and its limits, and starts the VM elsewhere from the copy stored when it fell
// asleep. Without such a copy it refuses, and the app is given a new VM once its host is given up.
import { and, eq, isNull, sql } from 'drizzle-orm';
import { DEFAULT_RESUME_MS, isDeadState, REFUSED_COOLDOWN_MS } from '../../../edge/src/autoResume';
import type { AuthCtx } from '../auth';
import { db } from '../db/client';
import { sandboxes } from '../db/schema';
import { forgetPreviewRoute } from '../previewRouteCache';
import { SANDBOX_STATE_BACKSTOP_MS, waitForSandboxEvent } from '../sandboxEvents';
import { loopback, refusalText } from './loopback';

/** By VM: one wake for all who visit meanwhile. One that failed answers for a while too, since anyone can visit as often as they like. */
const wakes = new Map<string, Promise<boolean>>();

/** Wake a sleeping app's VM on another host than its own. Whether it runs; a visitor who leaves is told at once that it does not, and the wake goes on for the others. */
export function wakeElsewhere(id: string, visitor?: AbortSignal): Promise<boolean> {
  if (visitor?.aborted) return Promise.resolve(false);
  const wake = wakes.get(id) ?? begin(id);
  if (!visitor) return wake;
  return new Promise<boolean>((up) => {
    const left = () => up(false);
    visitor.addEventListener('abort', left, { once: true });
    // A connection can stay open for days after it.
    void wake.then((ok) => { visitor.removeEventListener('abort', left); up(ok); });
  });
}

function begin(id: string): Promise<boolean> {
  const start = Date.now(), said = (what: string) => console.log(`[app-wake] ${id}: ${what} after ${Date.now() - start} ms`);
  const wake = attempt(id).then(
    (failed) => { said(failed ?? 'runs on another host'); return failed === null; },
    (e) => { said(String(e?.message ?? e)); return false; },
  );
  wakes.set(id, wake);
  void wake.then((up) => {
    if (up) { forgetPreviewRoute(id); wakes.delete(id); }
    else setTimeout(() => wakes.delete(id), REFUSED_COOLDOWN_MS).unref();
  });
  return wake;
}

/** null once it runs, else why it does not. */
async function attempt(id: string): Promise<string | null> {
  const by = Date.now() + DEFAULT_RESUME_MS;
  const row = async () => (await db.select({ state: sandboxes.state, hostId: sandboxes.hostId, moved: sql<string | null>`${sandboxes.metadata}->>'migratingSince'` }).from(sandboxes)
    .where(and(eq(sandboxes.id, id), isNull(sandboxes.deletedAt))).limit(1))[0];
  const { sandboxesRoute } = await import('../api/sandboxes');
  const was = await row(), asHost = { role: 'host', hostId: was?.hostId } as AuthCtx;
  // It can take longer than a visitor waits: it lets a stop, or the upload of the copy, finish first.
  const r = await Promise.race([loopback(sandboxesRoute, asHost, 'POST', `/${id}/resume`), Bun.sleep(DEFAULT_RESUME_MS)]);
  // One already under way is waited for like our own.
  if (r && r.status >= 400 && r.body?.code !== 'in_progress') return `not woken (${r.status} ${r.body?.code ?? ''}): ${refusalText(r)}`;
  let moving = false;
  while (Date.now() < by) {
    const vm = await row();
    if (vm?.state === 'running') return null;
    if (!vm || isDeadState(vm.state)) return `not woken: it is ${vm?.state ?? 'gone'}`;
    // A good move passes `stopped` twice: on its own host before it begins, which writes `migratingSince` (migration.ts),
    // and on the other one once it is there. On its own after it began, it failed.
    moving ||= vm.state === 'migrating' || vm.moved !== was?.moved;
    if (moving && vm.state === 'stopped' && vm.hostId === was?.hostId) return 'not woken: the move to another host failed';
    await waitForSandboxEvent(id, SANDBOX_STATE_BACKSTOP_MS);
  }
  return 'still not running';
}
