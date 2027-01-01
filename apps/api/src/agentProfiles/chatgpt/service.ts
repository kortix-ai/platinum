// Signing a profile in to a ChatGPT plan, and keeping it signed in.
//
// The control plane runs the device-code flow, keeps the refresh token
// (chatgpt_logins.refresh_enc, the org-secrets encryption) and stores the access
// token as an org secret that only chatgpt.com may receive. Refreshing rotates
// that secret; bound sandboxes get the new value through the ordinary lease, so
// nothing in a sandbox changes.
//
// OpenAI rotates refresh tokens and signs an account out when one is used twice.
// So exactly one process refreshes a login at a time (the claim in refreshLogin),
// and no copy of the refresh token leaves this file.

import { ulid } from 'ulid';
import { and, eq, inArray, isNull, lt, sql } from 'drizzle-orm';
import { db } from '../../db/client';
import { dbGlobal, GLOBAL_DB_IS_SEPARATE } from '../../db/global';
import { loadKeyring, MAX_SECRET_BYTES, openSecret, rewrapSecret, sealSecret, type SecretCtx, type SecretEnvelopeV2 } from '../../orgSecrets/crypto';
import { orgSecrets, orgSecretVersions, sandboxSecretBindings } from '../../orgSecrets/schema';
import { bumpSecretsEpoch, HEADER_SAFE_RE, insertOrgSecret, rotateOrgSecret, SecretInputError } from '../../api/secrets';
import { agentProfiles } from '../schema';
import { providerById } from '../catalog';
import { assertFitsSandbox, keyIds, providerHosts } from '../expand';
import type { ProfileRow } from '../service';
import { accessExpiry, accountOf, ChatgptAuthError, CODE_LIFETIME_MS, pollDeviceCode, refreshTokens, startDeviceCode, type Tokens } from './openai';
import { chatgptLogins } from './schema';

export type LoginRow = typeof chatgptLogins.$inferSelect;

/** Longer than a poll or a refresh can take (openai.ts gives each call 20 s), so a claim outlives its holder's work. */
const CLAIM_MS = 90_000;
const REFRESH_BATCH = 100;
const REFRESH_PARALLEL = 5;
const RETRY_MAX_MS = 30 * 60_000;

const seal = (purpose: 'refresh' | 'device', orgId: string, loginId: string, gen: number): SecretCtx => ({
  purpose: `chatgpt_login.${purpose}`, orgId, secretId: loginId, gen, allow: ['auth.openai.com'], headers: [], onEcho: 'block',
});

/** Refresh with a quarter of the token's life left, at most a day ahead, so an outage here or there does not sign sandboxes out. */
export function refreshTime(expiresAt: Date, now: number): Date {
  const life = Math.max(0, expiresAt.getTime() - now);
  return new Date(expiresAt.getTime() - Math.min(24 * 3600_000, life / 4));
}

/** An access token the egress path cannot carry is refused here, where it can be said, not on the host. */
function assertCarriable(t: Tokens): void {
  if (Buffer.byteLength(t.accessToken) > MAX_SECRET_BYTES || !HEADER_SAFE_RE.test(t.accessToken)) {
    throw new ChatgptAuthError(`OpenAI's access token is over ${MAX_SECRET_BYTES} bytes or not plain text, so sandboxes cannot use it`, true);
  }
}

// ── sign-in ─────────────────────────────────────────────────────────────────

/** Ask OpenAI for a code to show. */
export async function startSignIn(profile: ProfileRow, userId: string | null): Promise<{ row: LoginRow; userCode: string; verificationUrl: string }> {
  // Said before the user signs in, not after: the login takes one of the secrets a sandbox can carry.
  assertFitsSandbox({ ...profile, keys: { ...profile.keys, chatgpt: 'this sign-in' } });
  const d = await startDeviceCode();
  const id = `cgl_${ulid()}`;
  const now = Date.now();
  const [row] = await dbGlobal.insert(chatgptLogins).values({
    id, orgId: profile.orgId, profileId: profile.id, status: 'pending',
    deviceEnc: sealSecret(JSON.stringify({ d: d.deviceAuthId, u: d.userCode }), seal('device', profile.orgId, id, 0)),
    pollIntervalS: d.intervalS, nextPollAt: new Date(now + d.intervalS * 1000), codeExpiresAt: new Date(now + CODE_LIFETIME_MS),
    createdBy: userId,
  }).returning();
  return { row: row!, userCode: d.userCode, verificationUrl: d.verificationUrl };
}

