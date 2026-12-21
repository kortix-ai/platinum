// The login files a sandbox gets so that its agent runs on a ChatGPT plan. They
// hold the binding's placeholder where the access token would be; the egress
// proxy swaps it on requests to chatgpt.com. Nothing in them is a credential.
//
// ~/.codex/auth.json (codex-rs/login/src/auth/storage.rs AuthDotJson), and why
// Codex never tries to refresh from it:
//   - access_token is not a JWT, so Codex cannot read an expiry from it and goes
//     by last_refresh + 8 days instead (manager.rs proactive_refresh_reason);
//     last_refresh is far in the future, so a long-running sandbox never gets there;
//   - after a 401 Codex does call the token endpoint. oauth_provenance.issuer is
//     that endpoint's origin (manager.rs refresh_token_endpoint) and names a closed
//     loopback port, so the call fails to connect. Codex counts that as transient
//     and sends the request again, which works once the host has the new token. A
//     Codex too old to know the field asks OpenAI with a refresh token that is not
//     one, and is told so.
// The id token is decoded, never verified (token_data.rs), so it is an unsigned JWT
// with the plan and account ids Codex reads, and no email.
//
// ~/.local/share/opencode/auth.json: OpenCode refreshes when `expires` has passed.

import type { ChatgptAccount } from './schema';

const FAR_FUTURE = '2099-01-01T00:00:00Z';
const NOT_A_TOKEN = 'kept-by-platinum';
const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');

/** One agent's ChatGPT login in a sandbox. */
export type ChatgptDelivery = {
  agent: 'codex' | 'opencode';
  /** The env var the placeholder is bound under; its value goes into the file. */
  env: string;
  /** The profile's plan sign-in, or a pasted personal access token (Codex only). */
  login: { kind: 'plan'; account: ChatgptAccount } | { kind: 'token' };
};

export function codexAuthJson(login: ChatgptDelivery['login'], placeholder: string): string {
  // A personal access token: Codex looks its account up itself (personal_access_token.rs).
  // From this file, not CODEX_ACCESS_TOKEN, because that variable must start with `at-`
  // (access_token.rs) and a placeholder does not.
  if (login.kind === 'token') {
    return JSON.stringify({ auth_mode: 'personalAccessToken', OPENAI_API_KEY: null, personal_access_token: placeholder }, null, 2);
  }
  const { accountId, userId, plan } = login.account;
  const idToken = [
    b64({ alg: 'none', typ: 'JWT' }),
    b64({ 'https://api.openai.com/auth': {
      chatgpt_account_id: accountId, ...(userId ? { chatgpt_user_id: userId } : {}), ...(plan ? { chatgpt_plan_type: plan } : {}),
    } }),
    'unsigned',
  ].join('.');
  return JSON.stringify({
    auth_mode: 'chatgpt',
    OPENAI_API_KEY: null,
    tokens: {
      id_token: idToken, access_token: placeholder, refresh_token: NOT_A_TOKEN, account_id: accountId,
      oauth_provenance: { issuer: 'http://127.0.0.1:9', client_id: NOT_A_TOKEN },
    },
    last_refresh: FAR_FUTURE,
  }, null, 2);
}

export function opencodeAuthJson(account: ChatgptAccount, placeholder: string): string {
  return JSON.stringify({
    openai: { type: 'oauth', refresh: NOT_A_TOKEN, access: placeholder, expires: Date.parse(FAR_FUTURE), accountId: account.accountId },
  }, null, 2);
}

/** `keepOthers`: other entries already in the file stay. */
type LoginFile = { path: string; content: string; keepOthers: boolean };

/** The files these deliveries write, for root. */
export function loginFiles(deliveries: ChatgptDelivery[], env: Record<string, string>): LoginFile[] {
  const dir = (name: string, fallback: string) => (env[name]?.startsWith('/') ? env[name]!.replace(/\/+$/, '') : fallback);
  return deliveries.flatMap((d): LoginFile[] => {
    const placeholder = env[d.env];
    if (!placeholder) return [];
    if (d.agent === 'codex') {
      return [{ path: `${dir('CODEX_HOME', '/root/.codex')}/auth.json`, content: codexAuthJson(d.login, placeholder), keepOthers: false }];
    }
    if (d.login.kind !== 'plan') return [];
    return [{
      path: `${dir('XDG_DATA_HOME', '/root/.local/share')}/opencode/auth.json`,
      content: opencodeAuthJson(d.login.account, placeholder), keepOthers: true,
    }];
  });
}
