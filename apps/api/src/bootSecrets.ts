// The control plane's shared secrets, and the published placeholders it must
// never run with.
//
// The literals below are in the public source. A CP keyed with one accepts
// credentials anyone can forge: an ADMIN_TOKEN bearer, a private-port preview
// token, a GitHub-connect state, a git push webhook. So each is honoured ONLY
// on a local dev or test process, which is the one place the defaults are
// worth having:
//
//   bun test      sets NODE_ENV=test        (Bun does this itself)
//   bun run dev   sets NODE_ENV=development (package.json)
//
// Everything else (every hosted CP, the Compose stack, a bare
// `bun src/server.ts`) runs with NODE_ENV unset or `production` and must be
// given real values. PT_PRODUCTION=1 refuses the defaults even under
// NODE_ENV=development.

import { resolveEdgePreviewSecret, type EdgePreviewSecret } from '../../edge/src/previewToken';

export const PUBLISHED_DEV_ADMIN_TOKEN = 'dev_admin_token_change_me';

type Env = Record<string, string | undefined>;

/** A local dev or test process: the only place a published default is honoured. */
export function isLocalDevOrTest(env: Env = process.env): boolean {
  if (env.PT_PRODUCTION === '1') return false;
  return env.NODE_ENV === 'test' || env.NODE_ENV === 'development';
}

/** Empty, the published default, or an unfilled `<...>` value copied from .env.example. */
export function isPlaceholderSecret(value: string | undefined, published?: string): boolean {
  const v = (value ?? '').trim();
  return !v || v === published || /^<.*>$/.test(v);
}

/**
 * ADMIN_TOKEN: the configured value, or the published default on a local
 * dev/test process. Anywhere else an unset or placeholder token is a CP that
 * anyone can administer, so this throws and the CP refuses to start.
 */
export function resolveAdminToken(env: Env = process.env): string {
  const configured = env.ADMIN_TOKEN;
  if (!isPlaceholderSecret(configured, PUBLISHED_DEV_ADMIN_TOKEN)) return configured!;
  if (isLocalDevOrTest(env)) return PUBLISHED_DEV_ADMIN_TOKEN;
  const what = configured?.trim() ? 'a published placeholder' : 'unset';
  throw new Error(`refusing to start: ADMIN_TOKEN is ${what} — generate a real token (openssl rand -hex 32) and set it in the CP env (local dev: \`bun run dev\`)`);
}

/**
 * EDGE_HMAC_SECRET, resolved by the same rules the edge verifies with
 * (apps/edge/src/previewToken.ts), with a local dev/test CP counted as the
 * edge's dev allowance. `secret: null` means private preview tokens are OFF:
 * none is minted and none verifies. PT_PRODUCTION=1 throws instead.
 */
export function resolvePreviewSecret(env: Env = process.env): EdgePreviewSecret {
  return resolveEdgePreviewSecret(isLocalDevOrTest(env) ? { ...env, PT_EDGE_ALLOW_DEV_SECRET: '1' } : env);
}

/**
 * Root key for the apps feature's derived HMACs (GitHub-connect state, the
 * per-app git webhook secret): EDGE_HINT_SECRET when set, else ADMIN_TOKEN.
 * Never a literal, so it fails closed exactly when ADMIN_TOKEN does.
 */
export function resolveAppsRootSecret(env: Env = process.env): string {
  const hint = env.EDGE_HINT_SECRET;
  return isPlaceholderSecret(hint) ? resolveAdminToken(env) : hint!;
}