/**
 * Where a sign-in stands. The dashboard calls this while it shows the code; a
 * call that comes before OpenAI's interval has passed, or while another is
 * asking, answers from the row. The code can be redeemed once, so the claim on
 * next_poll_at is what keeps two tabs (or two control planes) from racing for it.
 * `finished` is true for the one call that completed the sign-in.
 */
export async function pollSignIn(orgId: string, profile: ProfileRow, id: string, userId: string | null): Promise<{ row: LoginRow; finished: boolean }> {
  const mine = and(eq(chatgptLogins.id, id), eq(chatgptLogins.orgId, orgId), eq(chatgptLogins.profileId, profile.id));
  const [row] = await dbGlobal.select().from(chatgptLogins).where(mine).limit(1);
  if (!row) throw new SecretInputError('this sign-in is gone: start again', 'not_found', 404);
  if (row.status !== 'pending') return { row, finished: false };
  const fail = async (error: string) => {
    const [r] = await dbGlobal.update(chatgptLogins).set({ status: 'failed', error, deviceEnc: null })
      .where(and(eq(chatgptLogins.id, id), eq(chatgptLogins.status, 'pending'))).returning();
    return { row: r ?? { ...row, status: 'failed' as const, error }, finished: false };
  };
  if (row.codeExpiresAt!.getTime() <= Date.now()) return fail('the code expired');
  const [claimed] = await dbGlobal.update(chatgptLogins).set({ nextPollAt: new Date(Date.now() + CLAIM_MS) })
    .where(and(eq(chatgptLogins.id, id), eq(chatgptLogins.status, 'pending'), lt(chatgptLogins.nextPollAt, new Date()))).returning();
  if (!claimed) return { row, finished: false };

  try {
    const d = JSON.parse(openSecret(claimed.deviceEnc!, seal('device', orgId, id, 0)));
    const tokens = await pollDeviceCode({ deviceAuthId: String(d.d), userCode: String(d.u) });
    if (tokens) return { row: await completeSignIn(claimed, tokens, userId), finished: true };
  } catch (e: any) {
    if (e instanceof SecretInputError) return fail(e.message);
    if (!(e instanceof ChatgptAuthError)) { await fail('something went wrong on our side: start again'); throw e; }
    if (e.permanent) return fail(e.message);
    console.warn(`[chatgpt] ${id}: ${e.message}`);
  }
  await dbGlobal.update(chatgptLogins).set({ nextPollAt: new Date(Date.now() + claimed.pollIntervalS! * 1000) })
    .where(and(eq(chatgptLogins.id, id), eq(chatgptLogins.status, 'pending')));
  return { row: claimed, finished: false };
}

/**
 * Store an approved sign-in and connect it to the profile. Signing the same
 * ChatGPT account in again replaces the value behind the secret the profile
 * already uses, so sandboxes that are running recover too. Another account gets
 * a secret of its own: a running sandbox's login file names the account it was
 * made for.
 */
