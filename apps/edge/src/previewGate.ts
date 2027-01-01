// THE ORDER AN INBOUND PREVIEW REQUEST IS JUDGED IN — above all, what must be
// true before the edge WAKES a stopped sandbox for it.
//
// A wake is not free. It restores a VM, bills its owner, and can bring a box
// back that its owner stopped on purpose. So a request earns a wake only after
// it has earned access:
//
//   1. the port is exposed at all              → else 'port-not-exposed'
//   2. a private port carries a valid token    → else 'token-required' / 'bad-token'
//   3. the sandbox is running                  → forward
//   4. its owner allows auto-resume            → else 'auto-resume-disabled'
//   5. the wake brings it to running           → else 'not-running'
//
// Steps 2 and 4 came after the wake until 2026-09-29. Before that, a request
// with no token at all woke any stopped sandbox with an exposed port and was
// only turned away once the VM was running. And there was no way for an owner
// to say no: on prod, Kortix stops a session box and marks its own row
// stopped; a late request then woke the VM behind its back, the in-VM runtime
// found its session refused while the row said stopped, and shut itself down
// for good. Four session boxes were left running with nothing on :8000.
import type { ResumeRoute } from './autoResume';

export type GateRejection =
  | 'port-not-exposed'
  | 'token-required'
  | 'bad-token'
  | 'auto-resume-disabled'
  | 'not-running';

export type GateResult<R extends ResumeRoute> =
  | { ok: true; route: R; justWoke: boolean }
  | { ok: false; reason: GateRejection };

export type GateInput<R extends ResumeRoute> = {
  route: R;
  port: number;
  /** The preview token the request carried, or null (see previewToken.ts). */
  token: string | null;
  verifyToken: (token: string, sandboxId: string, port: number, generation: number) => Promise<boolean>;
  wake: (route: R) => Promise<R | null>;
};

/** Absent means allowed: a hint from a control plane that predates the field
 *  must keep today's behavior. Only an explicit false refuses. */
export function autoResumeAllowed(route: { autoResume?: boolean }): boolean {
  return route.autoResume !== false;
}

export async function gatePreviewRequest<R extends ResumeRoute>(input: GateInput<R>): Promise<GateResult<R>> {
  const { route, port } = input;
  if (!route.ports.includes(port)) return { ok: false, reason: 'port-not-exposed' };

  // An exposure the route does not describe is private (default-private).
  const portCfg: { public?: boolean; generation?: number } =
    (route.exposures[String(port)] as { public?: boolean; generation?: number } | undefined) ?? { public: false };
  if (!portCfg.public) {
    if (!input.token) return { ok: false, reason: 'token-required' };
    const generation = portCfg.generation ?? 0;
    if (!(await input.verifyToken(input.token, route.fullId, port, generation))) {
      return { ok: false, reason: 'bad-token' };
    }
  }

  if (route.state === 'running' && route.internalIp) return { ok: true, route, justWoke: false };
  if (!autoResumeAllowed(route)) return { ok: false, reason: 'auto-resume-disabled' };

  const woke = await input.wake(route);
  // The control plane's answer has the sandbox's state and address now; what
  // only the signed hint names (an app's public hostname) stays the request's.
  if (woke && woke.state === 'running' && woke.internalIp) return { ok: true, route: { ...route, ...woke }, justWoke: true };
  return { ok: false, reason: 'not-running' };
}
