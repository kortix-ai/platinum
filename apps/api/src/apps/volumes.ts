// The volumes an app mounts: what POST and PATCH /v1/apps accept, and the
// scopes a caller and a release need for them.
//
// An app's mounts are a subset of a sandbox's (vol/mounts.ts
// parseSandboxVolumes): a guest path, a volume, read_only and subdir. A deploy
// is blue-green: the new release's VM boots and mounts while the old one still
// serves. So a writable mount must be of a shared (sharedfs) volume, which two
// VMs can hold at once. Any volume may be mounted read-only.
//
// Stored by volume id, never by name: a rename must not change what the next
// release or a rollback mounts.
import type { AuthCtx } from '../auth';
import { mayChangeApp, scopedApps } from '../appScope';
import { orgVolumesEnabled, volLimits } from '../config';
import { canonicalJson } from '../idempotency';
import { mountScopeAllowed, parseSandboxVolumes, privateMountRefusal, type MountSpec } from '../vol/mounts';
import { VolPathError, apiPath } from '../vol/paths';
import { resolveVolume } from '../vol/service';
import { isSharedfs } from '../vol/sharedfs';
import { VolConflict } from '../vol/volConflict';
import { scopedVolumeIds } from '../volumeScope';
import type { AppVolumesMap } from './schema';
import type { AppRow } from './state';

type Tx = Parameters<typeof resolveVolume>[2];

/** A request's volumes refused: answer with this status and body. */
export class AppVolumeRefusal extends Error {
  constructor(public status: 400 | 403 | 404 | 409, public body: { error: string; code: string; [k: string]: unknown }) { super(body.error); }
}

const APP_MOUNT_FIELDS = new Set(['volume', 'read_only', 'subdir']);
const invalid = (error: string) => new AppVolumeRefusal(400, { error, code: 'invalid_volume_mount' });

/**
 * The mounts a request's `volumes` names: `{"/data": {"volume", "read_only",
 * "subdir"}}` or `{"/data": "<volume>"}`. null or {} is none. A sandbox mount's
 * other options (exclusive, ref, share, required...) do not apply to an app's
 * releases and are refused by name, as is the sandbox API's legacy array form.
 */
export function parseAppVolumes(raw: unknown): MountSpec[] {
  if (raw === undefined || raw === null) return [];
  if (typeof raw !== 'object' || Array.isArray(raw)) throw invalid('volumes must be an object keyed by mount path: {"/data": {"volume": "<name>"}}');
  for (const [path, e] of Object.entries(raw as Record<string, unknown>)) {
    if (!e || typeof e !== 'object' || Array.isArray(e)) continue; // a name, or parseSandboxVolumes says what is wrong
    const other = Object.keys(e).find((k) => !APP_MOUNT_FIELDS.has(k));
    if (other) throw invalid(`volumes["${path}"].${other} is not supported on apps; an app mount takes volume, read_only and subdir`);
  }
  try { return parseSandboxVolumes(raw); }
  catch (e) {
    if (e instanceof VolPathError) throw invalid(e.message);
    if (e instanceof VolConflict) throw new AppVolumeRefusal(e.status === 404 ? 404 : e.status === 403 ? 403 : 400, { error: e.message, code: e.code, ...e.extra });
    throw e;
  }
}

/** A stored map as the specs scope checks read. */
const specsOf = (volumes: AppVolumesMap | null | undefined): Array<{ readOnly: boolean }> =>
  Object.values(volumes ?? {}).map((m) => ({ readOnly: m.read_only === true }));

/**
 * The scope mounting these volumes needs, as sandbox create grades it:
 * volumes:write when any is writable, volumes:read when all are read-only.
 * null when there are none.
 */
export function volumeScopeNeeded(volumes: AppVolumesMap | null | undefined): 'volumes:read' | 'volumes:write' | null {
  const specs = specsOf(volumes);
  if (!specs.length) return null;
  return specs.some((m) => !m.readOnly) ? 'volumes:write' : 'volumes:read';
}

const insufficient = (required: string) =>
  new AppVolumeRefusal(403, { error: `mounting volumes needs the ${required} scope`, code: 'insufficient_scope', required });

/**
 * The 403 for a caller whose key may not mount these stored volumes, or null:
 * the volumes scope sandbox create would ask, and for a key confined to some
 * volumes (volumeScope.ts), every volume one it names. A release mounts them
 * as the app's org, whoever queued it (apps/platform.ts releaseAuth), so every
 * route that queues or boots a release of an app with volumes asks here first.
 * A key bound to the app (appScope.ts) holds no volumes scope: it may have these
 * mounted when they are what `app` has now, as somebody who may mount them left it.
 */
export function volumeScopeRefusal(auth: AuthCtx, volumes: AppVolumesMap | null | undefined, app?: Mounting): AppVolumeRefusal | null {
  const required = volumeScopeNeeded(volumes);
  if (!required) return null;
  if (scopedApps(auth.scopes)) return app && mayChangeApp(auth, app.id) && sameVolumes(volumes, app.volumes) ? null : notItsVolumes();
  if (!mountScopeAllowed(auth, specsOf(volumes))) return insufficient(required);
  // A key confined to some volumes holds no apps scope (scopes.ts
  // normalizeScopes); checked again here so an older key cannot mount around it.
  const confined = scopedVolumeIds(auth.scopes);
  const outside = confined.length ? Object.values(volumes!).find((m) => !confined.includes(m.volume)) : undefined;
  if (outside) return new AppVolumeRefusal(403, { error: 'this API key is not scoped to this volume', code: 'volume_out_of_scope', volume: outside.volume });
  return null;
}

