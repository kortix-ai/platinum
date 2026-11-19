/**
 * Client for the PTXP internal-beta switch (apps/api src/api/ptxpAdmin.ts).
 * Kept out of admin-app.tsx so the request contract is executable in tests.
 * The admin panel itself is reachable only by a platform admin; the API
 * re-checks that on every call.
 */
type ApiFetch = (
  path: string,
  token: unknown,
  options?: { method?: string; body?: string },
) => Promise<Response>;

export type PtxpOrg = {
  id: string;
  name: string | null;
  slug: string | null;
  created_at: string | null;
  members: number;
  internal: boolean;
  ptxp: boolean;
};

const BASE = '/internal/admin/ptxp/orgs';

async function json(response: Response) {
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw Object.assign(new Error(body?.error || `HTTP ${response.status}`), { status: response.status, body });
  return body;
}

export async function listPtxpOrgs(apiFetch: ApiFetch, token: unknown): Promise<{ default_enabled: boolean; orgs: PtxpOrg[] }> {
  return json(await apiFetch(BASE, token));
}

export async function searchPtxpOrgs(apiFetch: ApiFetch, token: unknown, q: string): Promise<PtxpOrg[]> {
  if (!q.trim()) return [];
  return (await json(await apiFetch(`${BASE}/search?q=${encodeURIComponent(q.trim())}`, token))).orgs ?? [];
}

/**
 * Turn PTXP on or off for one org (id, slug or member email). Enabling an org
 * that is not internal answers `{ needsExternal: true }` without writing, so
 * the caller can ask the operator before sending `external: true`.
 */
export async function setPtxpOrg(
  apiFetch: ApiFetch,
  token: unknown,
  ref: string,
  enable: boolean,
  opts: { external?: boolean } = {},
): Promise<{ needsExternal: true; org: PtxpOrg } | { needsExternal: false; changed: boolean; org: PtxpOrg }> {
  const path = `${BASE}/${encodeURIComponent(ref)}`;
  const response = enable
    ? await apiFetch(path, token, { method: 'PUT', body: JSON.stringify(opts.external ? { external: true } : {}) })
    : await apiFetch(path, token, { method: 'DELETE' });
  if (enable && response.status === 409) {
    const body = await response.clone().json().catch(() => ({}));
    if (body?.code === 'external_org') return { needsExternal: true, org: body.org };
  }
  const body = await json(response);
  return { needsExternal: false, changed: !!body.changed, org: body.org };
}

/**
 * What to tell a tester once their org is on. Each member uses their own
 * session or their own API key; nothing here names or mints a key.
 */
export function ptxpStartInstructions(origin: string): { page: string; install: string } {
  const o = origin.replace(/\/$/, '');
  return {
    page: `${o}/ptxp`,
    install: `curl -fsSL -H "Authorization: Bearer $PLATINUM_API_KEY" ${o}/ptxp/install.sh | sh && ptxp`,
  };
}
