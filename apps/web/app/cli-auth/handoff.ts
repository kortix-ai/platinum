// The CLI login page's handoff state (`/cli-auth`). Pure decisions plus small
// injected helpers, so node:test can pin them without a browser.
//
// WHY: the page mints a full-access key, then navigates to the CLI's loopback
// callback. The page cannot see whether `pt login` was still listening: if it
// had exited (2 min timeout, Ctrl-C), the key was minted and never delivered.
// So the page never claims "the CLI is signed in". It says the key was SENT,
// remembers which key that was for this login attempt (the `state` nonce), and
// offers to revoke it when the user comes back to the page.

/** What a /v1/auth/me answer means for the page. */
export type MeOutcome = 'ok' | 'signed-out' | 'unavailable';

/**
 * 401/403 is a missing or expired session: ask the user to sign in. Anything
 * else that is not ok (a 5xx, a 429, a network failure) is the service being
 * unreachable, and telling a signed-in user to sign in again is wrong.
 */
export function meOutcome(status: number | null): MeOutcome {
  if (status !== null && status >= 200 && status < 300) return 'ok';
  if (status === 401 || status === 403) return 'signed-out';
  return 'unavailable';
}

/** The key this login attempt handed to the CLI. Never the token itself. */
export type Handoff = { state: string; keyId: string; keyName: string; prefix: string | null };

export const HANDOFF_STORAGE_KEY = 'pt.cli-auth.handoff';

type Store = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

export function saveHandoff(store: Store | null, h: Handoff): void {
  try { store?.setItem(HANDOFF_STORAGE_KEY, JSON.stringify(h)); } catch { /* storage off: the in-page notice still shows */ }
}

/**
 * The handoff recorded for THIS login attempt, or null. A record from another
 * attempt (another `state`) is not this page's business. An empty state never
 * matches, so two nonce-less attempts cannot read each other's key.
 */
export function loadHandoff(store: Store | null, state: string): Handoff | null {
  if (!state) return null;
  try {
    const raw = store?.getItem(HANDOFF_STORAGE_KEY);
    if (!raw) return null;
    const h = JSON.parse(raw);
    if (!h || h.state !== state || typeof h.keyId !== 'string' || !h.keyId) return null;
    return { state: h.state, keyId: h.keyId, keyName: String(h.keyName ?? ''), prefix: h.prefix ?? null };
  } catch { return null; }
}

export function clearHandoff(store: Store | null): void {
  try { store?.removeItem(HANDOFF_STORAGE_KEY); } catch { /* nothing to clear */ }
}

export type RevokeResult = { ok: true } | { ok: false; error: string };

/** DELETE the key. A 404 means it is already gone or lives in another org. */
export async function revokeKey(fetchImpl: typeof fetch, keyId: string): Promise<RevokeResult> {
  try {
    const r = await fetchImpl(`/v1/auth/api-keys/${encodeURIComponent(keyId)}`, { method: 'DELETE', credentials: 'include' });
    if (r.ok) return { ok: true };
    if (r.status === 404) return { ok: false, error: 'That key was not found in the current organization. Check Dashboard → API Keys.' };
    const body = await r.json().catch(() => ({}));
    return { ok: false, error: body?.error || `could not revoke the key (HTTP ${r.status})` };
  } catch (e: any) {
    return { ok: false, error: `could not revoke the key: ${String(e?.message || e)}` };
  }
}
