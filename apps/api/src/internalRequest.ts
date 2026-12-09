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

/**
 * `volume`: the sender's own fresh read of a live volume, so a volume route
 * whose `:v` names it takes it instead of reading the row again.
 */
export function internalRequest(path: string, init: RequestInit, auth: AuthCtx, volume?: VolumeRecord): Request {
  const req = new Request(INTERNAL_ORIGIN + path, init.body instanceof ReadableStream ? { ...init, duplex: 'half' } as RequestInit : init);
  identities.set(req, auth);
  if (volume) knownVolumes.set(req, volume);
  return req;
}

/** The identity an internal request was sent with; undefined for every request from outside. */
export const internalAuth = (req: Request): AuthCtx | undefined => identities.get(req);

/** The volume an internal request was sent with, when it is `v` of `orgId`; undefined otherwise. */
export function internalVolume(req: Request, orgId: string, v: string): VolumeRecord | undefined {
  const k = knownVolumes.get(req);
  return k && k.orgId === orgId && namesVolume(k, v) ? k : undefined;
}