async function completeSignIn(pending: LoginRow, tokens: Tokens, userId: string | null): Promise<LoginRow> {
  assertCarriable(tokens);
  const found = accountOf(tokens.idToken);
  if (!found) throw new ChatgptAuthError('OpenAI did not say which account signed in', true);
  if (!tokens.refreshToken) throw new ChatgptAuthError('OpenAI gave no refresh token', true);
  const { fedramp, ...account } = found;
  if (fedramp) throw new ChatgptAuthError('this is a government workspace, which runs on a separate ChatGPT that sandboxes are not set up for', true);
  const now = Date.now();
  const accessExpiresAt = accessExpiry(tokens, now);

  return dbGlobal.transaction(async (tx) => {
    const [profile] = await tx.select().from(agentProfiles)
      .where(and(eq(agentProfiles.id, pending.profileId), isNull(agentProfiles.deletedAt))).limit(1).for('update');
    if (!profile) throw new SecretInputError('the profile was deleted', 'not_found', 404);
    const live = (id: string, refreshGen: number) => ({
      status: 'active' as const, account, error: null, deviceEnc: null, nextPollAt: null, codeExpiresAt: null, pollIntervalS: null,
      refreshEnc: sealSecret(tokens.refreshToken!, seal('refresh', pending.orgId, id, refreshGen)), refreshGen,
      accessExpiresAt, refreshAt: refreshTime(accessExpiresAt, now), refreshedAt: new Date(now),
      // Dropping the claim makes a refresh of the old login in flight store nothing.
      refreshFailures: 0, claimId: null, claimedUntil: null,
    });

    const currentSecret = profile.keys.chatgpt && keyIds(profile.keys.chatgpt)[0];
    if (currentSecret) {
      const [current] = await tx.select().from(chatgptLogins)
        .where(and(eq(chatgptLogins.secretId, currentSecret), eq(chatgptLogins.orgId, pending.orgId))).limit(1).for('update');
      const [sec] = current && current.account?.accountId === account.accountId && current.account.userId === account.userId
        ? await tx.select().from(orgSecrets).where(and(eq(orgSecrets.id, currentSecret), isNull(orgSecrets.deletedAt))).limit(1).for('update')
        : [];
      if (current && sec) {
        await storeAccessToken(tx, sec, tokens.accessToken, userId);
        const [row] = await tx.update(chatgptLogins).set(live(current.id, current.refreshGen + 1)).where(eq(chatgptLogins.id, current.id)).returning();
        await tx.delete(chatgptLogins).where(eq(chatgptLogins.id, pending.id));
        return row!;
      }
    }

    const provider = providerById('chatgpt')!;
    const base = `${profile.name}-chatgpt`.slice(0, 57);
    const [taken] = await tx.select({ id: orgSecrets.id }).from(orgSecrets)
      .where(and(eq(orgSecrets.orgId, pending.orgId), eq(orgSecrets.name, base), isNull(orgSecrets.deletedAt))).limit(1);
    const sec = await insertOrgSecret(tx, {
      orgId: pending.orgId, userId, name: taken ? `${base}-${ulid().slice(-6).toLowerCase()}` : base,
      description: `ChatGPT sign-in for agent profile ${profile.name}; refreshed automatically`,
      value: tokens.accessToken, allow: providerHosts(provider), headers: ['authorization'], onEcho: 'block', mode: 'placeholder',
    });
    await tx.update(agentProfiles).set({ keys: { ...profile.keys, chatgpt: sec.id }, updatedAt: new Date(now) }).where(eq(agentProfiles.id, profile.id));
    const [row] = await tx.update(chatgptLogins).set({ ...live(pending.id, 1), secretId: sec.id }).where(eq(chatgptLogins.id, pending.id)).returning();
    return row!;
  });
}

/** Rotate the access-token secret, keeping the current and the previous version only: a login refreshes forever, so its versions may not pile up. */
async function storeAccessToken(tx: any, sec: typeof orgSecrets.$inferSelect, value: string, userId: string | null): Promise<void> {
  const gen = await rotateOrgSecret(tx, sec, value, userId);
  await tx.delete(orgSecretVersions).where(and(eq(orgSecretVersions.secretId, sec.id), lt(orgSecretVersions.gen, gen - 1)));
}

// ── refresh ─────────────────────────────────────────────────────────────────

