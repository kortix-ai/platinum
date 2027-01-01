// PTXP (the Platinum Experience: `ptxp`, `pt box`, `pt local`) exists only for
// an org the control plane has it on: GET /v1/auth/me features.ptxpEnabled
// (apps/api config.ts ptxpEnabled; flags.ptxp_enabled, per org
// limits.org_overrides[org].ptxp). For any other org every networked box
// command stops here, before it reads or creates anything, and says so.
import { CliError, type Ctx } from '../../context';
import { handler } from '../../util';

/** What /v1/auth/me says about PTXP for the caller's org: only `true` is a yes. */
export function ptxpEnabled(me: any): boolean {
  return me?.features?.ptxpEnabled === true;
}

/** The refusal, naming the org. */
export function ptxpUnavailable(me: any, extra = 'nothing was created'): CliError {
  const org = me?.activeOrg?.name ?? me?.activeOrg?.id ?? me?.orgId ?? 'this organization';
  return new CliError(`PTXP isn't available for ${org}; ${extra}`, 'PTXP is invite-only: ask Platinum to enable it for your organization');
}

// One answer per process: a command that runs several API calls asks once.
const checked = new Map<string, Promise<void>>();

/** Throws the refusal unless the caller's org has PTXP. */
export function requirePtxp(ctx: Ctx): Promise<void> {
  const key = `${ctx.apiUrl}\u0000${ctx.token}`;
  let p = checked.get(key);
  if (!p) {
    p = ctx.client.get('/v1/auth/me').then((me: any) => { if (!ptxpEnabled(me)) throw ptxpUnavailable(me); });
    p.catch(() => checked.delete(key));
    checked.set(key, p);
  }
  return p;
}

/** `handler` for a PTXP command: a command that needs a key checks PTXP first. */
export function boxHandler(
  fn: (ctx: Ctx, args: any) => unknown | Promise<unknown>,
  opts: { auth?: boolean; resourceIds?: boolean } = {},
) {
  return handler(async (ctx, args) => {
    if (opts.auth !== false) await requirePtxp(ctx);
    return fn(ctx, args);
  }, opts);
}
