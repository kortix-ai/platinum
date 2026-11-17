// Shared invite-create helper. One code path for two callers:
//   - POST /v1/auth/orgs/members/invite  — org owner/admin invites into their own org
//   - POST /internal/admin/invites        — platform admin invites into any org
//
// Both need identical guards (already-member, dedup, per-org pending cap), the
// same insert, the same Mailtrap send, and the same audit row shape. Factoring
// this out prevents drift between the two paths.
//
// The helper stamps audit rows with the TARGET org (via auditRaw + ctxActor),
// which differs from auth.orgId on the admin path.
import { db } from './db/client';
// bauth_invitation is GLOBAL (db/ownership.ts): the insert goes through dbGlobal.
import { dbGlobal } from './db/global';
import { bauthInvitation, bauthMember, bauthOrganization, bauthUser } from './auth/schema';
import { eq, and, gt, sql } from 'drizzle-orm';
import { ulid } from 'ulid';
import { auditRaw, ctxActor } from './audit';
import { sendEmail, appBaseUrl } from './email/client';
import { renderInviteEmail } from './email/templates/invite';
import { rateCheck } from './rateLimit';
import { mailboxHash } from './credits';

export const INVITE_PENDING_CAP_PER_ORG = 100;

/**
 * How many invitation EMAILS may go out, per day. The pending cap above bounds
 * what is outstanding, not what is sent: a revoke deletes the row and an
 * expiry edit kills it, so invite -> revoke -> re-invite mailed any address
 * about ten times a second per org, with a subject line the inviter writes
 * (`<name> invited you to join <org>`). That is a spam relay on our sending
 * domain, and a sender suspension takes every verification and reset mail
 * down with it.
 *
 * Token buckets, like the verification-email throttle (verifyEmailGate.ts),
 * taken only when a NEW invite is about to be emailed (a dedup sends nothing):
 * - per recipient mailbox (folded like the trial, credits.ts mailboxHash): 3 a
 *   day from one org, 10 a day from the whole platform. The axis an abuser
 *   cannot rotate, and what a mail bomb is aimed at;
 * - per inviter (user): 150 a day, so deleting and re-creating orgs (each
 *   with a fresh org bucket) buys nothing;
 * - per org: 100 at once (an onboarding wave fills the pending cap), refilling
 *   100 a day.
 * Platform admins (/internal/admin/invites) are not held.
 */
const DAY_S = 86_400;
export const INVITE_SEND_LIMITS = Object.freeze({
  orgMailbox: { ratePerS: 3 / DAY_S, burst: 3 },
  mailbox:    { ratePerS: 10 / DAY_S, burst: 10 },
  inviter:    { ratePerS: 150 / DAY_S, burst: 150 },
  org:        { ratePerS: 100 / DAY_S, burst: 100 },
});

/** Takes one send from every invite budget, the un-rotatable axes first. */
export function takeInviteSend(
  orgId: string, inviterUserId: string, email: string, now: number = Date.now(),
): { ok: true } | { ok: false; retryAfterS: number } {
  const box = mailboxHash(email);
  const L = INVITE_SEND_LIMITS;
  for (const [key, r] of [
    [`invite:box:${box}`, L.mailbox],
    [`invite:orgbox:${orgId}:${box}`, L.orgMailbox],
    [`invite:user:${inviterUserId}`, L.inviter],
    [`invite:org:${orgId}`, L.org],
  ] as const) {
    const d = rateCheck(key, r.ratePerS, r.burst, now);
    if (!d.ok) return { ok: false, retryAfterS: d.retryAfterS };
  }
  return { ok: true };
}
export const INVITE_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Only an inviter whose own address is verified may send an invitation, on
 * both member-invite routes (POST /v1/auth/orgs/members/invite and better-auth's
 * /organization/invite-member, via its beforeCreateInvitation hook).
 *
 * Sign-up proves nothing about the address, and an invitation is a mail from
 * our sending domain with the inviter's chosen name and org name in its
 * subject. An unverified account is therefore the cheapest sender there is:
 * it costs one sign-up, and a sender suspension takes every verification and
 * reset mail down with it. Verifying is one click on the mail sign-up already
 * sent. Prod (30 days to 2026-11-15): 22 invites by 6 inviters, 4 of them by 2
 * unverified inviters. Platform admins (/internal/admin/invites) are not held.
 */