/** Refresh one login if it is due and nobody else is at it. */
export async function refreshLogin(id: string): Promise<'refreshed' | 'signed_out' | 'retry' | 'skipped'> {
  const claimId = ulid();
  const [row] = await dbGlobal.update(chatgptLogins).set({ claimId, claimedUntil: sql`now() + ${CLAIM_MS} * interval '1 millisecond'` })
    .where(and(
      eq(chatgptLogins.id, id), eq(chatgptLogins.status, 'active'), lt(chatgptLogins.refreshAt, new Date()),
      sql`(${chatgptLogins.claimedUntil} IS NULL OR ${chatgptLogins.claimedUntil} < now())`,
    )).returning();
  if (!row) return 'skipped';
  const held = and(eq(chatgptLogins.id, id), eq(chatgptLogins.claimId, claimId));

  let tokens: Tokens;
  try {
    tokens = await refreshTokens(openSecret(row.refreshEnc!, seal('refresh', row.orgId, row.id, row.refreshGen)));
    assertCarriable(tokens);
  } catch (e: any) {
    if (e instanceof ChatgptAuthError && e.permanent) {
      // The refresh token is worthless now, so it goes.
      await dbGlobal.update(chatgptLogins).set({ status: 'signed_out', error: e.code ?? e.message, refreshEnc: null, claimId: null, claimedUntil: null }).where(held);
      console.warn(`[chatgpt] ${id}: signed out (${e.code ?? e.message})`);
      return 'signed_out';
    }
    const wait = Math.min(RETRY_MAX_MS, 60_000 * 2 ** Math.min(row.refreshFailures, 10));
    await dbGlobal.update(chatgptLogins).set({
      refreshFailures: row.refreshFailures + 1, refreshAt: new Date(Date.now() + wait), claimId: null, claimedUntil: null,
    }).where(held);
    console.warn(`[chatgpt] ${id}: refresh failed, again in ${Math.round(wait / 1000)} s: ${e?.message ?? e}`);
    return 'retry';
  }

  const now = Date.now();
  const accessExpiresAt = accessExpiry(tokens, now);
  const store = () => dbGlobal.transaction(async (tx) => {
    const gen = row.refreshGen + 1;
    const [mine] = await tx.update(chatgptLogins).set({
      // An answer without a refresh token means the old one still stands (manager.rs persist_rotation).
      ...(tokens.refreshToken ? { refreshEnc: sealSecret(tokens.refreshToken, seal('refresh', row.orgId, row.id, gen)), refreshGen: gen } : {}),
      accessExpiresAt, refreshAt: refreshTime(accessExpiresAt, now), refreshedAt: new Date(now), refreshFailures: 0, error: null,
      claimId: null, claimedUntil: null,
    }).where(held).returning({ id: chatgptLogins.id });
    if (!mine) return;   // signed in again meanwhile: that login's tokens are the ones to keep
    const [sec] = await tx.select().from(orgSecrets)
      .where(and(eq(orgSecrets.id, row.secretId!), isNull(orgSecrets.deletedAt))).limit(1).for('update');
    if (sec) await storeAccessToken(tx, sec, tokens.accessToken, null);
  });
  // The old refresh token is spent, so losing this write signs the user out: try it more than once.
  for (let i = 0; ; i++) {
    try { await store(); return 'refreshed'; }
    catch (e) { if (i === 4) throw e; await Bun.sleep(500 * 2 ** i); }
  }
}

/** One pass: forget logins nobody can use, then refresh what is due. Global leader; the claim keeps it safe without one. */
export async function refreshPass(): Promise<void> {
  // A deleted secret is how a login is thrown away (Secrets page, org clean-up): the refresh token goes with it.
  await dbGlobal.execute(sql`
    DELETE FROM chatgpt_logins l USING org_secrets s WHERE s.id = l.secret_id AND s.deleted_at IS NOT NULL`);
  await dbGlobal.delete(chatgptLogins)
    .where(and(inArray(chatgptLogins.status, ['pending', 'failed']), lt(chatgptLogins.createdAt, new Date(Date.now() - 3600_000))));
  const due = await dbGlobal.select({ id: chatgptLogins.id }).from(chatgptLogins)
    .where(and(eq(chatgptLogins.status, 'active'), lt(chatgptLogins.refreshAt, new Date())))
    .orderBy(chatgptLogins.refreshAt).limit(REFRESH_BATCH);
  const next = async (): Promise<void> => {
    for (let l = due.shift(); l; l = due.shift()) {
      await refreshLogin(l.id).catch((e) => console.error(`[chatgpt] ${l!.id}: refresh crashed: ${e?.message ?? e}`));
    }
  };
  await Promise.all(Array.from({ length: REFRESH_PARALLEL }, next));
}

