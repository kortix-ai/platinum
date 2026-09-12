/**
 * Client for the atomic per-organization override endpoint.
 *
 * Keeping this request in one small module makes the payload contract
 * executable in tests. The server performs the authoritative merge while
 * this helper deliberately sends only the fields the operator changed.
 */
export type OrgOverridePatch = {
  set?: Record<string, unknown>;
  unset?: string[];
};

type ApiFetch = (
  path: string,
  token: unknown,
  options: { method: string; body: string },
) => Promise<Response>;

export async function patchOrgOverride(
  apiFetch: ApiFetch,
  token: unknown,
  orgId: string,
  patch: OrgOverridePatch,
) {
  const set = patch.set ?? {};
  const unset = patch.unset ?? [];
  const response = await apiFetch(
    `/internal/admin/org-overrides/${encodeURIComponent(orgId)}`,
    token,
    { method: 'PATCH', body: JSON.stringify({ set, unset }) },
  );
  const body = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(body?.error || `HTTP ${response.status}`);
  }
  return body as { ok?: boolean; org_id?: string; old?: unknown; entry?: Record<string, unknown> };
}