export const INVITE_EMAIL_UNVERIFIED = Object.freeze({
  error: 'verify your email address before inviting members',
  code: 'email_unverified',
});

/** True when the user exists and their email is verified. Read, never cached. */
export async function inviterEmailVerified(userId: string): Promise<boolean> {
  const [u] = await db.select({ emailVerified: bauthUser.emailVerified })
    .from(bauthUser).where(eq(bauthUser.id, userId)).limit(1);
  return u?.emailVerified === true;
}

/**
 * What makes an invite LIVE for a given recipient: addressed to their email,
 * still pending, not expired, and for an org they haven't already joined (a
 * stale pending row shouldn't nag someone who got in via a link).
 *
 * Extracted because two endpoints answer from it — the received list and the
 * received count — and a count that disagrees with its own list is worse than
 * no count at all: the dashboard badge would advertise invitations the panel
 * then fails to show.
 */
export function receivedInvitesPredicate(userEmail: string, userId: string) {
  return sql`
    lower(i.email) = ${userEmail.toLowerCase()}
    AND i.status = 'pending'
    AND i.expires_at > now()
    AND NOT EXISTS (
      SELECT 1 FROM bauth_member m
       WHERE m.organization_id = i.organization_id
         AND m.user_id = ${userId})`;
}

export type CreateInviteInput = {
  orgId: string;
  email: string;   // caller must lowercase + trim (both callers already do via zod)
  role: 'admin' | 'member';
  inviterUserId: string;
  /** Platform-admin path only: skip the send budgets (INVITE_SEND_LIMITS). */
  bypassSendLimits?: boolean;
};

export type CreateInviteResult =
  | {
      ok: true;
      id: string;
      email: string;
      role: 'admin' | 'member';
      expiresAt: Date;
      acceptUrl: string;
      emailed: boolean;
      emailSkipped: boolean;
      deduped: boolean;
    }
  | { ok: false; code: 'already_member'; email: string }
  | { ok: false; code: 'cap_reached'; cap: number }
  | { ok: false; code: 'rate_limited'; retryAfterS: number };

/** Create an invite. Best-effort email send (never throws). Audit is written
 *  synchronously so the invite create can be traced in the timeline. */