const seenGen = new Map<string, number>();
/**
 * A region with a database of its own. The refresh above bumps secrets_epoch for
 * the home region's sandboxes; bindings and epochs here are regional
 * (db/ownership.ts), so this region bumps its own once the new value has
 * replicated. The first pass after a start bumps every one: a re-lease is cheap,
 * a missed rotation signs a sandbox out.
 */
export async function regionalEpochPass(): Promise<void> {
  const rows = await db.selectDistinct({ secretId: orgSecrets.id, gen: orgSecrets.currentGen, sandboxId: sandboxSecretBindings.sandboxId })
    .from(sandboxSecretBindings)
    .innerJoin(orgSecrets, eq(orgSecrets.id, sandboxSecretBindings.secretId))
    .innerJoin(chatgptLogins, eq(chatgptLogins.secretId, orgSecrets.id))
    .where(isNull(sandboxSecretBindings.revokedAt));
  const stale = rows.filter((r) => seenGen.get(r.secretId) !== r.gen);
  await bumpSecretsEpoch(db, [...new Set(stale.map((r) => r.sandboxId))]);
  seenGen.clear();
  for (const r of rows) seenGen.set(r.secretId, r.gen);
}

export function startChatgptLoginLoops(isGlobalLeader: () => boolean, isRegionLeader: () => boolean): void {
  const every = (ms: number, on: () => boolean, pass: () => Promise<void>) => {
    let running = false;
    setInterval(() => {
      if (running || !on()) return;
      running = true;
      pass().catch((e) => console.error(`[chatgpt] pass failed: ${e?.message ?? e}`)).finally(() => { running = false; });
    }, ms).unref();
  };
  every(60_000, isGlobalLeader, refreshPass);
  if (GLOBAL_DB_IS_SEPARATE) every(30_000, isRegionLeader, regionalEpochPass);
}

// ── reads ───────────────────────────────────────────────────────────────────

export async function loginsOf(orgId: string): Promise<LoginRow[]> {
  return dbGlobal.select().from(chatgptLogins)
    .where(and(eq(chatgptLogins.orgId, orgId), inArray(chatgptLogins.status, ['active', 'signed_out'])));
}

/** The login behind one access-token secret, or null for a secret that is not one. */
export async function loginOfSecret(orgId: string, secretId: string): Promise<LoginRow | null> {
  const [row] = await dbGlobal.select().from(chatgptLogins)
    .where(and(eq(chatgptLogins.orgId, orgId), eq(chatgptLogins.secretId, secretId))).limit(1);
  return row ?? null;
}

export function publicLogin(r: LoginRow): Record<string, unknown> {
  return {
    id: r.id, status: r.status, secret_id: r.secretId, plan: r.account?.plan ?? null, email: r.account?.email ?? null,
    error: r.error, access_expires_at: r.accessExpiresAt?.toISOString() ?? null, refreshed_at: r.refreshedAt?.toISOString() ?? null,
  };
}

/** Move stored refresh tokens to the active key, with the org-secret rewrap (scripts/rewrap-secrets.ts). Fenced on the bytes read. */
export async function rewrapLogins(opts: { dryRun?: boolean } = {}): Promise<{ stale: number; rewrapped: number; conflicts: number; failed: number }> {
  const { activeKid } = loadKeyring();
  const rows = await dbGlobal.select().from(chatgptLogins).where(sql`${chatgptLogins.refreshEnc}->>'kid' <> ${activeKid}`);
  const out = { stale: rows.length, rewrapped: 0, conflicts: 0, failed: 0 };
  if (opts.dryRun) return out;
  for (const r of rows) {
    const old = r.refreshEnc as SecretEnvelopeV2;
    let next: SecretEnvelopeV2 | null;
    try { next = rewrapSecret(old, seal('refresh', r.orgId, r.id, r.refreshGen)); } catch { out.failed++; continue; }
    if (!next) continue;
    const done = await dbGlobal.update(chatgptLogins).set({ refreshEnc: next })
      .where(and(eq(chatgptLogins.id, r.id), sql`${chatgptLogins.refreshEnc}->>'c' = ${old.c}`)).returning({ id: chatgptLogins.id });
    if (done.length) out.rewrapped++; else out.conflicts++;
  }
  return out;
}
