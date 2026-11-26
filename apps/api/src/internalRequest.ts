// A request the control plane sends through its own app, already
// authenticated. The volume S3 API answers each S3 call by sending /v1/volumes
// requests this way, so every rule those routes and the /v1 middleware apply
// (scopes, suspension, spend and credit gates, quotas, audit) applies to S3
// unchanged. The identity rides on the Request object itself, which nothing
// outside this process can construct: authMiddleware takes it instead of
// reading a credential.
import type { AuthCtx } from './auth';

const identities = new WeakMap<Request, AuthCtx>();

/** The host internal requests are addressed to: never an S3 host, never a preview host. */
export const INTERNAL_ORIGIN = 'http://cp.internal';

export function internalRequest(path: string, init: RequestInit, auth: AuthCtx): Request {
  const req = new Request(INTERNAL_ORIGIN + path, init.body instanceof ReadableStream ? { ...init, duplex: 'half' } as RequestInit : init);
  identities.set(req, auth);
  return req;
}

/** The identity an internal request was sent with; undefined for every request from outside. */
export const internalAuth = (req: Request): AuthCtx | undefined => identities.get(req);