export async function createInvite(c: any, input: CreateInviteInput): Promise<CreateInviteResult> {
  const { orgId, email, role, inviterUserId } = input;

  // 1. Already a member? Same 409 semantics as the legacy handler.
  const memberRows = await db.execute<any>(sql`
    SELECT 1 FROM bauth_member m JOIN bauth_user u ON u.id = m.user_id
     WHERE m.organization_id = ${orgId} AND lower(u.email) = ${email} LIMIT 1`);
  if ((memberRows as any[]).length > 0) return { ok: false, code: 'already_member', email };

  // 2-4. Dedup, cap and insert under one per-org lock, so two concurrent invites
  // for the same address cannot both miss the dedup read, and a burst cannot
  // overshoot the cap. Only a LIVE invite (pending and unexpired) dedups or
  // counts: an expired one is dead (accept answers 410), so returning it would
  // hand back a link that cannot be used, and counting it let an org fill its
  // cap with invites nobody could accept.
  const decided = await dbGlobal.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`invite:${orgId}`}))`);
    // 2. Dedup: return the live invite instead of creating a duplicate.
    const [dupe] = await tx.select().from(bauthInvitation).where(and(
      eq(bauthInvitation.organizationId, orgId),
      eq(bauthInvitation.email, email),
      eq(bauthInvitation.status, 'pending'),
      gt(bauthInvitation.expiresAt, sql`now()`),
    )).limit(1);
    if (dupe) return { kind: 'dupe' as const, dupe };

    // 3. Per-org pending cap — bounds blast radius from one org.
    const pendingRows = await tx.execute(sql`
      SELECT count(*)::int AS n FROM bauth_invitation
       WHERE organization_id = ${orgId} AND status = 'pending' AND expires_at > now()`);
    if (Number((pendingRows as any[])[0]?.n ?? 0) >= INVITE_PENDING_CAP_PER_ORG) return { kind: 'cap' as const };
    // 3b. The send budgets: only a new invite, the one that gets emailed.
    if (!input.bypassSendLimits) {
      const sent = takeInviteSend(orgId, inviterUserId, email);
      if (!sent.ok) return { kind: 'rate' as const, retryAfterS: sent.retryAfterS };
    }

    const id = `inv_${ulid()}`;
    const expiresAt = new Date(Date.now() + INVITE_TTL_MS);
    await tx.insert(bauthInvitation).values({
      id, organizationId: orgId, email, role, status: 'pending', expiresAt, inviterId: inviterUserId,
    });
    return { kind: 'new' as const, id, expiresAt };
  });
  if (decided.kind === 'dupe') {
    const dupe = decided.dupe;
    return {
      ok: true,
      id: dupe.id,
      email: dupe.email,
      role: (dupe.role as 'admin' | 'member' | null) ?? 'member',
      expiresAt: dupe.expiresAt,
      acceptUrl: `${appBaseUrl()}/dashboard?invite=${dupe.id}`,
      emailed: false,
      emailSkipped: false,
      deduped: true,
    };
  }
  if (decided.kind === 'cap') return { ok: false, code: 'cap_reached', cap: INVITE_PENDING_CAP_PER_ORG };
  if (decided.kind === 'rate') return { ok: false, code: 'rate_limited', retryAfterS: decided.retryAfterS };
  const { id, expiresAt } = decided;

  const acceptUrl = `${appBaseUrl()}/dashboard?invite=${id}`;
  const { emailed, emailSkipped } = await sendInviteEmail({ inviteId: id, orgId, email, role, inviterUserId, acceptUrl, expiresAt });

  // Audit with the TARGET org, not auth.orgId (the admin path lands here with
  // auth.orgId = admin org, invite for a customer org). Mark the request
  // audited so the safety-net middleware doesn't add an `unaudited_mutation`.
  c.set('audited', true);
  const actor = ctxActor(c);
  await auditRaw({
    orgId,
    action: 'org.member_invited',
    resourceType: 'invite',
    resourceId: id,
    actorUserId: actor.actorUserId,
    apiKeyId: actor.apiKeyId,
    actorType: actor.actorType,
    source: actor.source,
    ip: actor.ip,
    metadata: { email, role, emailed, inviterUserId, impersonatedBy: actor.impersonatedBy },
  }, { sync: true });

  return { ok: true, id, email, role, expiresAt, acceptUrl, emailed, emailSkipped, deduped: false };
}

type SendArgs = { inviteId: string; orgId: string; email: string; role: 'admin' | 'member'; inviterUserId: string; acceptUrl: string; expiresAt: Date };

/** Render + send the invite email. Never throws; returns delivery outcome. */
export async function sendInviteEmail(a: SendArgs): Promise<{ emailed: boolean; emailSkipped: boolean }> {
  try {
    const [inviter] = await db.select({ name: bauthUser.name, email: bauthUser.email })
      .from(bauthUser).where(eq(bauthUser.id, a.inviterUserId)).limit(1);
    const [org] = await db.select({ name: bauthOrganization.name })
      .from(bauthOrganization).where(eq(bauthOrganization.id, a.orgId)).limit(1);
    const { subject, html, text } = renderInviteEmail({
      orgName: org?.name ?? 'your organization',
      inviterName: inviter?.name || inviter?.email || 'A teammate',
      role: a.role,
      acceptUrl: a.acceptUrl,
      recipientEmail: a.email,
      expiresAt: a.expiresAt,
    });
    const res = await sendEmail({ to: a.email, subject, html, text, category: 'org-invite' });
    return { emailed: res.sent, emailSkipped: !!res.skipped };
  } catch (e: any) {
    console.warn(`[invite] email render/send failed for ${a.inviteId}: ${e?.message ?? e}`);
    return { emailed: false, emailSkipped: false };
  }
}
