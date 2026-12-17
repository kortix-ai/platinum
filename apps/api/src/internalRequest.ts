// A request the control plane sends through its own app, already
// authenticated. The volume S3 API answers each S3 call by sending /v1/volumes
// requests this way, so every rule those routes and the /v1 middleware apply
// (scopes, suspension, spend and credit gates, quotas, audit) applies to S3
// unchanged. The identity rides on the Request object itself, which nothing
// outside this process can construct: authMiddleware takes it instead of
// reading a credential.
import type { AuthCtx } from './auth';
import type { VolumeRecord } from './vol/commits';
import { namesVolume } from './vol/paths';

const identities = new WeakMap<Request, AuthCtx>();
const knownVolumes = new WeakMap<Request, VolumeRecord>();

/** The host internal requests are addressed to: never an S3 host, never a preview host. */
export const INTERNAL_ORIGIN = 'http://cp.internal';

const auditedBySender = new WeakSet<Request>();
const removals = new WeakMap<Request, string[]>();

/**
 * `volume`: the sender's own fresh read of a live volume, so a volume route
 * whose `:v` names it takes it instead of reading the row again.
 * `auditedBySender`: the sender writes the audit row for this request itself
 * (one DeleteObjects row for up to 1000 per-key deletes, api/volumeS3.ts), so
 * the route's own audit() writes none (audit.ts).
 * `remove`: the paths a DELETE /:v/files removes from a block volume in one
 * commit, in place of its `path` query (vol/files.ts removeFiles). Like the
 * identity, all ride on the Request object: no header or caller outside this
 * process can set them.
 */
export function internalRequest(path: string, init: RequestInit, auth: AuthCtx, opts: { volume?: VolumeRecord; auditedBySender?: boolean; remove?: string[] } = {}): Request {
  const req = new Request(INTERNAL_ORIGIN + path, init.body instanceof ReadableStream ? { ...init, duplex: 'half' } as RequestInit : init);
  identities.set(req, auth);
  if (opts.volume) knownVolumes.set(req, opts.volume);
  if (opts.auditedBySender) auditedBySender.add(req);
  if (opts.remove) removals.set(req, opts.remove);
  return req;
}

/** The identity an internal request was sent with; undefined for every request from outside. */
export const internalAuth = (req: Request): AuthCtx | undefined => identities.get(req);

/** The volume an internal request was sent with, when it is `v` of `orgId`; undefined otherwise. */
export function internalVolume(req: Request, orgId: string, v: string): VolumeRecord | undefined {
  const k = knownVolumes.get(req);
  return k && k.orgId === orgId && namesVolume(k, v) ? k : undefined;
}

/** True only for an internal request whose sender writes its audit row. */
export const isAuditedBySender = (req: Request): boolean => auditedBySender.has(req);

/** The paths an internal DELETE /:v/files removes together; undefined for every request from outside. */
export const internalRemovals = (req: Request): string[] | undefined => removals.get(req);
