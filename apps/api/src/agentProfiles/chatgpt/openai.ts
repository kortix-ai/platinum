// The OpenAI sign-in endpoints Codex uses, as codex-rs/login calls them
// (device_code_auth.rs, oauth/client.rs, auth/manager.rs, token_data.rs):
//
//   POST /api/accounts/deviceauth/usercode  {client_id}                 -> user_code, device_auth_id
//   POST /api/accounts/deviceauth/token     {device_auth_id, user_code} -> authorization_code, or 403/404 while pending
//   POST /oauth/token (form)                the code                    -> id, access and refresh token
//   POST /oauth/token (JSON)                the refresh token           -> the same, rotated
//
// Errors thrown here name the step and a status or OAuth error code, never a
// response body: OpenAI's error body may echo the token it was sent.

import type { ChatgptAccount } from './schema';

/** Codex's public OAuth client id (auth/manager.rs CLIENT_ID). */
const CLIENT_ID = 'app_EMoamEEZ73f0CkXaXp7hrann';
const TIMEOUT_MS = 20_000;
/** Codex gives the user 15 minutes (device_code_auth.rs poll_for_token). */
export const CODE_LIFETIME_MS = 15 * 60_000;

/** PT_CHATGPT_AUTH_URL points tests at a fake server. Read per call. */
const authUrl = () => (process.env.PT_CHATGPT_AUTH_URL || 'https://auth.openai.com').replace(/\/+$/, '');

export class ChatgptAuthError extends Error {
  /** `permanent`: the same request can never succeed, so the user has to sign in again. */
  constructor(message: string, readonly permanent: boolean, readonly code: string | null = null) {
    super(message);
    this.name = 'ChatgptAuthError';
  }
}

export type DeviceCode = { deviceAuthId: string; userCode: string; intervalS: number; verificationUrl: string };
export type Tokens = { idToken: string | null; accessToken: string; refreshToken: string | null; expiresInS: number | null };