type Mounting = Pick<AppRow, 'id' | 'volumes'>;
const sameVolumes = (a: AppVolumesMap | null | undefined, b: AppVolumesMap | null | undefined) => canonicalJson(a ?? {}) === canonicalJson(b ?? {});
const notItsVolumes = () => new AppVolumeRefusal(403, { error: 'an API key bound to an app runs it with the volumes that it has now, and cannot change them', code: 'insufficient_scope', required: 'volumes:write' });
/** The refusal of an action by such a key that would leave the app with other volumes than it has, or null. */
export const volumesChangeRefusal = (auth: AuthCtx, app: Mounting, next: AppVolumesMap | null | undefined): AppVolumeRefusal | null =>
  (scopedApps(auth.scopes) && !sameVolumes(app.volumes, next) ? notItsVolumes() : null);

const notShared = (volume: string) => new AppVolumeRefusal(400, {
  error: 'writable mounts on apps require a shared (sharedfs) volume so blue-green deploys can mount both VMs during switchover; use a sharedfs volume or set read_only: true',
  code: 'volume_not_shared', volume,
});
const volumesOff = () => new AppVolumeRefusal(404, { error: 'volumes are not enabled for this organization', code: 'not_found' });

/**
 * Stored mounts that can still be mounted: volumes on for the org, each volume
 * live and its own, a writable one still shared. A volume can be deleted or
 * converted to block after the app was saved. This is what the caller is told;
 * what holds is asked again as the VM's mounts are written (needsShared,
 * vol/mounts.ts).
 */
async function revalidate(orgId: string, volumes: AppVolumesMap | null | undefined, tx?: Tx): Promise<void> {
  const mounts = Object.values(volumes ?? {});
  if (!mounts.length) return;
  if (!orgVolumesEnabled(orgId)) throw volumesOff();
  for (const m of mounts) {
    const vol = await resolveVolume(orgId, m.volume, tx);
    if (!vol) throw new AppVolumeRefusal(404, { error: `volume ${m.volume} not found`, code: 'volume_not_found', volume: m.volume });
    if (!m.read_only && !isSharedfs(vol)) throw notShared(m.volume);
  }
}

/** Who asks for a release of `app` with these mounts may (`by` null: the platform itself), and they can still be mounted. */
export async function admitAppVolumes(app: Mounting & Pick<AppRow, 'orgId'>, by: AuthCtx | null, volumes: AppVolumesMap | null | undefined, tx?: Tx): Promise<void> {
  const refused = by && volumeScopeRefusal(by, volumes, app);
  if (refused) throw refused;
  await revalidate(app.orgId, volumes, tx);
}

const asStored = (s: MountSpec, volume: string) => ({ volume, ...(s.readOnly ? { read_only: true } : {}), ...(s.subdir ? { subdir: apiPath(s.subdir) } : {}) });

/**
 * The volumes that a key bound to `app` names in an edit: the ones that it has, as a settings file sent whole names them,
 * so they stay as they are then. Any other is refused in one way, whether there is such a volume or not.
 */
export async function keepsVolumes(auth: AuthCtx, app: Mounting, specs: MountSpec[]): Promise<undefined> {
  const named: AppVolumesMap = {};
  for (const s of specs) named[s.mountPath] = asStored(s, (await resolveVolume(auth.orgId, s.volume))?.id ?? '');
  const refused = volumesChangeRefusal(auth, app, named);
  if (refused) throw refused;
  return undefined;
}

/**
 * The mounts as stored: each volume a live one of the caller's org, the caller
 * allowed to mount it, a writable one shared. A subdir is kept in the API's
 * absolute form (`/public`), the one POST /v1/sandboxes accepts. Throws
 * AppVolumeRefusal.
 */
export async function appVolumes(auth: AuthCtx, specs: MountSpec[]): Promise<AppVolumesMap> {
  if (!specs.length) return {};
  if (!orgVolumesEnabled(auth.orgId)) throw volumesOff();
  // Before any volume is looked up: a key that may not mount learns nothing of which exist.
  if (!mountScopeAllowed(auth, specs)) throw insufficient(specs.some((s) => !s.readOnly) ? 'volumes:write' : 'volumes:read');
  const out: AppVolumesMap = {}, max = volLimits(auth.orgId).volMaxMountsPerSandbox;
  let disks = 0;
  for (const s of specs) {
    const vol = await resolveVolume(auth.orgId, s.volume);
    if (!vol) throw new AppVolumeRefusal(404, { error: `volume ${s.volume} not found`, code: 'volume_not_found', volume: s.volume });
    if (!s.readOnly && !isSharedfs(vol)) throw notShared(s.volume);
    // The VM would be refused for it (vol/mounts.ts insertMountRows).
    if (!isSharedfs(vol) && ++disks > max) throw new AppVolumeRefusal(403, { error: privateMountRefusal(max).message, code: 'quota_exceeded', limit: 'mounts', max });
    out[s.mountPath] = asStored(s, vol.id);
  }
  const refused = volumeScopeRefusal(auth, out);
  if (refused) throw refused;
  return out;
}

/** A stored map as POST /v1/sandboxes takes it. A subdir stored before it was kept absolute is made so. */
export function sandboxVolumes(volumes: AppVolumesMap): AppVolumesMap {
  return Object.fromEntries(Object.entries(volumes).map(([path, m]) =>
    [path, m.subdir && !m.subdir.startsWith('/') ? { ...m, subdir: `/${m.subdir}` } : m]));
}
