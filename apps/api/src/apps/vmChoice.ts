// Which of the VMs that serve an app a command runs in, or a log is read from.
//
// A caller may name one, by the id GET /v1/apps/:id lists it under (`vms`), the
// id its sandbox has everywhere else. Only a VM that serves can be named: what a
// key may do in it is judged by what the live release mounts (api/apps.ts).
import type { ServingVm } from './serving';
import type { AppRow } from './state';

/**
 * The one that was named, or null; without a name one that runs and is well, else one that runs, else any. The one
 * the app's own row names comes first among equals, so that two looks in a row are at the same VM.
 */
export function chooseVm(vms: ServingVm[], a: Pick<AppRow, 'currentSandboxId'>, named?: string): ServingVm | null {
  if (named !== undefined) return vms.find((v) => v.id === named) ?? null;
  const up = vms.filter((v) => v.state === 'running'), well = up.filter((v) => v.health === 'healthy');
  const from = [well, up, vms].find((of) => of.length) ?? [];
  return from.find((v) => v.id === a.currentSandboxId) ?? from[0] ?? null;
}