async function post(step: string, path: string, body: Record<string, string>, form = false): Promise<Response> {
  try {
    return await fetch(`${authUrl()}${path}`, {
      method: 'POST',
      headers: { 'content-type': form ? 'application/x-www-form-urlencoded' : 'application/json', accept: 'application/json' },
      body: form ? new URLSearchParams(body).toString() : JSON.stringify(body),
      redirect: 'error',
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (e: any) {
    throw new ChatgptAuthError(`${step}: ${e?.name === 'TimeoutError' ? 'OpenAI did not answer in time' : 'could not reach OpenAI'}`, false);
  }
}

async function jsonOf(step: string, r: Response): Promise<Record<string, any>> {
  const j = await r.json().catch(() => null);
  if (j === null || typeof j !== 'object') throw new ChatgptAuthError(`${step}: OpenAI's answer was not JSON`, false);
  return j as Record<string, any>;
}

const str = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null);

export async function startDeviceCode(): Promise<DeviceCode> {
  const r = await post('start sign-in', '/api/accounts/deviceauth/usercode', { client_id: CLIENT_ID });
  if (!r.ok) throw new ChatgptAuthError(`start sign-in: OpenAI answered ${r.status}`, false);
  const j = await jsonOf('start sign-in', r);
  const deviceAuthId = str(j.device_auth_id), userCode = str(j.user_code) ?? str(j.usercode);
  if (!deviceAuthId || !userCode) throw new ChatgptAuthError('start sign-in: no code in OpenAI\'s answer', false);
  const interval = Number(j.interval);
  return {
    deviceAuthId, userCode, intervalS: Number.isFinite(interval) ? Math.min(Math.max(Math.ceil(interval), 2), 60) : 5,
    verificationUrl: `${authUrl()}/codex/device`,
  };
}

/** The tokens once the user approved the code; null while they have not. */
export async function pollDeviceCode(d: { deviceAuthId: string; userCode: string }): Promise<Tokens | null> {
  const r = await post('finish sign-in', '/api/accounts/deviceauth/token', { device_auth_id: d.deviceAuthId, user_code: d.userCode });
  if (r.status === 403 || r.status === 404) return null;
  if (!r.ok) throw new ChatgptAuthError(`finish sign-in: OpenAI answered ${r.status}`, r.status < 500 && r.status !== 429);
  const j = await jsonOf('finish sign-in', r);
  const code = str(j.authorization_code), verifier = str(j.code_verifier);
  if (!code || !verifier) throw new ChatgptAuthError('finish sign-in: no authorization code in OpenAI\'s answer', true);
  // The code works once, so any failure from here on ends this sign-in.
  try {
    const t = await post('finish sign-in', '/oauth/token', {
      grant_type: 'authorization_code', client_id: CLIENT_ID, code, code_verifier: verifier,
      redirect_uri: `${authUrl()}/deviceauth/callback`,
    }, true);
    if (!t.ok) throw new ChatgptAuthError(`finish sign-in: OpenAI answered ${t.status}`, true);
    return tokensOf('finish sign-in', await jsonOf('finish sign-in', t));
  } catch (e: any) {
    throw new ChatgptAuthError(e?.message ?? 'finish sign-in failed', true);
  }
}

/** Trade a refresh token for new tokens. It is spent by this call, whatever comes back. */
export async function refreshTokens(refreshToken: string): Promise<Tokens> {
  const r = await post('refresh', '/oauth/token', { grant_type: 'refresh_token', client_id: CLIENT_ID, refresh_token: refreshToken });
  if (!r.ok) {
    const j: any = await r.json().catch(() => null);
    const raw = str(j?.error) ?? str(j?.error?.code) ?? str(j?.code);
    // Only a known-shape code is kept: the body may echo the token.
    const code = raw && /^[a-z_]{1,64}$/.test(raw.toLowerCase()) ? raw.toLowerCase() : null;
    // auth/manager.rs request_chatgpt_token_refresh: these are final, everything else may be retried.
    const permanent = r.status === 401
      || ['refresh_token_expired', 'refresh_token_reused', 'refresh_token_invalidated'].includes(code ?? '')
      || (r.status === 400 && code === 'invalid_grant');
    throw new ChatgptAuthError(`refresh: OpenAI answered ${r.status}`, permanent, code);
  }
  return tokensOf('refresh', await jsonOf('refresh', r));
}

function tokensOf(step: string, j: Record<string, any>): Tokens {
  const accessToken = str(j.access_token);
  if (!accessToken) throw new ChatgptAuthError(`${step}: no access token in OpenAI's answer`, false);
  const exp = Number(j.expires_in);
  return {
    idToken: str(j.id_token), accessToken, refreshToken: str(j.refresh_token),
    expiresInS: Number.isFinite(exp) && exp > 0 ? exp : null,
  };
}

/** A JWT's payload, unverified: it came straight from OpenAI over TLS and only routes and labels. */
function jwtPayload(jwt: string | null): Record<string, any> | null {
  const part = jwt?.split('.')[1];
  if (!part) return null;
  try {
    const j = JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));
    return j !== null && typeof j === 'object' ? j : null;
  } catch { return null; }
}

/** Who signed in, from the id token's https://api.openai.com/auth claims; null without an account id. */
export function accountOf(idToken: string | null): (ChatgptAccount & { fedramp: boolean }) | null {
  const c = jwtPayload(idToken);
  const a = c?.['https://api.openai.com/auth'];
  const accountId = str(a?.chatgpt_account_id);
  if (!accountId) return null;
  return {
    accountId, userId: str(a.chatgpt_user_id) ?? str(a.user_id), plan: str(a.chatgpt_plan_type),
    email: str(c!.email) ?? str(c!['https://api.openai.com/profile']?.email), fedramp: a.chatgpt_account_is_fedramp === true,
  };
}

/** When the access token stops working: its own `exp`, else the answer's expires_in, else an hour from now. */
export function accessExpiry(t: Tokens, now: number): Date {
  const exp = Number(jwtPayload(t.accessToken)?.exp);
  if (Number.isFinite(exp) && exp > 0) return new Date(exp * 1000);
  return new Date(now + (t.expiresInS ?? 3600) * 1000);
}
