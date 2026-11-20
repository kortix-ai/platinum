// Read-only speculation for an authenticated CREATE opening. No locks or writes:
// the route still judges replay, scope and validation at their original gates,
// and re-resolves authoritatively inside the binding transaction.
import type { AuthCtx } from './auth';
import type { AttachSpec, ResolvedAttach } from './api/sandboxSecrets';
export type CreateSecretOpening = { specs: AttachSpec[]; rows: ResolvedAttach[] };
export async function readCreateSecretOpening(raw: any, auth: AuthCtx): Promise<CreateSecretOpening | undefined> {
  if (!Array.isArray(raw.secrets) || raw.secrets.length === 0) return;
  const [{ parseAttachSpecs, resolveAttachSet, denySecretsMutation }, { secretTrustEnvConflicts }] = await Promise.all([
    import('./api/sandboxSecrets'), import('./api/network'),
  ]);
  let specs: AttachSpec[];
  try { specs = parseAttachSpecs(raw.secrets); } catch { return; }
  // Use the same three authorization checks as the route. Only the denial's
  // existence matters here; the real route supplies its original response.
  if (denySecretsMutation({ json: () => new Response(null, { status: 403 }) }, auth)
    || secretTrustEnvConflicts(raw.envVars).length) return;
  const { db } = await import('./db/client');
  return { specs, rows: await resolveAttachSet(db, auth.orgId, specs) };
}
